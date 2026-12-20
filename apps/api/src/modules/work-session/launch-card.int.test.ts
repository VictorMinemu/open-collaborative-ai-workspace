import { AgentCard } from "@ocw/contracts";
import { messages } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchCardFixture } from "../../testing-work-launch";
import { deviceBarrier } from "../../testing-work-session-core";
import { settled } from "../../testing-workzone";
import { toMessage, withWorkCards } from "../chat";
import type { WorkSessionService } from "./service";

const fixture = keysFixture();
const { launch, run, world } = launchCardFixture(fixture);
type Launch = Awaited<ReturnType<typeof launch>>;
async function projected({ messageId }: Launch, userId = fixture().samId) {
  const f = fixture(),
    { core, workSession } = f.stack.built;
  return core.db.withTenant({ organizationId: f.orgA, userId }, async (tx) => {
    const [row] = await tx.select().from(messages).where(eq(messages.id, messageId));
    if (!row) throw new Error("Missing neutral notice");
    const dto = toMessage(row, { users: new Map(), agents: new Map(), byHandle: new Map() });
    const [result] = await withWorkCards(tx, [dto], [row], userId, workSession.readWorkCard);
    return result?.card ?? null;
  });
}
async function visible(item: Launch) {
  const card = AgentCard.safeParse(await projected(item));
  expect(card.success).toBe(true);
  if (!card.success) throw new Error("Missing projection");
  expect(card.data).toMatchObject({
    kind: "work_zone",
    platformOwned: true,
    decision: null,
    workCard: {
      kind: "launch",
      sessionId: item.id,
      generation: item.generation,
      initiatorId: fixture().victorId,
    },
  });
  return card.data;
}
async function events(item: Launch) {
  const { rows } = await fixture().su.query(
    `select seq,type,payload from app.stream_events where stream_id=$1
    and payload #>> '{workCard,messageId}'=$2 order by seq`,
    [`conv:${item.source.conversationId}`, item.messageId],
  );
  return rows;
}
it.each(["channel", "thread", "ai_chat"] as const)(
  "projects one live %s notice and retires access after an authorized transition",
  async (kind) => {
    const f = fixture(),
      item = await launch(kind);
    const initial = await visible(item);
    expect(initial.version).toBe(1);
    expect(initial.fields).toEqual(
      expect.arrayContaining([
        { label: "Runtime", value: "Claude Code" },
        { label: "Host", value: "Team Mac" },
        { label: "Progress", value: expect.any(String) },
      ]),
    );
    expect(initial.actions.map((a) => a.kind)).toEqual(["open", "follow"]);
    expect(await projected(item, f.luisId)).toBeNull();
    await run(item);
    const active = await visible(item);
    expect(active.status).toBe("running");
    expect(active.version).toBeGreaterThan(initial.version);
    expect(await projected(item)).toEqual(active);
    expect((await ok(item.start())).id).toBe(item.id);
    const updates = await events(item);
    expect(updates.filter((r) => r.type === "message.created")).toHaveLength(1);
    expect(updates.length).toBeGreaterThan(1);
    for (const entry of updates.slice(1)) {
      expect(entry.type).toBe("message.updated");
      expect(entry.payload).toEqual({ workCard: { messageId: item.messageId } });
    }
    const wire = JSON.stringify(updates);
    for (const value of [
      item.id,
      item.generation,
      world().deviceId,
      world().host.userId,
      active.title,
      "Team Mac",
      "Private source decision.",
    ])
      expect(wire.includes(value)).toBe(false);
    await item.revoke();
    expect(await projected(item)).toBeNull();
  },
);

it("serializes transitions, rolls back invalidations and fails closed for stale and foreign bindings", async () => {
  const f = fixture(),
    item = await launch("channel"),
    core = f.stack.built.core;
  const svc = f.stack.built.deviceHub.sessionHandler as WorkSessionService;
  const sys = { organizationId: f.orgA, userId: null };
  await run(item);
  const initial = await visible(item);
  const before = await events(item);
  const update = (status: "waiting_approval" | "running" | "failed" | "archived", rollback = false) =>
    core.db.withTenant(sys, async (tx) => {
      const session = await svc.lock(tx, item.id);
      if (!session) throw new Error("Missing session");
      await svc.setStatus(tx, session, status);
      if (rollback) throw new Error("rollback");
    });
  await expect(update("waiting_approval", true)).rejects.toThrow("rollback");
  expect(await visible(item)).toEqual(initial);
  expect(await events(item)).toEqual(before);
  let previous = initial.version;
  for (const [status, word] of [
    ["waiting_approval", "Waiting for approval"],
    ["running", "Running"],
    ["failed", "Failed"],
    ["archived", "Archived"],
  ] as const) {
    await update(status);
    await settled(f.stack, f.orgA);
    const live = await visible(item);
    expect(live.statusLabel).toBe(word);
    expect(live.version).toBeGreaterThan(previous);
    previous = live.version;
    const count = (await events(item)).length;
    await core.db.withTenant(sys, (tx) => svc.emitSession(tx, item.id));
    await settled(f.stack, f.orgA);
    expect((await visible(item)).version).toBe(previous);
    expect(await events(item)).toHaveLength(count);
  }
  const stale = await core.db.withTenant(sys, (tx) =>
    tx.execute(sql`select app.advance_work_card(${item.messageId},${item.generation},1,'info') as revision`),
  );
  expect(stale.rows).toEqual([{ revision: null }]);
  const [row] = await core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, (tx) =>
    tx.select().from(messages).where(eq(messages.id, item.messageId)),
  );
  for (const [organizationId, userId] of [
    [f.orgB, f.eveId],
    [f.orgA, f.luisId],
  ] as const) {
    const card = await core.db.withTenant({ organizationId, userId }, (tx) =>
      f.stack.built.workSession.readWorkCard(tx, userId, row!),
    );
    expect(card).toBeNull();
  }
});

it.each([false, true])(
  "refreshes after a device turn ends (interrupted=%s) and on completion",
  async (interrupted) => {
    const f = fixture(),
      item = await launch("channel"),
      promptId = await run(item);
    const live = await visible(item);
    expect(live.status).toBe("running");
    world().device.event(item.id, {
      type: "prompt.completed",
      promptId,
      interrupted,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    await deviceBarrier(world().device);
    await settled(f.stack, f.orgA);
    const end = await visible(item);
    expect(end.statusLabel).toBe(interrupted ? "Interrupted" : "Turn complete");
    expect(end.status).toBe(interrupted ? "cancelled" : "succeeded");
    expect(end.version).toBeGreaterThan(live.version);
    world().device.event(item.id, { type: "session.state", status: "completed" });
    await deviceBarrier(world().device);
    await settled(f.stack, f.orgA);
    const done = await visible(item);
    expect(done.statusLabel).toBe("Completed");
    expect(done.version).toBeGreaterThan(end.version);
    expect((await events(item)).length).toBe(done.version);
  },
);
