import { afterAll, beforeAll, expect, it } from "vitest";
import { startUsageWorkspace } from "../../testing-usage";

let w: Awaited<ReturnType<typeof startUsageWorkspace>>;
beforeAll(async () => {
  w = await startUsageWorkspace(true);
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
it("a queued controller cannot replace the checked out prompt's payer and a mismatched execution is refused", async () => {
  const s = await w.open();
  const p = await s.prompt();
  await w.su.query(
    "insert into app.work_prompts (organization_id,work_session_id,author_user_id,body,status,position) values ($1,$2,$3,'other','queued',20)",
    [w.org, s.id, w.other.userId],
  );
  expect(await s.generate()).toBe(200);
  await expect.poll(s.rows, { timeout: 5000 }).toHaveLength(1);
  const {
    rows: [stored],
  } = await w.su.query("select execution_grant from app.work_prompts where id=$1", [p.id]);
  expect(stored.execution_grant).toMatchObject({
    payerId: w.userId,
    authority: "proxy",
    sessionId: s.id,
    promptId: p.id,
  });
  expect(await s.rows()).toMatchObject([
    { grant_id: stored.execution_grant.id, requester_user_id: w.userId },
  ]);
  await w.su.query("update app.work_prompts set author_user_id=$1 where id=$2", [w.other.userId, p.id]);
  expect(await s.generate()).toBeGreaterThanOrEqual(400);
  expect(await s.rows()).toHaveLength(1);
});
it("a session key captured before reassignment cannot charge its new owner", async () => {
  const s = await w.open();
  await s.prompt();
  await w.su.query("update app.work_sessions set created_by=$1 where id=$2", [w.other.userId, s.id]);
  expect(await s.generate()).toBeGreaterThanOrEqual(400);
  expect(await s.rows()).toHaveLength(0);
});
