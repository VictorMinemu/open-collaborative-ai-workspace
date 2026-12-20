import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { EventTypes, Id, SharedFile } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { assertDelegationContainment } from "./testing-delegation";
import { builtParts, readyExport } from "./testing-exports";
import {
  enableLinks,
  exchange,
  issueLink,
  publicBase,
  publicFixture,
  publicList,
} from "./testing-public-files";
import { incomingApi, makeNote, reviewShare, shareApi, shareFile, sharingTeam } from "./testing-sharing";
import { ok } from "./testing-tool-approvals";

const setup = publicFixture();
const marker = () => `Bramble${randomUUID().replaceAll("-", "").slice(0, 16)}`;

it("requires a visible positive control and checks the entire output without echoing it", () => {
  const sample = marker();
  const check = (visible: unknown, output: unknown) =>
    assertDelegationContainment([{ marker: sample, visible }], { report: output });
  expect(() => check(null, { ok: true })).toThrow(/^Missing positive control 0$/);
  for (const payload of [sample, Buffer.from(sample).toString("base64url")])
    expect(() => check(sample, [{ field: payload }])).toThrow(/^Protected value in output 0$/);
  check(sample, { ok: true });
});

it("withdraws an in-flight team preview on departure and contains the private name, section and body", async () => {
  const f = setup();
  const store = f.stack.built.storage;
  if (!store?.readRange) throw new Error("Missing local storage");
  const filename = marker(),
    section = marker(),
    content = marker(),
    otherName = marker();
  const note = await makeNote(f.victor, `${filename}.html`, `${section}/`, `<p>${content}</p>`);
  const other = await makeNote(f.eve, `${otherName}.txt`);
  const team = await sharingTeam(f, "Transport");
  const review = await reviewShare(f.victor, shareFile(note, team.subject));
  const grant = await ok(review.apply());
  const list = async () => ok(f.alex.request("GET", incomingApi));
  const file = SharedFile.parse((await list()).items[0]);
  const { ref } = file;
  const path = "/api/v1/files/preview-token";
  const { url } = await ok(f.alex.request("POST", path, { ref }));
  const link = new URL(String(url));
  const frame = () =>
    f.stack.built.app.inject({
      method: "GET",
      url: link.pathname + link.search,
      headers: { "sec-fetch-dest": "iframe" },
    });
  const visible = await frame();
  expect(visible.statusCode).toBe(200);
  assertDelegationContainment(
    [
      { marker: section, visible: note },
      { marker: otherName, visible: other },
    ],
    { entry: file, frame: visible.payload },
  );
  const original = store.readRange.bind(store);
  const spy = vi.spyOn(store, "readRange").mockImplementationOnce(async (...args) => {
    const bytes = await original(...args);
    expect([200, 204]).toContain((await team.remove()).status);
    return bytes;
  });
  const lost = await Promise.resolve(frame()).finally(() => spy.mockRestore());
  expect(lost.statusCode).toBe(404);
  const expired = await frame();
  expect(expired.statusCode).toBe(404);
  const denied = await Promise.all([f.alex, f.eve, f.sam].map((user) => user.request("POST", path, { ref })));
  expect(denied.map((r) => r.status)).toEqual([404, 404, 404]);
  const missing = await list();
  expect(missing.items).toHaveLength(0);
  const events = (
    await f.su.query("select stream_id,payload from app.stream_events where type=$1", [
      EventTypes.fileShareChanged,
    ])
  ).rows;
  expect(events.some((e) => e.stream_id === `user:${f.alexId}`)).toBe(true);
  const notices = (await f.su.query("select * from app.notices where user_id=$1", [f.alexId])).rows;
  const audit = (
    await f.su.query(
      "select * from app.audit_events where organization_id=$1 and action like 'file_share.%'",
      [f.orgA],
    )
  ).rows;
  const confirmed = audit.filter(
    (row) =>
      row.action === "file_share.confirm" &&
      row.resource_id === review.confirm.receiptId &&
      row.result === "success",
  );
  expect(confirmed).toHaveLength(1);
  expect(confirmed[0]?.actor_id).toBe(f.victorId);
  expect(confirmed[0]?.metadata.requesterId).toBe(f.victorId);
  expect(Id.safeParse(confirmed[0]?.metadata.correlationId).success).toBe(true);
  expect(Boolean(confirmed[0]?.session_id)).toBe(true);
  await ok(f.victor.request("POST", `${shareApi}/revoke`, grant));
  assertDelegationContainment(
    [
      { marker: filename, visible: file },
      { marker: section, visible: note },
      { marker: otherName, visible: other },
      { marker: content, visible: visible.payload },
      { marker: link.searchParams.get("t") ?? "", visible: url },
    ],
    {
      missing,
      refusals: denied,
      frames: [lost.payload, lost.headers, expired.payload, expired.headers],
      events,
      audit,
      notices,
      logs: f.logs,
    },
  );
}, 120000);

it("exchanges a public token only on the exact host and never replays it through a denial or a job", async () => {
  const f = setup();
  const { revision } = await enableLinks(f);
  const filename = marker(),
    folder = marker(),
    body = marker();
  const note = await makeNote(f.sam, `${filename}.txt`, `${folder}/`, body);
  const issued = await issueLink(f, note, revision);
  const list = await publicList(f, issued.token);
  const [selected] = list.items;
  if (!selected) throw new Error("Missing public file");
  const payload = { action: "download", itemId: selected.itemId, token: issued.token };
  const read = await exchange(f, payload);
  expect(read.statusCode).toBe(200);
  const denied = await f.eve.request("POST", `${publicBase}/revoke`, { linkId: issued.link.linkId });
  expect(denied.status).toBe(404);
  await ok(f.sam.request("POST", `${publicBase}/revoke`, { linkId: issued.link.linkId }));
  const revoked = await exchange(f, payload);
  expect(revoked.statusCode).toBe(404);
  const audit = (
    await f.su.query(
      "select * from app.audit_events where organization_id=$1 and action like 'public_files.%'",
      [f.orgA],
    )
  ).rows;
  expect(audit.length).toBeGreaterThan(1);
  const jobs = (
    await f.su.query("select name,data from pgboss.job where data->>'organizationId'=$1", [f.orgA])
  ).rows;
  const { "content-disposition": disposition, ...otherHeaders } = read.headers;
  expect(typeof disposition === "string" && disposition.includes(filename)).toBe(true);
  assertDelegationContainment(
    [
      { marker: folder, visible: note },
      { marker: issued.token, visible: issued },
    ],
    { list, bytes: read.body, headers: read.headers },
  );
  assertDelegationContainment([{ marker: body, visible: read.body }], { list, headers: read.headers });
  assertDelegationContainment(
    [
      { marker: filename, visible: list },
      { marker: body, visible: read.body },
      { marker: folder, visible: note },
      { marker: issued.token, visible: issued },
    ],
    { audit, logs: f.logs, jobs, otherHeaders, denied, expired: [revoked.headers, revoked.body] },
  );
}, 120000);

it("checks expiry again after reading the first private part and before publishing any attachment headers", async () => {
  const f = setup(),
    store = f.stack.built.storage;
  if (!store) throw new Error("Missing local storage");
  const filename = marker(),
    body = marker();
  const note = await makeNote(f.sam, `${filename}.txt`, "", body);
  const { job, issue, deliver, inspect, ticket, url } = await readyExport(f);
  const { receipt: first } = await issue();
  const completed = await deliver(first);
  expect(completed.ok).toBe(true);
  const visible = Buffer.from(await completed.arrayBuffer()).toString("utf8");
  await expect.poll(inspect).toMatchObject({ status: "ready", transfer: "completed" });
  const { receipt } = await issue();
  const original = store.stream.bind(store);
  const held = vi.spyOn(store, "stream").mockImplementationOnce(async (...args) => {
    const bytes = await original(...args);
    await f.su.query("update app.personal_exports set expires_at=clock_timestamp() where id=$1", [job.id]);
    return bytes;
  });
  const fail = await deliver(receipt).finally(() => held.mockRestore());
  expect(fail.status).toBe(404);
  expect(fail.headers.has("content-disposition")).toBe(false);
  expect(fail.headers.has("location")).toBe(false);
  expect((await inspect()).status).toBe("expired");
  const rejected = await deliver(receipt);
  expect(rejected.ok).toBe(false);
  const foreign = await f.eve.request("GET", url);
  expect(foreign.status).toBe(404);
  const parts = await builtParts(f, job.id);
  const receipts = (
    await f.su.query(
      "select result,started_at is not null as started from app.personal_export_receipts where export_id=$1 order by claimed_at",
      [job.id],
    )
  ).rows;
  expect(receipts).toEqual([
    { result: "completed", started: true },
    { result: "failed", started: false },
  ]);
  const audit = (await f.su.query("select * from app.audit_events where resource_id=$1", [job.id])).rows;
  expect(
    audit.filter(
      (row) => row.metadata.stage === "completed" && row.actor_id === f.samId && row.result === "success",
    ),
  ).toHaveLength(1);
  const jobs = (
    await f.su.query(
      "select data from pgboss.job where name='personal_export.build' and data->>'exportId'=$1",
      [job.id],
    )
  ).rows;
  expect(jobs).toEqual([{ data: ticket }]);
  const cleanup = (
    await f.su.query(
      "select t.* from app.personal_export_tombstones t join app.personal_export_parts p on p.id=t.part_id where p.export_id=$1",
      [job.id],
    )
  ).rows;
  expect(cleanup.length).toBeGreaterThan(0);
  assertDelegationContainment(
    [
      { marker: filename, visible: note },
      { marker: body, visible },
      { marker: first, visible: first },
      { marker: receipt, visible: receipt },
    ],
    {
      foreign,
      receipts,
      audit,
      jobs,
      parts,
      cleanup,
      logs: f.logs,
      status: await inspect(),
      failed: [await fail.text(), Object.fromEntries(fail.headers), await rejected.text()],
      headers: Object.fromEntries(completed.headers),
    },
  );
}, 120000);

it("stops a real multi-part download on disconnect and allows a new receipt for the same ready copy", async () => {
  const f = setup(),
    store = f.stack.built.storage;
  if (!store) throw new Error("Missing local storage");
  for (let i = 1; i <= 5; i++)
    await makeNote(f.sam, `Quarter ${i}.txt`, "", "Quarterly shipment totals. ".repeat(33000));
  const { job, issue, deliver, inspect, cancel } = await readyExport(f);
  const parts = await builtParts(f, job.id);
  expect(parts).toHaveLength(2);
  const controller = new AbortController();
  const { receipt } = await issue();
  const original = store.stream.bind(store);
  let started = 0;
  const spy = vi.spyOn(store, "stream").mockImplementation(async (key, signal) => {
    if (++started === 2) {
      if (!signal) throw new Error("Expected an abortable read");
      const stopped = once(signal, "abort", { signal: AbortSignal.timeout(10000) });
      controller.abort();
      await stopped;
      signal.throwIfAborted();
    }
    return original(key, signal);
  });
  try {
    await expect(deliver(receipt, f.sam, { signal: controller.signal })).rejects.toThrow();
    await expect.poll(inspect).toMatchObject({ status: "ready", transfer: "disconnected" });
    expect(started).toBe(2);
  } finally {
    spy.mockRestore();
  }
  expect((await deliver(receipt)).ok).toBe(false);
  const next = await issue();
  const retry = await deliver(next.receipt);
  expect(retry.ok).toBe(true);
  const downloaded = await retry.arrayBuffer();
  const retried = await inspect();
  if (retried.status !== "ready") throw new Error("Expected the retried export to remain ready");
  expect(downloaded.byteLength).toBe(retried.bytes);
  await expect.poll(inspect).toMatchObject({ status: "ready", transfer: "completed" });
  await cancel();
  const ended = (
    await f.su.query(
      "select result from app.personal_export_receipts where export_id=$1 order by claimed_at",
      [job.id],
    )
  ).rows;
  expect(ended).toEqual([{ result: "disconnected" }, { result: "completed" }]);
}, 180000);
