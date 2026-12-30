// Read-only review. No extraction, import, lifecycle script or package manager.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkGraph } from "../../scripts/guard/licenses.mjs";
export const candidate = Object.freeze({
  name: "@whiskeysockets/baileys",
  version: "7.1.0",
  source: "git+https://github.com/WhiskeySockets/Baileys.git",
  archive: "https://registry.npmjs.org/@whiskeysockets/baileys/-/baileys-7.1.0.tgz",
  integrity:
    "sha512-TB2WAtI/OlrwF0DQVLWVgWgOR+yGHRWu9LJvRmj75AZViUteDXS0UaaNMZu01VjMq6UFO75oAOtaeu8YpBD6gw==",
});
function lifecycle(meta) {
  return Object.fromEntries(
    Object.entries(meta.scripts ?? {}).filter(([name]) =>
      ["preinstall", "install", "postinstall", "prepare"].includes(name),
    ),
  );
}
export function inspectCandidate({ meta, publishedAt, digest, now = Date.now(), verdict, reasons = [] }) {
  const ageMinutes = Math.floor((now - Date.parse(publishedAt)) / 60000);
  const scripts = lifecycle(meta);
  const matches =
    meta.name === candidate.name &&
    meta.version === candidate.version &&
    meta.repository?.url === candidate.source &&
    meta.dist?.tarball === candidate.archive &&
    digest === candidate.integrity &&
    meta.dist?.integrity === digest &&
    meta.engines?.node === ">=20.0.0" &&
    isDeepStrictEqual(scripts, { preinstall: "node ./engine-requirements.js" }) &&
    !meta.deprecated &&
    ageMinutes >= 10080 &&
    ["SUS", "OK", "ASSUMED"].includes(verdict);
  const status = !matches ? "blocked" : verdict === "OK" && ageMinutes >= 43200 ? "eligible" : "pending";
  return {
    status,
    ageMinutes,
    publishedAt,
    review: { ...candidate, digest, verdict, reasons, scripts, engines: meta.engines },
    dependencies: meta.dependencies,
    peers: meta.peerDependencies,
  };
}
export function permitsInstall(receipt, approval) {
  return (
    receipt.status === "eligible" ||
    (receipt.status === "pending" && isDeepStrictEqual(approval, { ...receipt.review, approved: true }))
  );
}
// Every new release is independently checked against the published registry
// archive. Changing this receipt, including a script or approval, requires a
// fresh review. It covers the reachable subgraph, so another workspace can
// change its lockfile without silently changing this production image.
const recordsSha256 = "61a6a41585981a883d7b55944d94f58196fc8e0dda1965feb6a814cd85743e69";
const sha = (object) => createHash("sha256").update(JSON.stringify(object)).digest("hex");
const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
function requireReview(ok) {
  if (!ok) throw new Error("Messaging dependency review required");
}
// ADR-0197: the release runs with exactly one reviewed patch. The receipt names its file and sha256; the lock must
// record that hash and no other patch, and the file must hash to it. Changing the patch requires a fresh review.
const patchFile = "patches/" + candidate.name.replace("/", "__") + "@" + candidate.version + ".patch";
function reviewedPatch(receipt) {
  const sha256 = receipt.patch?.sha256;
  requireReview(
    receipt.patch?.file === patchFile && typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256),
  );
  return sha256;
}
export function verifyPatch(receipt, bytes) {
  requireReview(createHash("sha256").update(bytes).digest("hex") === reviewedPatch(receipt));
}
// Read only pnpm 12's pinned lock format with no package manager or YAML
// dependency. The digest covers every complete entry including peer variants
// and optional dependencies. Any layout change on this path fails closed.
function entries(section) {
  const records = new Map();
  let row;
  for (const line of section.split("\n")) {
    if (!line) continue;
    const header = /^ {2}(\S.*?):(?: \{\})?$/.exec(line);
    if (header) {
      const id = header[1].replace(/^'|'$/g, "");
      requireReview(!records.has(id));
      row = [];
      records.set(id, row);
    } else {
      requireReview(row && line.startsWith("    "));
      row.push(line);
    }
  }
  return records;
}
export function verifyClosure(lock, receipt) {
  const { reviewedAt, closureSha256, packages, existing } = receipt;
  const records = [...packages, ...existing];
  const pins = new Map(records.map((row) => [row.name + "@" + row.version, row]));
  const policy = JSON.parse(read("../../scripts/guard/license-policy.json"));
  requireReview(pins.size === records.length && !checkGraph(records, policy).length);
  let flagged = 0;
  for (const row of packages) {
    const age = (Date.parse(reviewedAt) - Date.parse(row.publishedAt)) / 60000;
    const archive =
      "https://registry.npmjs.org/" +
      row.name +
      "/-/" +
      row.name.split("/").at(-1) +
      "-" +
      row.version +
      ".tgz";
    requireReview(age >= 10080 && row.archive === archive && row.source);
    if (row.verdict === "OK") requireReview(age >= 43200);
    else {
      requireReview(row.verdict === "SUS" && isDeepStrictEqual(row.reasons, ["too-new"]));
      requireReview(row.approved === true && Number.isFinite(Date.parse(row.approvedAt)));
      flagged++;
    }
  }
  requireReview(sha(receipt) === recordsSha256);
  const doc = lock.replaceAll("\r\n", "\n").split("\n---\n").at(-1);
  const [importers, rest] = doc.split("\npackages:\n");
  const patch = reviewedPatch(receipt);
  const patched = /\npatchedDependencies:\n((?: {2}[^\n]*\n)*)/.exec(importers)?.[1];
  requireReview(patched === `  '${candidate.name}@${candidate.version}': ${patch}\n`);
  const worker = importers.split("\n  apps/messaging-whatsapp:\n")[1]?.split("\n\n")[0];
  const ref = /^ {6}'@whiskeysockets\/baileys':\n {8}specifier: 7\.1\.0\n {8}version: (\S+)/m.exec(
    worker,
  )?.[1];
  requireReview(ref?.startsWith(`${candidate.version}(patch_hash=${patch})(`) && rest);
  // pnpm serializes this workspace's single optional canvas exclusion
  // between packages and snapshots, outside the archive table.
  const sections = rest.split("\nsnapshots:\n");
  requireReview(sections.length === 2);
  const archives = entries(
    sections[0].replace(/\nignoredOptionalDependencies:\n {2}- '@napi-rs\/canvas'\n*$/, ""),
  );
  const graph = entries(sections[1]);
  const pending = [candidate.name + "@" + ref],
    visited = new Set(),
    used = new Set();
  const closure = [];
  let platform = 0;
  while (pending.length) {
    const id = pending.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const base = id.split("(")[0];
    const info = archives.get(base),
      children = graph.get(id),
      record = pins.get(base);
    requireReview(info && children && record);
    const integrity = /^ {4}resolution: \{integrity: (sha512-[a-zA-Z0-9+/]{86}==)\}$/m.exec(
      info.join("\n"),
    )?.[1];
    requireReview(integrity && (!record.integrity || record.integrity === integrity));
    if (!used.has(base) && info.some((line) => /^ {4}(cpu|os): /.test(line))) platform++;
    used.add(base);
    closure.push([id, info, children]);
    for (const child of children) {
      const match = /^ {6}'?([^' :]+)'?: '?([^' ]+)'?$/.exec(child);
      if (match) pending.push(match[1] + "@" + match[2]);
    }
  }
  closure.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  requireReview(used.size === pins.size && sha(closure) === closureSha256);
  return { archives: used.size, fresh: packages.length, platform, flagged };
}
export function verifyPinnedRelease() {
  const receipt = JSON.parse(read("./release.json"));
  verifyPatch(receipt, readFileSync(new URL("../../" + patchFile, import.meta.url)));
  return verifyClosure(read("../../pnpm-lock.yaml"), receipt);
}
export function verifyPublication(row, meta, publishedAt, digest) {
  requireReview(meta && !meta.deprecated && meta.name === row.name && meta.version === row.version);
  requireReview(meta.license === row.license && (meta.repository?.url ?? meta.repository) === row.source);
  requireReview(
    isDeepStrictEqual(lifecycle(meta), row.scripts) &&
      isDeepStrictEqual(meta.engines ?? undefined, row.engines ?? undefined),
  );
  requireReview(meta.dist?.tarball === row.archive && publishedAt === row.publishedAt);
  requireReview(digest === row.integrity && meta.dist?.integrity === digest);
}
async function publication(row) {
  const get = async (url) => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!response.ok || !response.body) throw new Error("Release review unavailable");
    return response;
  };
  const registry = await get("https://registry.npmjs.org/" + encodeURIComponent(row.name));
  const data = await registry.json();
  const meta = data.versions[row.version],
    publishedAt = data.time[row.version];
  requireReview(
    new URL(row.archive).origin === "https://registry.npmjs.org" && meta?.dist?.tarball === row.archive,
  );
  const archive = await get(row.archive);
  const hash = createHash("sha512");
  let bytes = 0;
  for await (const chunk of archive.body) {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) throw new Error("Archive too large");
    hash.update(chunk);
  }
  const digest = "sha512-" + hash.digest("base64");
  return { meta, publishedAt, digest };
}
async function verifyArchives() {
  verifyPinnedRelease();
  const { packages } = JSON.parse(read("./release.json"));
  for (const row of packages) {
    const { meta, publishedAt, digest } = await publication(row);
    verifyPublication(row, meta, publishedAt, digest);
  }
  console.log("Reviewed registry archives verified", packages.length);
}
async function refresh() {
  const { meta, publishedAt, digest } = await publication(candidate);
  const receipt = inspectCandidate({
    meta,
    digest,
    publishedAt,
    verdict: "ASSUMED",
    reasons: ["Separate GSD exact-release decision required"],
  });
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.status === "blocked") process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "--check-lock") console.log(JSON.stringify(verifyPinnedRelease()));
  else if (process.argv[2] === "--check-archives") await verifyArchives();
  else if (process.argv.length === 2) await refresh();
  else throw new Error("Unsupported review mode");
}
