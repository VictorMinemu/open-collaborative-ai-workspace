import { randomUUID } from "node:crypto";
import { EventTypes, topic } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectionBoard } from "../../testing-mini-app-boards";
import { ok, type SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantFixture, miniAppStack } from "./fixtures";
import { openMiniAppMount, recheckDelivery } from "./mounts";
import { currentRelease, decideAs, proposeAs } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("changes only visible projections and retires membership generations before future replay", async () => {
  const board = await inspectionBoard(s);
  const ctx = fixtureContext(s);
  const review = await proposeAs(s.ana, { ...board.example, requestId: randomUUID() });
  expect((await decideAs(s.sam, review)).status).toBe("applied");
  const { scope } = await currentRelease(s, review.appId);
  await grantFixture(s, review.appId, { kind: "team", id: s.sales }, [board.collection]);
  const ana = await appSession(s),
    mia = await appSession(s, "mia");
  const a = await openMiniAppMount(ctx, ana, scope),
    b = await openMiniAppMount(ctx, mia, scope);
  expect(b.snapshot.pages.visits?.rows[0]?.editable).toBe(false);
  const replay = () => ctx.core.realtime.replay(mia, topic("map", b.mountId), b.lastSeq);
  const edit = (expectedVersion: number, fields: Record<string, string>) =>
    ok(s.ana.request("PATCH", board.path + "/" + board.cardId, { expectedVersion, fields }));
  const secret = await edit(board.version, { private_note: "Not visible here" });
  expect((await replay()).lastSeq).toBe(b.lastSeq);
  await edit(secret.version, { report: "Complete" });
  const event = await replay();
  expect(event.events.map((f) => [f.type, f.data])).toEqual([
    [EventTypes.miniAppChanged, { kind: "refresh" }],
  ]);
  expect(JSON.stringify(event)).not.toMatch(/Complete|Not visible here|report|West annex/);
  await ok(s.sam.request("DELETE", "/api/v1/channels/" + board.id + "/members/user/" + s.miaId));
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow();
  await ok(s.sam.request("POST", "/api/v1/channels/" + board.id + "/members", { kind: "user", id: s.miaId }));
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow();
  await expect(recheckDelivery(ctx, ana, a)).resolves.toBeUndefined();
  const next = await openMiniAppMount(ctx, mia, scope);
  expect(next.snapshot.pages.visits?.rows[0]?.values.report).toBe("Complete");
  await ok(s.sam.request("POST", "/api/v1/channels/" + board.id + "/archive"));
  await expect(recheckDelivery(ctx, ana, a)).rejects.toThrow();
  await expect(recheckDelivery(ctx, mia, next)).rejects.toThrow();
});
