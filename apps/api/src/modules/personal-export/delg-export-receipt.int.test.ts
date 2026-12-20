import { expect, it } from "vitest";
import { TestClient } from "../../testing";
import { readyExport } from "../../testing-exports";
import { makeNote, sharingFixture } from "../../testing-sharing";

const get = sharingFixture();
it("issues short-lived digests to the original active owner, rotates outstanding receipts and enforces the issuance budget", async () => {
  const f = get();
  await makeNote(f.sam);
  const { job, issue, url, deliver, current, cancel } = await readyExport(f);
  const otherSession = new TestClient(f.stack.baseUrl);
  expect(
    (
      await otherSession.request("POST", "/api/auth/sign-in/email", {
        email: "sam@example.test",
        password: "another-long-password",
      })
    ).status,
  ).toBe(200);
  expect((await otherSession.request("GET", url)).body).toMatchObject({
    status: "ready",
    requiresOriginalSession: true,
  });
  const route = `${url}/receipt`;
  for (const actor of [f.alex, f.eve, f.victor, otherSession]) {
    expect((await actor.request("POST", route, {})).status).toBeGreaterThanOrEqual(400);
  }
  const first = await issue(),
    second = await issue();
  expect(first.receipt === second.receipt).toBe(false);
  const rows = (
    await f.su.query(
      `select digest,inventory_digest,revoked_at,expires_at,extract(epoch from expires_at-created_at)::float8 as lifetime
  from app.personal_export_receipts where export_id=$1 order by created_at`,
      [job.id],
    )
  ).rows;
  expect(rows).toHaveLength(2);
  expect(rows[0].revoked_at).toBeTruthy();
  expect(rows[1].revoked_at).toBeNull();
  expect(rows[1].lifetime).toBeLessThanOrEqual(60);
  expect(rows[1].expires_at.getTime()).toBeLessThanOrEqual(Date.parse(current.expiresAt));
  expect(rows[1].digest).toMatch(/^[0-9a-f]{64}$/u);
  expect(JSON.stringify(rows).includes(first.receipt)).toBe(false);
  for (const actor of [f.alex, f.victor, f.eve, otherSession])
    expect((await deliver(second.receipt, actor)).ok).toBe(false);
  expect((await deliver(first.receipt)).ok).toBe(false);
  for (let i = 0; i < 3; i++) await issue();
  expect((await f.sam.request("POST", route, {})).status).toBe(429);
  await cancel();
  expect((await f.sam.request("POST", route, {})).status).toBeGreaterThanOrEqual(400);
  expect(
    (
      await f.su.query(
        "select count(*)::int n from app.personal_export_receipts where export_id=$1 and revoked_at is null",
        [job.id],
      )
    ).rows[0].n,
  ).toBe(0);
});
it("serializes cancellation with issuance and blocks every outstanding receipt", async () => {
  const f = get();
  const { job, cancel, url } = await readyExport(f, ["tasks"]);
  const [closed, issued] = await Promise.all([cancel(), f.sam.request("POST", `${url}/receipt`, {})]);
  expect(closed.status).toBe("cancelled");
  expect([200, 404, 409]).toContain(issued.status);
  expect(
    (
      await f.su.query(
        "select count(*)::int n from app.personal_export_receipts where export_id=$1 and revoked_at is null",
        [job.id],
      )
    ).rows[0].n,
  ).toBe(0);
});
