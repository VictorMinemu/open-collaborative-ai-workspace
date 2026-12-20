import { randomUUID } from "node:crypto";
import { open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { applyFixture, proof, selection, ticket } from "./apply-fixture.js";
import { flushFolderApplications } from "./apply-outbox.js";
import { FolderRecovery } from "./recovery-copies.js";
import { FolderReview } from "./review.js";
import * as state from "./state.js";

it("cancels before confirmation and finishes a safe boundary when the remaining batch is stopped", async () => {
  const f = await applyFixture(),
    p = await f.open();
  const plan = selection(p, "edited", "mode", "removed");
  const approval = await f.apply.prepare(plan);
  f.apply.cancel(ticket(approval));
  await expect(f.apply.applyFolderSelection(ticket(approval))).rejects.toThrow();
  expect(f.permits.size).toBe(0);
  const next = await f.open();
  f.events.authorize = async (n) => {
    if (n === 2) expect(f.apply.interrupt(proof(next))).toBe(true);
  };
  const result = await f.run(selection(next, "edited", "mode", "removed"));
  expect(result.receipt.items.map((i) => i.outcome)).toEqual(["applied", "pending", "pending"]);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Edited alpha.\nSecond line.");
  expect((await stat(f.at("mode.txt"))).mode & 0o777).toBe(0o600);
  expect(await readFile(f.at("remove.md"), "utf8")).toBe("Previously saved.");
  expect(f.apply.interrupt(proof(next))).toBe(false);
  const updated = await f.open();
  expect(updated.items.find((i) => i.change.kind === "edited")?.status).toBe("applied");
  await expect(f.apply.prepare(selection(updated, "edited"))).rejects.toThrow();
}, 60000);
it("recovers a crash after the first publication from its own journal and never replays named writes", async () => {
  const f = await applyFixture(),
    p = await f.open();
  const approval = await f.apply.prepare(selection(p, "edited", "mode"));
  const save = state.saveState;
  let killed = false;
  const storage = vi.spyOn(state, "saveState").mockImplementation(async (dir, name, value) => {
    if (name.startsWith("apply-") && JSON.stringify(value).includes('"outcome":"applied"')) {
      killed = true;
      throw Error("Simulated loss of process after commit");
    }
    await save(dir, name, value);
  });
  try {
    await expect(f.apply.applyFolderSelection(ticket(approval))).rejects.toThrow();
  } finally {
    storage.mockRestore();
  }
  expect(killed).toBe(true);
  const identity = (await stat(f.at("docs/alpha.md"))).ino;
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Edited alpha.\nSecond line.");
  expect((await stat(f.at("mode.txt"))).mode & 0o777).toBe(0o600);
  await writeFile(f.at("docs/alpha.md"), "Subsequent editor save.");
  await flushFolderApplications(f.roots, f.link);
  await flushFolderApplications(f.roots, f.link);
  expect(f.acknowledged.size).toBe(1);
  expect([...f.acknowledged.values()][0]?.receipt.items.map((i) => i.outcome)).toEqual([
    "applied",
    "pending",
  ]);
  expect((await stat(f.at("docs/alpha.md"))).ino).toBe(identity);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Subsequent editor save.");
  const again = await new FolderReview(f.roots, f.link).reviewFolderResult(f.target);
  expect(again.items.find((i) => i.change.kind === "edited")?.status).toBe("applied");
  expect(again.items.find((i) => i.change.kind === "mode")?.status).toBe("ready");
  expect(f.permits.size).toBe(1);
}, 60000);
it("retries a lost path-free completion after reconnect even with newer bytes on the device", async () => {
  const f = await applyFixture(),
    p = await f.open();
  let interrupted = true;
  f.events.reporting = async () => {
    if (interrupted) throw Error("lost reply");
  };
  const result = await f.run(selection(p, "edited"));
  expect(result.pendingSync).toBe(true);
  expect(result.receipt.items.map((i) => i.outcome)).toEqual(["applied"]);
  await writeFile(f.at("docs/alpha.md"), "Written while offline.");
  f.control.live = false;
  await expect(flushFolderApplications(f.roots, f.link)).rejects.toThrow();
  f.control.live = true;
  interrupted = false;
  await flushFolderApplications(f.roots, f.link);
  const length = f.records.length;
  await flushFolderApplications(f.roots, f.link);
  expect(f.records).toHaveLength(length);
  expect(f.acknowledged.size).toBe(1);
  expect(f.permits.size).toBe(1);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Written while offline.");
  expect((await readdir(f.localVault)).filter((s) => s.endsWith(".old"))).toHaveLength(1);
}, 60000);
it("keeps a divergent version and saves a separately confirmed return under a distinct exclusive name", async () => {
  const f = await applyFixture();
  await writeFile(f.at("docs/alpha.md"), "Local save.");
  await writeFile(f.at("remove.md"), "Local note.");
  const p = await f.open();
  const item = (kind: string) => p.items.find((i) => i.change.kind === kind)!.itemId;
  await expect(f.apply.prepare(selection(p, "edited"))).rejects.toThrow();
  const copy = { itemId: item("edited"), decision: "copy" as const, path: "copies/server.md" };
  const keep = { itemId: item("removed"), decision: "keep" as const };
  for (const path of ["docs/alpha.md", "old.md", "../outside", ".env", "renamed.md"])
    await expect(f.apply.prepare({ ...proof(p), choices: [{ ...copy, path }] })).rejects.toThrow();
  const result = await f.run({ ...proof(p), choices: [copy, keep] });
  expect(result.receipt.items.map((i) => i.outcome)).toEqual(["applied", "kept"]);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Local save.");
  expect(await readFile(f.at("remove.md"), "utf8")).toBe("Local note.");
  expect(await readFile(f.at(copy.path), "utf8")).toBe("Edited alpha.\nSecond line.");
  expect(JSON.stringify(f.records)).not.toContain(copy.path);
}, 60000);
it("keeps late saves through a displaced editor handle and recovers only to a newly checked empty destination", async () => {
  const f = await applyFixture();
  const file = await open(f.at("docs/alpha.md"), "r+");
  const copies = new FolderRecovery(f.roots, f.link);
  const query = { folderId: f.g.folderId, revision: 1, originDeviceId: f.p.originDeviceId };
  try {
    await f.run(selection(await f.open(), "edited"));
    const before = await copies.list(query);
    expect(before.items).toHaveLength(1);
    const row = before.items[0]!;
    expect(row).toMatchObject({ path: "docs/alpha.md", lateSave: false });
    const request = { ...query, id: row.id, sha256: row.sha256, path: "restored.md" };
    const stale = await copies.prepare(request);
    await file.truncate(0);
    await file.writeFile("Late editor save.");
    await file.sync();
    await expect(copies.confirm(ticket(stale))).rejects.toThrow();
    const latest = await copies.list(query);
    expect(latest.items[0]).toMatchObject({ id: row.id, lateSave: true });
    const fresh = { ...request, sha256: latest.items[0]!.sha256 };
    await expect(copies.prepare({ ...fresh, id: randomUUID() })).rejects.toThrow();
    await expect(copies.list({ ...query, originDeviceId: randomUUID() })).rejects.toThrow();
    const prepared = await copies.prepare(fresh);
    await writeFile(f.at("restored.md"), "Existing editor file.", { flag: "wx" });
    await expect(copies.confirm(ticket(prepared))).rejects.toThrow();
    expect(await readFile(f.at("restored.md"), "utf8")).toBe("Existing editor file.");
    const final = await copies.prepare({ ...fresh, path: "recovered.md" });
    expect((await copies.confirm(ticket(final))).kind).toBe("copied");
    await expect(copies.confirm(ticket(final))).rejects.toThrow();
    expect(await readFile(f.at("recovered.md"), "utf8")).toBe("Late editor save.");
    expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Edited alpha.\nSecond line.");
    expect((await copies.list(query)).items[0]?.sha256).toBe(fresh.sha256);
  } finally {
    await file.close();
  }
}, 60000);
