import { randomUUID } from "node:crypto";
import { topic } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectionBoard } from "../../testing-mini-app-boards";
import { ok, type SkillsStack } from "../../testing-skills";
import { appSession, fixtureContext, grantFixture, miniAppStack } from "./fixtures";
import { openMiniAppMount, recheckDelivery, verifyMount } from "./mounts";
import { readCollection } from "./read";
import { currentRelease, decideAs, proposeAs } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

async function prepareBoard() {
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
  return { ctx, scope, board, ana, mia, a, b };
}

it("keeps a board permission loss terminal despite a fast regrant, without closing unrelated sessions", async () => {
  const { ctx, scope, ana, mia, a, b } = await prepareBoard();
  const path = "/api/v1/permission-rules";
  const rule = await ok(
    s.sam.request("POST", path, {
      subjectKind: "user",
      subjectId: s.miaId,
      permission: "channel.post",
      effect: "deny",
    }),
  );
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow();
  const limited = await openMiniAppMount(ctx, mia, scope);
  expect(limited.snapshot.collections[0]?.operations).not.toContain("update");
  await ok(s.sam.request("DELETE", path + "/" + rule.id));
  await expect(recheckDelivery(ctx, mia, b)).rejects.toThrow();
  await expect(ctx.core.realtime.replay(mia, topic("map", b.mountId), b.lastSeq)).rejects.toThrow();
  await recheckDelivery(ctx, ana, a);
  expect((await openMiniAppMount(ctx, mia, scope)).snapshot.collections[0]?.operations).toContain("update");
});

it("drops a projection that was blocked on a second connection while the viewer was removed", async () => {
  const { ctx, board, ana, mia, a, b } = await prepareBoard();
  const gate = new pg.Client(s.stack.db.superuserUrl);
  await gate.connect();
  await gate.query("begin");
  await gate.query("lock table app.board_cards in access exclusive mode");
  const delayed = ctx.core.db
    .withTenant(mia, async (tx) => {
      const { access } = await verifyMount(tx, ctx, mia, b.mountId, b);
      return readCollection(tx, ctx, access, { op: "ocw.db.query", alias: "visits", query: {} }, b.mountId);
    })
    .then(async (page) => {
      await recheckDelivery(ctx, mia, b);
      return page;
    });
  const assertion = expect(delayed).rejects.toMatchObject({ code: "mini_app_unavailable" });
  try {
    await expect
      .poll(
        async () =>
          Number(
            (
              await s.su.query(
                "select count(*) from pg_locks where relation='app.board_cards'::regclass and not granted",
              )
            ).rows[0].count,
          ),
        { timeout: 10000 },
      )
      .toBeGreaterThan(0);
    await ok(s.sam.request("DELETE", "/api/v1/channels/" + board.id + "/members/user/" + s.miaId));
  } finally {
    await gate.query("rollback");
    await gate.end();
  }
  await assertion;
  await recheckDelivery(ctx, ana, a);
});
