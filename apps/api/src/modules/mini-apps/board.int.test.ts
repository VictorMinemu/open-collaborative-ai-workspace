import { randomUUID } from "node:crypto";
import { type MiniAppRpc, MiniAppRpcReply } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectionBoard } from "../../testing-mini-app-boards";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantFixture, miniAppStack } from "./fixtures";
import { openMiniAppMount, recheckDelivery } from "./mounts";
import { appRoute, currentRelease, decideAs, proposeAs } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("binds the exact board during review and mount, restricts cross-source RPCs and rechecks drift before delivery", async () => {
  const board = await inspectionBoard(s, false);
  const ctx = fixtureContext(s);
  const review = await proposeAs(s.ana, { ...board.example, requestId: randomUUID() });
  expect((await decideAs(s.sam, review)).status).toBe("applied");
  const { scope } = await currentRelease(s, review.appId);
  await grantFixture(s, review.appId, { kind: "team", id: s.sales }, [board.collection]);
  const ana = await appSession(s),
    mia = await appSession(s, "mia");
  const hidden = await openMiniAppMount(ctx, mia, scope);
  expect(hidden.snapshot.collections).toEqual([]);
  expect(JSON.stringify(hidden.snapshot)).not.toMatch(/West annex|visit|Private|Pre-report|CANARY/i);
  const mount = await openMiniAppMount(ctx, ana, scope);
  expect(mount.snapshot.pages.visits?.rows[0]).toMatchObject({ id: board.cardId, own: true, editable: true });
  expect(JSON.stringify(mount)).not.toMatch(/CANARY|Private description|private_note/);
  const { handle, mountId } = mount;
  const call = {
    op: "ocw.db.update",
    alias: "visits",
    version: board.version,
    id: board.cardId,
    values: { report: "Updated in app" },
    unset: [],
  } as const;
  const confirmation = { id: randomUUID(), issuedAt: new Date().toISOString() };
  const body: MiniAppRpc = { scope, handle, mountId, seq: 1, call: { ...call, unset: [] }, confirmation };
  const rpc = (value: unknown) => s.ana.request("POST", appRoute(review.appId) + "/rpc", value);
  await fails(rpc({ ...body, call: { ...call, channelId: randomUUID() } }), 400);
  await fails(rpc({ ...body, scope: { ...scope, appId: randomUUID() } }), 404);
  await fails(rpc({ ...body, call: { ...call, alias: "notes" } }), 404);
  expect(MiniAppRpcReply.parse(await ok(rpc(body))).result).toMatchObject({
    kind: "saved",
    id: board.cardId,
  });
  expect(MiniAppRpcReply.parse(await ok(rpc({ ...body, seq: 2 }))).result).toMatchObject({
    kind: "saved",
    id: board.cardId,
  });
  const stale = await ok(rpc({ ...body, seq: 3, confirmation: { ...confirmation, id: randomUUID() } }));
  expect(stale.result).toEqual({ kind: "error", code: "conflict" });
  expect(JSON.stringify(stale)).not.toMatch(/CANARY|Updated in app|description/);
  expect((await ok(s.ana.request("GET", board.path + "/" + board.cardId))).fields.report).toBe(
    "Updated in app",
  );
  expect(
    (await s.su.query("select count(*)::int n from app.mini_app_documents where app_id=$1", [review.appId]))
      .rows[0].n,
  ).toBe(0);
  await s.su.query(
    "update app.boards set fields=jsonb_set(fields,'{0,label}',to_jsonb('Location'::text)) where conversation_id=$1",
    [board.id],
  );
  await expect(recheckDelivery(ctx, ana, mount)).rejects.toThrow();
  await expect(openMiniAppMount(ctx, await appSession(s, "leo"), scope)).rejects.toThrow();
});
