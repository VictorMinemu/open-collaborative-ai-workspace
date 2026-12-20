import { AgentChannelSearchResponse, BUILTIN_TOOLS, FILE_SEND_FLAGS, SharedFile } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { incomingApi, makeNote, sendShare, shareApi, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { handleSharedIndex } from "../search";
import { claimToolCall } from "./claim";

const get = sharingFixture();
it("requires a live tool, actor and every human for a shared citation, and taints the next action", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  const file = await makeNote(f.alex, "Policy.txt", "", "Calcite shipping note.");
  const grant = await sendShare(f.alex, shareFile(file, { kind: "person", id: f.samId }, "editor"));
  const current = async () => SharedFile.parse((await ok(f.sam.request("GET", incomingApi))).items[0]);
  const publish = async () => {
    const { ref } = await current();
    const { itemId, version, generation } = ref;
    await handleSharedIndex(core, storage, null, { organizationId: f.orgA, itemId, version, generation });
    return ref;
  };
  const ref = await publish();
  const ask = async (conversationId: string, body?: string) => {
    const { eventId } = await f.turnOf(f.sam, conversationId, f.scoutId, body ? { body } : {});
    const call = () => f.cell("/search", { agentId: f.scoutId, eventId, query: "calcite", kinds: ["file"] });
    const search = async () => AgentChannelSearchResponse.parse(await ok(call()));
    return { eventId, call, search };
  };
  expect((await ok(f.sam.request("GET", "/api/v1/search/files?q=calcite"))).sharedFiles).toHaveLength(1);
  // The fixture creates a bot, but only a live cell can make it ready for shared results.
  await ok(f.cell(`/agents/${f.scoutId}/status`, { status: "ready" }));
  const direct = await ask(f.samDm);
  const answer = await direct.search();
  expect(answer).toMatchObject({
    hits: [{ kind: "file", id: ref.itemId, sharedRef: ref, where: "Shared with me" }],
    hidden: 0,
  });
  expect(answer.block).toContain("Calcite");
  expect(JSON.stringify(answer)).not.toContain(file.id);
  await core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, async (tx) => {
    const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, direct.eventId));
    if (!turn) throw new Error("Turn missing");
    expect(turn.tainted).toBe(true);
    expect(
      await claimToolCall(tx, core, {
        cell: { organizationId: f.orgA, cellId: "test", credentialId: "env", source: "env" },
        turn,
        tool: BUILTIN_TOOLS.fileSend,
        flags: FILE_SEND_FLAGS,
        web: false,
        sourceKind: "builtin",
        sourceId: null,
        target: null,
        reason: null,
        metadata: { eventId: turn.eventId },
      }),
    ).toMatchObject({ allowed: false, reason: "tainted" });
  });
  const group = await ok(
    f.sam.request("POST", "/api/v1/dms", {
      participants: [
        { kind: "agent", id: f.scoutId },
        { kind: "user", id: f.victorId },
      ],
    }),
  );
  const mixed = await ask(group.id, "@scout look up the note");
  expect(await mixed.search()).toMatchObject({ hits: [], hidden: 0 });
  await ok(
    f.sam.request("PATCH", `${incomingApi}/${ref.itemId}`, {
      ref,
      expectedVersion: ref.version,
      content: "Calcite second version.",
    }),
  );
  expect((await direct.search()).hits).toEqual([]);
  const next = await publish();
  expect(next.version).toBe(2);
  expect((await direct.search()).hits[0]).toMatchObject({ sharedRef: next });
  await ok(f.alex.request("POST", `${shareApi}/revoke`, grant));
  expect(await direct.search()).toMatchObject({ hits: [], hidden: 0 });
  await f.su.query("update app.agent_turns set tools=array_remove(tools,$2) where event_id=$1", [
    direct.eventId,
    BUILTIN_TOOLS.search,
  ]);
  expect((await direct.call()).status).toBe(403);
}, 120000);
