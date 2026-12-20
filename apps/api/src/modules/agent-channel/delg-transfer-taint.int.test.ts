import { AgentChannelSearchResponse, BUILTIN_TOOLS, FILE_SEND_FLAGS } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { privateTransferSource, readyTeam, reviewTransfer, transferApi } from "../../testing-transfers";
import { claimToolCall } from "./claim";

const get = keysFixture();
it("preserves trust across edits, search and a read into an otherwise clean, active return", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  await readyTeam(f);
  const draft = {
    ...s.draft({ kind: "handoff", agentId: f.keeperId }),
    text: "Review maplecount in the inventory.",
  };
  const { confirm } = await reviewTransfer(f, draft);
  const { conversationId, threadRootId } = await ok(f.sam.request("POST", `${transferApi}/confirm`, confirm));
  const [{ event_id: eventId }] = (
    await f.su.query("select event_id from app.agent_turns where message_id=$1 and agent_id=$2", [
      s.id,
      s.agentId,
    ])
  ).rows;
  const search = async (query: string) =>
    AgentChannelSearchResponse.parse(
      await ok(
        f.sam.request(
          "POST",
          "/agent-channel/v1/search",
          { agentId: s.agentId, eventId, query, kinds: ["message"] },
          { headers: { authorization: `Bearer ${f.stack.env.OCW_CELL_TOKEN}` }, noCookies: true },
        ),
      ),
    );
  const taint = async () =>
    (await f.su.query("select tainted from app.agent_turns where event_id=$1", [eventId])).rows[0].tainted;
  expect((await search("milestone")).hits.map((h) => h.id)).toContain(s.id);
  expect(await taint()).toBe(false);
  await ok(
    f.sam.request("PATCH", `/api/v1/messages/${threadRootId}`, {
      body: "Review the sprucecount in the inventory.",
    }),
  );
  expect((await search("maplecount")).hits).toHaveLength(0);
  expect(await taint()).toBe(false);
  const hits = (await search("sprucecount")).hits;
  expect(hits.map((h) => h.id)).toEqual([threadRootId]);
  expect(JSON.stringify(hits)).not.toContain(s.dmId);
  expect(await taint()).toBe(true);
  const { core } = f.stack.built;
  const effect = await core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, async (tx) => {
    const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, eventId));
    if (!turn) throw new Error("Missing private turn");
    return claimToolCall(tx, core, {
      cell: { organizationId: f.orgA, cellId: "test", credentialId: "env", source: "env" },
      turn,
      tool: BUILTIN_TOOLS.fileSend,
      flags: FILE_SEND_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: null,
      metadata: { eventId },
    });
  });
  expect(effect.allowed).toBe(false);
  expect(
    await core.db.withTenant({ organizationId: f.orgB, userId: f.eveId }, async (tx) => {
      return (
        await tx.execute(sql`select app.transfer_untrusted(${conversationId},${threadRootId}) as untrusted`)
      ).rows[0]?.untrusted;
    }),
  ).toBe(false);
}, 120000);
