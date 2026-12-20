import { EventTypes, topic } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { subscribeTopic } from "../../testing-ai";
import type { SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantedRelease, miniAppStack } from "./fixtures";
import { openMiniAppMount } from "./mounts";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("replays a valid refresh and rejects an unknown cursor, session loss and a missed revocation", async () => {
  const ctx = fixtureContext(s);
  const { db, realtime: rt } = ctx.core;
  const { scope, grantId } = await grantedRelease(s);
  const ana = await appSession(s);
  const a = await openMiniAppMount(ctx, ana, scope);
  const stream = topic("map", a.mountId);
  const append = () =>
    db.withTenant(ana, (tx) => rt.appendEvent(tx, stream, EventTypes.miniAppChanged, { kind: "refresh" }));
  await append();
  const socket = await subscribeTopic(s.stack.baseUrl, s.ana, stream);
  try {
    expect(socket.durable()).toEqual([
      { op: "ev", topic: stream, seq: 1, type: EventTypes.miniAppChanged, data: { kind: "refresh" } },
    ]);
    await expect(rt.replay(ana, stream, 900)).rejects.toThrow();
    // This deliberately skips the organization's Redis notification. Live delivery itself must recheck.
    await s.su.query("delete from app.mini_app_grants where id=$1", [grantId]);
    await append();
    await socket.waitFor(() => socket.frames.some((f) => f.op === "revoked") || socket.durable().length > 1);
    expect(socket.durable()).toHaveLength(1);
    expect(socket.frames.at(-1)).toEqual({ op: "revoked", topic: stream, reason: "forbidden" });
  } finally {
    socket.close();
  }
});

it("closes a held app alone on uncertain authority and preserves other topic semantics", async () => {
  const ctx = fixtureContext(s);
  const { db, realtime: rt } = ctx.core;
  const { scope } = await grantedRelease(s);
  const ana = await appSession(s);
  const a = await openMiniAppMount(ctx, ana, scope);
  const stream = topic("map", a.mountId);
  const socket = await subscribeTopic(s.stack.baseUrl, s.ana, stream);
  const ordinary = await subscribeTopic(s.stack.baseUrl, s.ana, topic("user", s.anaId));
  const held = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = rt.reauthorizeTopic;
  const controlled = vi.spyOn(rt, "reauthorizeTopic").mockImplementation(async (auth, t) => {
    if (t !== stream) return original(auth, t);
    held.resolve();
    await release.promise;
    return "error";
  });
  try {
    await rt.invalidateSubscriptions({ organizationId: s.orgA, userIds: [s.anaId] });
    await held.promise;
    await db.withTenant(ana, (tx) =>
      rt.appendEvent(tx, stream, EventTypes.miniAppChanged, { kind: "refresh" }),
    );
    release.resolve();
    await socket.waitFor(() =>
      socket.frames.some((f) => f.op === "revoked" || f.op === "resync" || f.op === "ev"),
    );
    expect(socket.frames.at(-1)).toEqual({ op: "revoked", topic: stream, reason: "forbidden" });
    expect(socket.durable()).toEqual([]);
    expect(ordinary.outcome).toBe("subscribed");
    expect(ordinary.frames.some((f) => f.op === "revoked")).toBe(false);
  } finally {
    release.resolve();
    controlled.mockRestore();
    socket.close();
    ordinary.close();
  }
});
