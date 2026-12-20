import {
  EventTypes,
  ServerFrame,
  WorkspaceMcpResultFrame,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import { conversationMembers } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import WebSocket from "ws";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { eventually } from "../../testing-device";
import { mcpAccessFixture } from "../../testing-mcp-access";

const setup = mcpAccessFixture();
it.each(["transaction", "member route", "project route"] as const)(
  "holds ws: output for source removal through the %s and denies revoked readers live and on reconnect",
  async (mode) => {
    const { f, core, actor, owner, bind, id, sessionId, add, device, generation, promptId, unitId } =
        await setup(mode === "project route"),
      topic = `ws:${sessionId}`;
    if (mode === "transaction") expect(await bind()).toBe(true);
    else {
      const requestId = crypto.randomUUID();
      device.send({
        type: "workspace.mcp.call",
        sessionId,
        generation,
        promptId,
        requestId,
        call: { name: "read", arguments: { conversationId: id } },
      });
      const answer = WorkspaceMcpResultFrame.parse(
        await device.next((m) => m.type === "workspace.mcp.result" && m.requestId === requestId),
      );
      expect(answer.response.status).toBe("ok");
    }
    const sockets: WebSocket[] = [];
    async function observe(client: TestClient, admit = true) {
      const socket = new WebSocket(
        `${f.stack.baseUrl.replace("http", "ws")}/ws`,
        [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${await client.token()}`],
        { headers: { origin: WEB_ORIGIN } },
      );
      sockets.push(socket);
      const seen = new Map<string, number>();
      socket.on("message", (m) => {
        const parsed = ServerFrame.safeParse(JSON.parse(String(m)));
        if (!parsed.success || !("topic" in parsed.data) || parsed.data.topic !== topic) return;
        const frame = parsed.data;
        const kind = "type" in frame ? frame.type : frame.op === "err" ? frame.code : frame.op;
        seen.set(kind, (seen.get(kind) ?? 0) + 1);
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      socket.send(JSON.stringify({ op: "sub", topic, afterSeq: 0, presence: mode !== "transaction" }));
      await eventually(() => Promise.resolve(seen.has(admit ? "subscribed" : "forbidden")));
      return seen;
    }
    const post = (type: string) =>
      core.db.withTenant(actor, (tx) => core.realtime.appendEvent(tx, topic, type, { sessionId }));
    async function lose(rollback: boolean) {
      await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
        // Append before invalidation to exercise the gateway's hold-before-delivery ordering.
        await core.realtime.appendEvent(tx, topic, "test.queue", { sessionId });
        await tx
          .delete(conversationMembers)
          .where(and(eq(conversationMembers.conversationId, id), eq(conversationMembers.memberId, f.samId)));
        await core.realtime.appendEvent(tx, `conv:${id}`, EventTypes.conversationMemberRemoved, {
          conversationId: id,
          member: { kind: "user", id: f.samId },
        });
        if (rollback) throw Error("rollback");
      });
    }
    try {
      const removed = await observe(f.sam),
        allowed = await observe(owner.client);
      await observe(f.eve, false);
      await expect(lose(true)).rejects.toThrow("rollback");
      await post("test.after_rollback");
      await eventually(() =>
        Promise.resolve(removed.has("test.after_rollback") && allowed.has("test.after_rollback")),
      );
      if (unitId) {
        const projectLoss = await f.victor.request("DELETE", `/api/v1/units/${unitId}/members/${f.martaId}`);
        expect(projectLoss.status).toBe(200);
        const path = `/api/v1/work-sessions/${sessionId}`;
        expect((await f.marta.request("GET", path)).status).toBe(404);
        expect((await f.sam.request("GET", path)).status).toBe(200);
        await post("test.after_project_change");
        await eventually(() =>
          Promise.resolve(
            removed.has("test.after_project_change") && allowed.has("test.after_project_change"),
          ),
        );
      }
      if (mode === "transaction") await lose(false);
      else {
        const response = await f.victor.request("DELETE", `/api/v1/channels/${id}/members/user/${f.samId}`);
        expect(response.status).toBe(200);
        await post("test.queue");
      }
      await eventually(() => Promise.resolve(removed.has("revoked") && allowed.has("test.queue")));
      expect(removed.has("test.queue")).toBe(false);
      const refusedReplay = await observe(f.sam, false);
      const keptReplay = await observe(owner.client);
      // A later event is the barrier. Counting with a set would hide a second
      // delivery on either the open stream or its fresh replay.
      await post("test.barrier");
      await eventually(() => Promise.resolve(allowed.has("test.barrier") && keptReplay.has("test.barrier")));
      for (const denied of [removed, refusedReplay]) {
        expect(denied.has("test.queue")).toBe(false);
        expect(denied.has("test.barrier")).toBe(false);
      }
      for (const kept of [allowed, keptReplay]) {
        expect(kept.get("test.queue")).toBe(1);
        expect(kept.get("test.barrier")).toBe(1);
        expect(kept.get("test.after_rollback")).toBe(1);
      }
      const path = `/api/v1/work-sessions/${sessionId}`;
      expect((await f.sam.request("GET", path)).status).toBe(404);
      expect((await f.sam.request("POST", `${path}/prompts`, { body: "continue" })).status).toBe(404);
      expect((await owner.client.request("GET", path)).status).toBe(200);
      expect(
        (await f.su.query("select mcp_generation from app.work_sessions where id=$1", [sessionId])).rows[0]
          .mcp_generation,
      ).toBeNull();
      // Rejection does not consume the device cursor. Use an ordered drain on
      // this connection so a rejected event cannot pass by arriving after the assertion.
      const cursor = async () => {
        const { rows } = await f.su.query(
          "select last_local_seq::text as seq from app.work_sessions where id=$1",
          [sessionId],
        );
        expect(rows).toHaveLength(1);
        return String(rows[0].seq);
      };
      const before = await cursor();
      const marker = "Late fixture must disappear";
      device.event(sessionId, { type: "assistant.message", messageId: crypto.randomUUID(), text: marker });
      expect(device.seq).toBeGreaterThan(Number(before));
      const drainId = crypto.randomUUID();
      device.send({ type: "drain", requestId: drainId });
      expect(
        await device.next((message) => message.type === "drain.ack" || message.type === "error"),
      ).toEqual({ type: "drain.ack", requestId: drainId });
      expect(await cursor()).toBe(before);
      expect(JSON.stringify((await owner.client.request("GET", path)).body)).not.toContain(marker);
      await add(f.samId);
      expect((await f.sam.request("GET", path)).status).toBe(404);
    } finally {
      for (const s of sockets) s.close();
    }
  },
);
