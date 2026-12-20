import { createHash, randomUUID } from "node:crypto";
import { Id, INSTALLED_WORKSPACE_ORIGIN, PersonalExportReceipt, workspaceViewerKey } from "@ocw/contracts";
import { expect, it } from "vitest";
import { readyExport } from "../../testing-exports";
import { makeNote, replaceNote, sharingFixture } from "../../testing-sharing";

const get = sharingFixture();
it("requires a single first-party form field and atomically consumes the receipt only once", async () => {
  const f = get();
  await makeNote(f.sam);
  const { job, issue, deliver, url, current, cancel, inspect } = await readyExport(f);
  const { receipt } = await issue();
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(`${f.stack.baseUrl}${url}/download`, {
      method,
      headers: { cookie: f.sam.cookieHeader },
    });
    expect(response.ok).toBe(false);
  }
  const refusals: Record<string, string>[] = [
    { range: "bytes=0-10" },
    { origin: "https://another.invalid" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-mode": "cors" },
    { "sec-fetch-dest": "empty" },
    { "content-type": "application/json" },
    { cookie: "" },
    { authorization: "Bearer unrelated" },
  ];
  for (const headers of refusals) {
    const response = await deliver(receipt, f.sam, { headers });
    expect(response.ok).toBe(false);
    expect(response.headers.has("content-disposition")).toBe(false);
  }
  for (const body of [
    `receipt=${receipt}&receipt=${receipt}`,
    `receipt=${receipt}&extra=1`,
    "receipt=",
    `receipt=${"a".repeat(500)}`,
  ]) {
    expect((await deliver(receipt, f.sam, { body })).ok).toBe(false);
  }
  expect((await deliver(receipt, f.sam, { query: "?extra=1" })).ok).toBe(false);
  const results = await Promise.all([deliver(receipt), deliver(receipt)]);
  expect(results.filter((response) => response.ok)).toHaveLength(1);
  const archive = results.find((response) => response.ok);
  if (!archive) throw new Error("No archive");
  expect(archive.headers.get("content-type")).toContain("application/zip");
  expect(archive.headers.get("content-length")).toBe(String(current.bytes));
  expect(archive.headers.get("x-content-type-options")).toBe("nosniff");
  expect(archive.headers.get("content-disposition")).toBe('attachment; filename="personal-data.zip"');
  expect(archive.headers.get("cache-control")).toContain("no-store");
  expect(archive.headers.has("location")).toBe(false);
  const body = Buffer.from(await archive.arrayBuffer());
  expect(body.length).toBe(current.bytes);
  expect(createHash("sha256").update(body).digest("hex")).toBe(current.sha256);
  expect((await deliver(receipt)).ok).toBe(false);
  await expect
    .poll(
      async () =>
        (await f.su.query("select result from app.personal_export_receipts where export_id=$1", [job.id]))
          .rows[0]?.result,
    )
    .toBe("completed");
  expect(await inspect()).toMatchObject({ status: "ready", transfer: "completed" });
  const audit = (await f.su.query("select metadata from app.audit_events where resource_id=$1", [job.id]))
    .rows;
  expect(audit.length).toBeGreaterThan(2);
  expect(JSON.stringify(audit).includes(receipt)).toBe(false);
  await cancel();
});
it("rejects the first byte after an included revision changes, including changes after issuance", async () => {
  const f = get(),
    file = await makeNote(f.sam, "Withdrawal.txt");
  const { issue, deliver, inspect } = await readyExport(f);
  const { receipt } = await issue();
  await replaceNote(f.sam, file.id, 1, "Withdraw the earlier copy.");
  const denied = await deliver(receipt);
  expect(denied.ok).toBe(false);
  expect(denied.headers.has("content-disposition")).toBe(false);
  expect((await inspect()).status).toBe("changed");
});

it("accepts a desktop save only in the original installed owner session, with a private first-party form", async () => {
  const f = get();
  await makeNote(f.alex);
  const { url, current, deliver } = await readyExport(f, ["files"], { client: f.alex, userId: f.alexId });
  const me = await f.alex.request("GET", "/api/v1/me");
  const viewer = { sessionId: Id.parse(me.body?.sessionId), userId: f.alexId, organizationId: f.orgA };
  const headers = {
    origin: INSTALLED_WORKSPACE_ORIGIN,
    "x-ocw-client": "desktop",
    "x-ocw-workspace": "installed",
    "x-ocw-viewer": workspaceViewerKey(viewer),
  };
  const fresh = await f.alex.request("GET", url, undefined, { headers });
  expect(fresh.status).toBe(200);
  expect(fresh.body?.id).toBe(current.id);
  expect(fresh.headers.get("cache-control")).toContain("no-store");
  const issue = await f.alex.request("POST", url + "/receipt", {}, { headers });
  expect(issue.status).toBe(200);
  const { receipt } = PersonalExportReceipt.parse(issue.body);
  const form = {
    ...headers,
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-site": "none",
  };
  for (const invalid of [
    { "x-ocw-viewer": workspaceViewerKey({ ...viewer, sessionId: randomUUID() }) },
    { "x-ocw-client": "web" },
    { "x-ocw-workspace": "" },
    { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-mode": "cors" },
    { "sec-fetch-dest": "document" },
    { origin: "https://another.invalid" },
    { range: "bytes=0-1" },
  ] as Record<string, string>[]) {
    const denied = await deliver(receipt, f.alex, { headers: { ...form, ...invalid } });
    expect(denied.ok).toBe(false);
    expect(denied.headers.has("content-disposition")).toBe(false);
  }
  const archive = await deliver(receipt, f.alex, { headers: form });
  expect(archive.status).toBe(200);
  expect(
    createHash("sha256")
      .update(new Uint8Array(await archive.arrayBuffer()))
      .digest("hex"),
  ).toBe(current.sha256);
  expect((await deliver(receipt, f.alex, { headers: form })).ok).toBe(false);
});
