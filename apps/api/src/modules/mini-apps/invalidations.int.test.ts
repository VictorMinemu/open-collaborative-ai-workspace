import { topic } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../app";
import { type ConvSubscription, subscribeTopic } from "../../testing-ai";
import { ok, type SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantedRelease, miniAppStack, secondAna } from "./fixtures";
import { openMiniAppMount, recheckDelivery } from "./mounts";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("closes old grants across API instances and denies a response held across remove and re-add", async () => {
  const ctx = fixtureContext(s);
  const { scope } = await grantedRelease(s);
  const ana = await appSession(s);
  const mia = await appSession(s, "mia");
  const a = await openMiniAppMount(ctx, ana, scope);
  const b = await openMiniAppMount(ctx, mia, scope);
  const replica = await buildApp(s.stack.env, { logger: false, secretStore: ctx.core.secretStore });
  const baseUrl = await replica.app.listen({ host: "127.0.0.1", port: 0 });
  const stream = topic("map", a.mountId);
  const sockets: ConvSubscription[] = [];
  try {
    for (const other of [await secondAna(s), s.leo, s.mia]) {
      const denied = await subscribeTopic(baseUrl, other, stream);
      sockets.push(denied);
      expect(denied.outcome).toBe("error");
    }
    const primary = await subscribeTopic(baseUrl, s.ana, stream);
    sockets.push(primary);
    expect(primary.outcome).toBe("subscribed");
    const independent = await subscribeTopic(s.stack.baseUrl, s.mia, topic("map", b.mountId));
    sockets.push(independent);
    expect(independent.outcome).toBe("subscribed");
    const pending = Promise.withResolvers<void>();
    const delivery = pending.promise.then(() => recheckDelivery(ctx, ana, a));
    const path = "/api/v1/units/" + s.sales + "/members";
    await ok(s.sam.request("DELETE", path + "/" + s.anaId));
    await ok(s.sam.request("POST", path, { userId: s.anaId, role: "member" }));
    pending.resolve();
    await expect(delivery).rejects.toThrow("unavailable");
    await primary.waitFor(() => primary.frames.some((f) => f.op === "revoked"));
    expect(primary.durable()).toEqual([]);
    expect(await ctx.core.realtime.authorizeTopic(ana, stream)).toBe(false);
    await recheckDelivery(ctx, mia, b);
    expect(independent.frames.find((f) => f.op === "revoked")).toBeUndefined();
    expect((await openMiniAppMount(ctx, ana, scope)).mountId).not.toBe(a.mountId);
  } finally {
    for (const socket of sockets) socket.close();
    await replica.close();
  }
});

it("re-enabling module access requires a new snapshot only for the affected person", async () => {
  const ctx = fixtureContext(s);
  const { scope } = await grantedRelease(s);
  const ana = await appSession(s);
  const mia = await appSession(s, "mia");
  const a = await openMiniAppMount(ctx, ana, scope);
  const b = await openMiniAppMount(ctx, mia, scope);
  const toggle = (enabled: boolean) =>
    ok(
      s.sam.request("PUT", "/api/v1/module-access", {
        module: "mini_apps",
        scopeUnitId: null,
        subject: { kind: "user", userId: s.miaId },
        enabled,
      }),
    );
  await toggle(false);
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow("unavailable");
  await toggle(true);
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow("unavailable");
  await recheckDelivery(ctx, ana, a);
  await openMiniAppMount(ctx, mia, scope);
});
