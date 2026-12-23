import { randomUUID } from "node:crypto";
import type { AgentChannelPrivateAdmit } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { privatePost, startReview } from "../../testing-reviews";
import { postConnectCard } from "./connect-card";
import { postConnectorSetupCard } from "./connector-cards";

const f = useBackground();
it.each(["helper", "review"])(
  "a private %s has no message, typing, card, discovery, public or nested path",
  async (kind) => {
    const fixture = f.get(),
      { s, core } = fixture;
    await withPrivateCell(s, async () => {
      let input: AgentChannelPrivateAdmit;
      if (kind === "helper") {
        const p = await helperParent(s);
        const a = await p.launch("Verify");
        const x = await dispatchTestHelper(core, p, a.helperId);
        await x.accepted();
        input = x.input;
      } else {
        const review = await startReview(fixture);
        input = await review.event();
        await review.admit();
      }
      const { eventId, agentId } = input;
      const [turn] = await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
        tx.select().from(agentTurns).where(eq(agentTurns.eventId, eventId)),
      );
      if (!turn) throw new Error("Missing private ledger");
      const { conversationId } = turn;
      const history = async () =>
        (
          await s.su.query(
            `select m.id,m.body,c.message_id as card,c.title,c.version from app.messages m left join app.message_cards c on m.id=c.message_id where m.conversation_id=$1 order by m.id`,
            [conversationId],
          )
        ).rows;
      const before = await history();
      const stream = `conv:${conversationId}`;
      const frames: string[] = [];
      const off = await core.realtime.listen(stream, (frame) => {
        if (frame.op === "ev") frames.push(frame.type);
      });
      try {
        const server = { id: randomUUID(), name: "Synthetic tracker" };
        const card = {
          kind: "deployment",
          title: "Unexpected",
          fields: [{ label: "Stage", value: "Test" }],
          status: "running",
          actions: [{ kind: "follow", label: "Follow" }],
          summary: "Unexpected private card",
        };
        for (const [path, fields] of Object.entries({
          "/messages": {
            conversationId,
            threadRootMessageId: null,
            text: "Private result",
            idempotencyKey: randomUUID(),
          },
          "/typing": { conversationId, typing: true },
          "/cards": { conversationId, threadRootId: null, card, idempotencyKey: randomUUID() },
          "/connectors/find": { query: "tracker" },
          "/connect": { service: "Tracker" },
          "/connectors/api-draft": { request: randomUUID(), source: { kind: "definition", definition: {} } },
          "/connections": { action: "list", service: "Tracker" },
          "/tasks/start": { goal: "Start work" },
          "/subagents/launch": { name: "Nested", assignment: "Check again", requestId: randomUUID() },
          "/sandbox/exec": { argv: ["echo", "input"] },
          "/browser/open": { url: "https://example.test/" },
          "/subagents/list": {},
        })) {
          const body = { ...fields, eventId, agentId };
          expect((await privatePost(s, input, path, body)).status, path).toBe(404);
          expect((await s.cell(path, body)).status, path).toBe(404);
          expect((await privatePost(s, input, path, { ...body, agentId: randomUUID() })).status, path).toBe(
            404,
          );
          if (["/messages", "/typing", "/cards"].includes(path)) {
            const uncoupled = { agentId, ...fields };
            expect((await privatePost(s, input, path, uncoupled)).status, path).toBe(404);
            if (path !== "/typing") expect((await s.cell(path, uncoupled)).status, path).toBe(403);
          }
        }
        const patch = { expectedVersion: 1, title: "Private change" };
        expect(
          (await privatePost(s, input, `/cards/${turn.messageId}`, { agentId, patch }, "PATCH")).status,
        ).toBe(404);
        for (const reason of ["not_connected", "needs_reconnect"] as const) {
          for (const view of [turn, { ...turn, privateKind: null }]) {
            await postConnectCard(core, {
              organizationId: s.orgA,
              turn: view,
              server: { ...server, id: randomUUID() },
              reason,
            });
            expect(await postConnectorSetupCard(core, { organizationId: s.orgA, turn: view, server })).toBe(
              false,
            );
          }
          // A review has no connector offer, even when the caller claims a current grant.
          if (kind === "review")
            expect(
              (
                await privatePost(s, input, "/connectors/call", {
                  agentId,
                  eventId,
                  connector: "m12fad345",
                  tool: "list_records",
                  arguments: {},
                })
              ).status,
            ).toBe(404);
        }
        expect(await history()).toEqual(before);
        expect(
          frames.filter((t) => ["agent.typing", "message.created", "message.updated"].includes(t)),
        ).toEqual([]);
      } finally {
        await off();
      }
    });
  },
);
