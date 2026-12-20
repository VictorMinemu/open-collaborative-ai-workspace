import { randomUUID } from "node:crypto";
import { EventTypes, inspectionExample, sampleVisit, topic } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantedRelease, miniAppStack } from "./fixtures";
import { openMiniAppMount } from "./mounts";
import { mutateMiniApp } from "./write";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

for (const mode of ["personal", "shared", "edit_own"] as const)
  it("invalidates only the changed " + mode + " projection and never before commit", async () => {
    const ctx = fixtureContext(s);
    const example = structuredClone(inspectionExample);
    const c = example.manifest.collections[0]!;
    c.mode = mode;
    c.source = { kind: "documents", publicFields: [] };
    const { scope } = await grantedRelease(s, example);
    const ana = await appSession(s);
    const mia = await appSession(s, "mia");
    const a = await openMiniAppMount(ctx, ana, scope);
    const b = await openMiniAppMount(ctx, mia, scope);
    const rt = ctx.core.realtime;
    const replayA = () => rt.replay(ana, topic("map", a.mountId), a.lastSeq);
    const replayB = () => rt.replay(mia, topic("map", b.mountId), b.lastSeq);
    const save = (rollback = false) =>
      ctx.core.db.withTenant(ana, async (tx) => {
        const saved = await mutateMiniApp(
          tx,
          ctx,
          ana,
          scope,
          { op: "ocw.db.create", alias: "visits", values: sampleVisit },
          { id: randomUUID(), issuedAt: new Date().toISOString() },
        );
        if (rollback) throw new Error("rollback");
        return saved;
      });
    await expect(save(true)).rejects.toThrow("rollback");
    expect((await replayA()).lastSeq).toBe(a.lastSeq);
    const saved = await save();
    const first = await replayA();
    expect(first.events.map((e) => [e.type, e.data])).toEqual([
      [EventTypes.miniAppChanged, { kind: "refresh" }],
    ]);
    for (const privateValue of [scope.appId, saved.id, ana.userId, a.handle, "West annex", "visits"])
      expect(JSON.stringify(first)).not.toContain(privateValue);
    expect((await replayB()).lastSeq).toBe(b.lastSeq + (mode === "personal" ? 0 : 1));
  });
