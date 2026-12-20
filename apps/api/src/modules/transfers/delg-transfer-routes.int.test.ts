import { expect, it } from "vitest";
import { TestClient } from "../../testing";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { privateTransferSource, reviewTransfer, transferApi } from "../../testing-transfers";

const get = keysFixture();
it("confines a single preview and cancellation to its live cookie, actor and origin", async () => {
  const f = get(),
    s = await privateTransferSource(f),
    second = new TestClient(f.stack.baseUrl);
  await ok(
    second.request("POST", "/api/auth/sign-in/email", {
      email: "sam@example.test",
      password: "yet-another-long-password",
    }),
  );
  const { cancel, confirm } = await reviewTransfer(f, s.draft());
  for (const client of [f.victor, f.eve, f.luis, second]) {
    expect((await client.request("POST", `${transferApi}/cancel`, cancel)).status).toBe(404);
    expect((await client.request("POST", `${transferApi}/confirm`, confirm)).status).toBe(404);
  }
  for (const [action, body] of [
    ["choices", { source: s.source }],
    ["preview", s.draft()],
    ["cancel", cancel],
    ["confirm", confirm],
  ] as const) {
    const response = await f.sam.request("POST", `${transferApi}/${action}`, body, {
      headers: { origin: "https://invalid.example.test" },
    });
    expect([401, 403]).toContain(response.status);
    expect(JSON.stringify(response.body)).not.toContain(s.draft().text);
  }
  const res = await f.sam.request("POST", `${transferApi}/cancel`, cancel);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect((await f.sam.request("POST", `${transferApi}/confirm`, confirm)).status).toBe(409);
  expect(
    (await f.su.query("select id from app.transfer_origins where organization_id=$1", [f.orgA])).rowCount,
  ).toBe(0);
}, 120000);
