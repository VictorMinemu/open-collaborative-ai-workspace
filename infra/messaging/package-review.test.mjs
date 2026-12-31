import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  candidate,
  inspectCandidate,
  permitsInstall,
  verifyClosure,
  verifyPatch,
  verifyPublication,
} from "./package-review.mjs";

const now = Date.parse("2026-12-13T22:00:00Z");
const meta = {
  name: candidate.name,
  version: candidate.version,
  repository: { url: candidate.source },
  engines: { node: ">=20.0.0" },
  scripts: { preinstall: "node ./engine-requirements.js" },
  dist: { integrity: candidate.integrity, tarball: candidate.archive },
};
const check = (overrides = {}) =>
  inspectCandidate({
    meta,
    publishedAt: "2026-12-05T22:22:03.709Z",
    digest: candidate.integrity,
    now,
    verdict: "SUS",
    reasons: ["too-new"],
    ...overrides,
  });
test("requires a deliberate approval of this exact SUS receipt", () => {
  const r = check();
  assert.equal(r.status, "pending");
  assert.equal(permitsInstall(r), false);
  assert.equal(permitsInstall(r, { ...r.review, approved: true, digest: "different" }), false);
  assert.equal(permitsInstall(r, { ...r.review, approved: true }), true);
  assert.equal(permitsInstall(check({ verdict: "ASSUMED" })), false);
});
test("rechecks every approved registry field before accepting a refreshed archive", () => {
  const original = { ...meta, license: "MIT" };
  const row = {
    ...candidate,
    publishedAt: "2026-12-05T22:22:03.709Z",
    license: original.license,
    scripts: original.scripts,
    engines: original.engines,
  };
  const verify = (record, at = row.publishedAt, digest = row.integrity) =>
    verifyPublication(row, record, at, digest);
  assert.doesNotThrow(() => verify(original));
  assert.throws(() => verify(original, "2026-12-05T22:22:03.710Z"));
  assert.throws(() => verify(original, row.publishedAt, "wrong"));
  for (const change of [
    { name: "baileys" },
    { version: "7.2.1" },
    { license: "Unknown" },
    { deprecated: "retired" },
    { scripts: { ...original.scripts, install: "refused" } },
    { repository: { url: "unreviewed" } },
    { engines: { node: ">=25" } },
    { dist: { ...original.dist, tarball: "https://example.invalid/replaced" } },
  ])
    assert.throws(() => verify({ ...original, ...change }));
});
test("requires a complete production closure with exact integrity, registry, licenses, scripts and age", async () => {
  const lock = await readFile(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8");
  const receipt = JSON.parse(await readFile(new URL("./release.json", import.meta.url), "utf8"));
  const checkGraph = (r, text = lock) => verifyClosure(text, r);
  assert.deepEqual(checkGraph(receipt), { archives: 97, fresh: 29, platform: 25, flagged: 5 });
  for (const key of [
    "libsignal",
    "protococktail",
    "@whiskeysockets/baileys-core",
    "lru-cache",
    candidate.name,
  ]) {
    const row = receipt.packages.find((p) => p.name === key);
    assert.ok(row);
    assert.throws(() => checkGraph(receipt, lock.replace(row.integrity, "sha512-incorrect")));
    for (const change of [
      { approved: false },
      { version: "next" },
      { license: "Unknown" },
      { scripts: { postinstall: "refused" } },
      { publishedAt: "invalid" },
      { publishedAt: receipt.reviewedAt },
      { verdict: "SLOP" },
      { source: "https://example.invalid/other" },
      { archive: "https://example.invalid/other.tgz" },
    ]) {
      const changed = structuredClone(receipt);
      Object.assign(
        changed.packages.find((p) => p.name === key),
        change,
      );
      assert.throws(() => checkGraph(changed));
    }
  }
  assert.throws(() => checkGraph({ ...receipt, packages: receipt.packages.slice(1) }));
  assert.throws(() => checkGraph(receipt, lock.replace(/(libsignal: )7\.0\.0/, "$1other")));
  assert.throws(() =>
    checkGraph(
      receipt,
      lock.replace("ignoredOptionalDependencies:\n", "ignoredOptionalDependencies:\n  - sharp\n"),
    ),
  );
});
test("mismatches, unknown dates, scripts and the seven-day floor are unconditional stops", () => {
  for (const options of [
    { meta: { ...meta, name: "baileys" } },
    { meta: { ...meta, version: "7.2.1" } },
    { meta: { ...meta, scripts: { postinstall: "unapproved" } } },
    { digest: "other" },
    { publishedAt: "invalid" },
    { publishedAt: "2026-12-07T09:00:00Z" },
    { verdict: "SLOP" },
  ]) {
    const r = check(options);
    assert.equal(r.status, "blocked");
    assert.equal(permitsInstall(r, { ...r.review, approved: true }), false);
  }
});
test("binds the one reviewed patch of the release, by its sha256, in the lock and on disk (ADR-0197)", async () => {
  const lock = await readFile(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8");
  const receipt = JSON.parse(await readFile(new URL("./release.json", import.meta.url), "utf8"));
  const { sha256, file } = receipt.patch;
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.equal(file, `patches/${candidate.name.replace("/", "__")}@${candidate.version}.patch`);
  assert.doesNotThrow(() => verifyClosure(lock, receipt));
  const other = "0".repeat(64);
  assert.throws(() => verifyClosure(lock.replaceAll(sha256, other), receipt));
  assert.throws(() => verifyClosure(lock, { ...receipt, patch: { ...receipt.patch, sha256: other } }));
  const { patch: _, ...unpatched } = receipt;
  assert.throws(() => verifyClosure(lock, unpatched));
  const header = `patchedDependencies:\n  '${candidate.name}@${candidate.version}': ${sha256}\n`;
  assert.ok(lock.includes(header));
  assert.throws(() => verifyClosure(lock.replace(header, header + `  long@5.3.2: ${other}\n`), receipt));
  assert.throws(() =>
    verifyClosure(lock.replace(header, "").replaceAll(`(patch_hash=${sha256})`, ""), receipt),
  );
  const patch = await readFile(new URL(`../../${file}`, import.meta.url));
  assert.doesNotThrow(() => verifyPatch(receipt, patch));
  assert.throws(() => verifyPatch(receipt, Buffer.concat([patch, Buffer.from("\n")])));
  assert.throws(() => verifyPatch(unpatched, patch));
});
