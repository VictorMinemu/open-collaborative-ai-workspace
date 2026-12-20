import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { startExportWorld } from "../../testing-chat-export";
import { ok } from "../../testing-sandbox";

let w: Awaited<ReturnType<typeof startExportWorld>>;
let id: string;
beforeAll(async () => {
  w = await startExportWorld();
  id = String(
    (await ok(w.victor.request("POST", "/api/v1/channels", { name: "releases", visibility: "private" }))).id,
  );
  await ok(w.victor.request("POST", `/api/v1/channels/${id}/members`, { kind: "user", id: w.samId }));
  await ok(
    w.victor.request("POST", `/api/v1/conversations/${id}/messages`, {
      body: "A reviewed decision with accents. Café.",
    }),
  );
}, 240000);
afterAll(async () => {
  await w?.stop();
});
function request(who: TestClient, channel: string, body: unknown) {
  return fetch(`${w.stack.baseUrl}/api/v1/conversations/${channel}/export`, {
    method: "POST",
    headers: { origin: WEB_ORIGIN, cookie: who.cookieHeader, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
for (const format of ["markdown", "pdf"] as const)
  it(`the same ${format} bytes download and save privately with one request key`, async () => {
    const response = await request(w.sam, id, { format, destination: "download" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-type")).toContain(
      format === "markdown" ? "text/markdown" : "application/pdf",
    );
    const data = Buffer.from(await response.arrayBuffer());
    if (format === "markdown") expect(data.toString()).toContain("Café.");
    else expect(data.subarray(0, 5).toString()).toBe("%PDF-");
    const input = {
      format,
      destination: "saved",
      requestId: randomUUID(),
      name: format === "markdown" ? "Decision.md" : "Decision.pdf",
    };
    const saved = await request(w.sam, id, input);
    expect(saved.status).toBe(200);
    const receipt = (await saved.json()) as { savedFileId: string };
    expect(Object.keys(receipt)).toEqual(["savedFileId"]);
    expect(data.equals(await w.read(receipt.savedFileId))).toBe(true);
    expect(await (await request(w.sam, id, input)).json()).toEqual(receipt);
    // A conversation export contains multiple authors. It cannot acquire personal
    // authorship or become a directly shareable file through an idempotent save.
    const proof = await w.su.query(
      "select origin, trusted, inherited, author_id from app.saved_file_provenance where saved_file_id=$1 order by version",
      [receipt.savedFileId],
    );
    expect(proof.rows).toEqual([{ origin: "generated", trusted: false, inherited: true, author_id: null }]);
  }, 60000);
it("matches unavailable, revoked, cross-tenant and unknown IDs and never accepts claimed content", async () => {
  const q = { format: "markdown", destination: "download" };
  expect((await request(w.sam, id, { ...q, content: "forged" })).status).toBe(400);
  await ok(w.victor.request("DELETE", `/api/v1/channels/${id}/members/user/${w.samId}`));
  for (const res of [
    await request(w.sam, id, q),
    await request(w.eve, id, q),
    await request(w.victor, randomUUID(), q),
  ]) {
    expect(res.status).toBe(404);
    expect((await res.text()).includes("reviewed decision")).toBe(false);
  }
  expect((await w.keys()).length).toBe(2);
});
