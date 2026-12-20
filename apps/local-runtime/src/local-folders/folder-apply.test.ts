import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { applyFixture, selection, ticket } from "./apply-fixture.js";

it("applies a single reviewed batch through the physical fence with mode changes, removal, create and linked rename", async () => {
  const f = await applyFixture(),
    p = await f.open(),
    input = selection(p);
  const prepared = await f.apply.prepare(input);
  expect(prepared).toMatchObject({
    kind: "confirm-apply",
    selection: input,
    baseline: p.baseline,
    alias: "Test files",
  });
  const result = await f.apply.applyFolderSelection(ticket(prepared));
  expect(result.kind).toBe("applied-selection");
  expect(result.pendingSync).toBe(false);
  expect(result.receipt.items).toEqual(p.items.map((i) => ({ itemId: i.itemId, outcome: "applied" })));
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Edited alpha.\nSecond line.");
  expect(await readFile(f.at("new/readme.md"), "utf8")).toBe("A new note.");
  expect(await readFile(f.at("renamed.md"), "utf8")).toBe("One unique rename.");
  expect((await stat(f.at("mode.txt"))).mode & 0o777).toBe(0o700);
  expect((await readdir(f.root)).sort()).toEqual(["docs", "mode.txt", "new", "renamed.md"]);
  const displaced = (await readdir(f.localVault)).filter((n) => n.endsWith(".old"));
  expect(displaced).toHaveLength(4);
  expect(f.events.calls).toBeGreaterThanOrEqual(7);
  expect(f.acknowledged.size).toBe(1);
  const wire = JSON.stringify(f.records);
  for (const secret of [
    "docs/alpha.md",
    "Edited alpha.",
    "old.md",
    "new/readme.md",
    f.root,
    f.localVault,
    "Original alpha.",
  ])
    expect(wire).not.toContain(secret);
  await expect(f.apply.applyFolderSelection(ticket(prepared))).rejects.toThrow();
  expect((await readdir(f.localVault)).filter((n) => n.endsWith(".old"))).toHaveLength(4);
}, 60000);

it("rejects unviewed, duplicate, foreign, missing deletion consent and renderer-injected paths and rechecks a whole subset at confirmation", async () => {
  const f = await applyFixture();
  const unseen = await f.open(false);
  await expect(f.apply.prepare(selection(unseen, "edited"))).rejects.toThrow();
  const p = await f.open(),
    input = selection(p, "edited", "removed"),
    change = input.choices[0]!;
  for (const bad of [
    { ...input, digest: "a".repeat(64) },
    { ...input, target: { ...input.target, originDeviceId: randomUUID() } },
    { ...input, choices: [change, change] },
    { ...input, choices: [{ ...change, itemId: randomUUID() }] },
    { ...input, choices: input.choices.map((c) => ({ ...c, remove: false })) },
    { ...input, choices: [{ ...change, path: "unknown" }] },
  ])
    await expect(f.apply.prepare(bad)).rejects.toThrow();
  const confirmation = await f.apply.prepare(input);
  await writeFile(f.at("remove.md"), "Keep recent edits.");
  await expect(f.apply.applyFolderSelection(ticket(confirmation))).rejects.toThrow();
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Original alpha.");
  expect(await readFile(f.at("remove.md"), "utf8")).toBe("Keep recent edits.");
  expect(f.permits.size).toBe(0);
}, 60000);

it("invalidates confirmation after account loss, fresh comparison, generation change or mode-only drift", async () => {
  const f = await applyFixture();
  const prepare = async () => ticket(await f.apply.prepare(selection(await f.open(), "edited")));
  const first = await prepare();
  const second = await prepare();
  await expect(f.apply.applyFolderSelection(first)).rejects.toThrow();
  f.control.live = false;
  await expect(f.apply.applyFolderSelection(second)).rejects.toThrow();
  f.control.live = true;
  const third = await prepare();
  await chmod(f.at("docs/alpha.md"), 0o400);
  await expect(f.apply.applyFolderSelection(third)).rejects.toThrow();
  await chmod(f.at("docs/alpha.md"), 0o600);
  const fourth = await prepare();
  await f.locks.freeze(
    { ...f.p, generation: 2, preparationId: randomUUID() },
    1,
    f.original.baseline,
    async () => true,
  );
  await expect(f.apply.applyFolderSelection(fourth)).rejects.toThrow();
  expect(f.permits.size).toBe(0);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Original alpha.");
}, 60000);

it("rechecks the publication after stage and stops at a late destination collision without reserving the paired source", async () => {
  const f = await applyFixture(),
    p = await f.open();
  f.events.authorize = async (n) => {
    if (n === 2) await writeFile(f.at("renamed.md"), "Existing local note.", { flag: "wx" });
  };
  const result = await f.run(selection(p, "renamed", "removed"));
  expect(result.receipt.items.map((i) => i.outcome)).toEqual(["conflict", "pending"]);
  expect(await readFile(f.at("renamed.md"), "utf8")).toBe("Existing local note.");
  expect(await readFile(f.at("old.md"), "utf8")).toBe("One unique rename.");
  expect(await readFile(f.at("remove.md"), "utf8")).toBe("Previously saved.");
}, 60000);
it("stops on late intermediate creation and never publishes to substituted parents", async () => {
  const f = await applyFixture(),
    p = await f.open();
  f.events.authorize = async (n) => {
    if (n === 2) await mkdir(f.at("new"));
  };
  const result = await f.run(selection(p, "added"));
  expect(result.receipt.items.map((i) => i.outcome)).toEqual(["conflict"]);
  expect(await readdir(f.at("new"))).toEqual([]);
}, 60000);

it("keeps a retained result reviewable after a bot grant change only under a newly synchronized revision", async () => {
  const f = await applyFixture();
  const old = await f.open();
  const oldTicket = ticket(await f.apply.prepare(selection(old, "edited")));
  await f.roots.update(f.folderId, async (r) => ({
    ...r,
    revision: 2,
    nonce: randomUUID(),
    pendingSync: true,
  }));
  await expect(f.apply.applyFolderSelection(oldTicket)).rejects.toThrow();
  await expect(f.open()).rejects.toThrow();
  await f.roots.update(f.folderId, async (r) => ({ ...r, pendingSync: false }));
  await expect(f.open()).rejects.toThrow();
  f.control.grant = { ...f.descriptor, reviewRevision: 2 };
  // A cached image still needs its matching signed transfer description.
  await expect(f.open()).rejects.toThrow();
  Object.assign(f.transfer, { reviewRevision: 2 });
  const view = await f.open();
  const answer = await f.run(selection(view, "edited"));
  expect(answer.receipt.items[0]?.outcome).toBe("applied");
  expect(
    f.records.every((x) => !!x && typeof x === "object" && "reviewRevision" in x && x.reviewRevision === 2),
  ).toBe(true);
  expect(f.acknowledged.size).toBe(1);
  expect(await readFile(f.at("docs/alpha.md"), "utf8")).toBe("Edited alpha.\nSecond line.");
}, 60000);

it("reviews an older release only after the next writer leaves, with fresh comparisons and an intact release proof", async () => {
  const f = await applyFixture();
  const first = await f.open();
  const prior = ticket(await f.apply.prepare(selection(first, "edited")));
  const newer = { ...f.p, generation: 2, preparationId: randomUUID(), serviceDeviceId: randomUUID() };
  await f.locks.freeze(newer, 1, f.original.baseline, async () => true);
  await expect(f.open()).rejects.toThrow();
  await f.locks.release(newer);
  await expect(f.apply.applyFolderSelection(prior)).rejects.toThrow();
  await expect(f.locks.release(f.g)).rejects.toThrow();
  const view = await f.open();
  const ticketBeforeNext = ticket(await f.apply.prepare(selection(view, "edited")));
  await f.locks.release({ ...newer, generation: 3, preparationId: randomUUID() });
  await expect(f.apply.applyFolderSelection(ticketBeforeNext)).rejects.toThrow();
  await writeFile(f.at("remove.md"), "Newer local work.");
  const latest = await f.open();
  expect(latest.items.find((i) => i.change.kind === "removed")?.status).toBe("conflict");
  expect((await f.run(selection(latest, "edited"))).receipt.items[0]?.outcome).toBe("applied");
  expect(await readFile(f.at("remove.md"), "utf8")).toBe("Newer local work.");
  // A different execution of the same preparation must never qualify.
  f.control.grant = { ...f.descriptor, generation: { ...f.g, sessionId: randomUUID() } };
  await expect(f.open()).rejects.toThrow();
}, 60000);
