import { randomUUID } from "node:crypto";
import { topic } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantedRelease, miniAppStack, secondAna } from "./fixtures";
import { openMiniAppMount } from "./mounts";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("authorizes only the exact active member session, including before replay", async () => {
  const ctx = fixtureContext(s);
  const { scope, grantId } = await grantedRelease(s);
  const auth = await appSession(s);
  const app = await openMiniAppMount(ctx, auth, scope);
  const stream = topic("map", app.mountId);
  const rt = ctx.core.realtime;
  expect(await rt.authorizeTopic(auth, stream)).toBe(true);
  expect(await rt.authorizeTopic(auth, topic("map", randomUUID()))).toBe(false);
  for (const other of [
    await appSession(s, "ana", await secondAna(s)),
    await appSession(s, "mia"),
    await appSession(s, "leo"),
  ]) {
    expect(await rt.authorizeTopic(other, stream)).toBe(false);
    await expect(rt.replay(other, stream, 0)).rejects.toThrow();
  }
  await s.su.query("delete from app.mini_app_grants where id=$1", [grantId]);
  expect(await rt.authorizeTopic(auth, stream)).toBe(false);
  await expect(rt.replay(auth, stream, 0)).rejects.toThrow();
});
