// Numeric local receipts only. Screenshots are limited to the safe UI states
// reviewed in section 8, and live outside the checkout in a private directory.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { REPO_ROOT } from "./ocw/env-file.mjs";

const specs = {
  "keys-owner": [1, 1, "keys-request", "keys-history"],
  "keys-import-chat": [2, 2, "keys-import-preview", "keys-warning"],
  "keys-quorum": [1, 1, "quorum-rule", "quorum-progress", "quorum-rejected"],
  "keys-quorum-races": [2, 2],
  "keys-signin": [1, 1, "profiles-list", "signin-waiting", "signin-complete"],
  "keys-signin-mail": [1, 1],
  "keys-workspace": [1, 1, "workspace-tools", "workspace-refused", "external-off"],
  "keys-oauth": [1, 1, "external-consent", "external-revoked"],
  keychain: [4, 4],
  connectors: [7, 7],
  "connectors-journey": [3, 3],
  "approval-cards": [8, 8],
  "approval-policies": [8, 8],
  "approvals-journey": [2, 2],
  // The tracer is desktop-only. Session settling has separate pointer,
  // keyboard and touch routes, each with a live, supported control.
  "approvals-notices": [14, 13],
  "tool-approvals": [5, 5],
  "browser-approvals": [3, 3],
  "browser-journey": [1, 1],
  "browser-sessions": [2, 2],
  "browser-tab": [2, 2],
  "work-zone-browser": [1, 1],
  "work-zone-session-settle": [3, 2],
  "work-zone-shared-devices": [1, 1],
  "internal-search": [5, 5],
  "mcp-servers": [9, 9],
  "bot-memory": [1, 1],
  "memory-proposal-card": [4, 4],
  "memory-proposals": [5, 5],
};
const requireSafe = (condition) => {
  if (!condition) throw Error("Private evidence missing, stale or invalid");
};
const exact = (data, keys) =>
  requireSafe(
    data && typeof data === "object" && isDeepStrictEqual(Object.keys(data).sort(), keys.split(" ").sort()),
  );
const number = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const known = Object.keys(specs).map((n) => `${n}.spec.ts`);
// One definition drives both the isolated services and their mandatory diagnostics.
function fixtures(spec) {
  expected(spec);
  return {
    spec,
    sandbox: ["keys-signin.spec.ts", "keys-signin-mail.spec.ts", "browser-journey.spec.ts"].includes(spec),
    mail: spec === "keys-signin-mail.spec.ts",
    issuer: spec === "keys-oauth.spec.ts",
  };
}
export function keysMatrix() {
  return known.map(fixtures);
}
function expected(spec) {
  requireSafe(known.includes(spec));
  return specs[basename(spec, ".spec.ts")];
}
export function caseCounts(spec) {
  return expected(spec).slice(0, 2);
}
export function approvedImages(spec) {
  return expected(spec)
    .slice(2)
    .flatMap((stem) =>
      ["desktop", "mobile"].flatMap((view) =>
        ["light", "dark"].map((theme) => `${stem}-${view}-${theme}.png`),
      ),
    )
    .sort();
}

/** Keep the new owner, broker, device and issuer scenarios independent.
 * Only ordinary regressions that use the same startup profile can share a setup. */
export function evidenceBatches() {
  const independent = Object.keys(specs)
    .filter((n) => n.startsWith("keys-"))
    .map((n) => [n]);
  return [
    ...independent,
    ["keychain", "connectors", "connectors-journey"],
    ["approval-cards", "approval-policies", "tool-approvals"],
    ["approvals-journey", "approvals-notices"],
    ["browser-approvals", "browser-sessions", "browser-tab"],
    ["browser-journey"],
    ["work-zone-browser", "work-zone-session-settle", "work-zone-shared-devices"],
    ["internal-search", "mcp-servers"],
    ["bot-memory", "memory-proposal-card", "memory-proposals"],
  ].map((group) => group.map((n) => `${n}.spec.ts`));
}

export function validateJourney(item) {
  exact(item, "specs rows images clean released");
  const { specs: selected, rows, images } = item;
  requireSafe(
    Array.isArray(selected) &&
      (selected.length === 1 || evidenceBatches().some((batch) => isDeepStrictEqual(batch, selected))),
  );
  requireSafe(item.released === true && item.clean === true && Array.isArray(rows));
  const names = selected.flatMap(approvedImages).sort();
  requireSafe(Array.isArray(images) && isDeepStrictEqual(images.map((i) => i.name).sort(), names));
  for (const image of images) {
    exact(image, "name sha256");
    requireSafe(digest(image.sha256));
  }
  requireSafe(rows.filter((r) => r.project === "setup").length === 1);
  for (const spec of selected) {
    const [desktop, mobile] = caseCounts(spec);
    for (const [view, total] of [
      ["desktop", desktop],
      ["mobile", mobile],
    ]) {
      requireSafe(rows.filter((r) => r.spec === spec && r.project === view).length === total);
    }
  }
  const seen = new Set();
  for (const [index, row] of rows.entries()) {
    exact(row, "ordinal project spec line step passed assertions permitted refused");
    requireSafe(
      row.ordinal === index + 1 &&
        row.passed === true &&
        number(row.line, 1) &&
        number(row.step) &&
        number(row.assertions, 1),
    );
    requireSafe(
      index === 0
        ? row.project === "setup" && row.spec === "setup.spec.ts"
        : selected.includes(row.spec) && ["desktop", "mobile"].includes(row.project),
    );
    const identity = `${row.spec}/${row.project}/${row.line}`;
    requireSafe(!seen.has(identity));
    seen.add(identity);
    const minimum = index > 0 && row.spec.startsWith("keys-") ? 1 : 0;
    requireSafe(number(row.permitted, minimum) && number(row.refused, minimum));
  }
}
export function requireEvidence(receipt, input, now = Date.now()) {
  exact(receipt, "input started finished issuer negativeReporter journeys");
  const { started, finished, journeys } = receipt;
  requireSafe(
    digest(input) &&
      receipt.input === input &&
      number(started, 1) &&
      number(finished, started) &&
      finished <= now &&
      now - started <= 86400000,
  );
  requireSafe(receipt.issuer === "verified" && receipt.negativeReporter === "verified");
  requireSafe(
    Array.isArray(journeys) &&
      isDeepStrictEqual(
        journeys.map((j) => j.specs),
        evidenceBatches(),
      ) &&
      isDeepStrictEqual(journeys.flatMap((j) => j.specs).sort(), [...known].sort()),
  );
  const counts = {
    journeys: known.length,
    images: 0,
    setup: 0,
    cases: 0,
    permitted: 0,
    refused: 0,
    assertions: 0,
  };
  for (const item of journeys) {
    validateJourney(item);
    counts.images += item.images.length;
    for (const row of item.rows) {
      if (row.project === "setup") {
        counts.setup++;
        continue;
      }
      counts.cases++;
      for (const key of ["permitted", "refused", "assertions"]) counts[key] += row[key];
    }
  }
  return counts;
}

const privateDir = (dir) => {
  const stat = lstatSync(dir);
  requireSafe(
    stat.isDirectory() && !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid()),
  );
};
const file = (name, limit = 8 * 1024 * 1024) => {
  const st = lstatSync(name);
  requireSafe(st.isFile() && st.nlink === 1 && st.size <= limit);
  return readFileSync(name);
};
const png = (path) => {
  const data = file(path);
  requireSafe(data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
  let pos = 8,
    end = false;
  while (pos < data.length) {
    const size = data.readUInt32BE(pos);
    const type = data.toString("ascii", pos + 4, pos + 8);
    requireSafe(!end && ["IHDR", "IDAT", "IEND", "sRGB", "gAMA", "pHYs"].includes(type));
    if (pos === 8)
      requireSafe(
        type === "IHDR" && size === 13 && data.readUInt32BE(pos + 8) > 1 && data.readUInt32BE(pos + 12) > 1,
      );
    end = type === "IEND";
    pos += 12 + size;
  }
  requireSafe(end && pos === data.length);
  return hash(data);
};

export function checkDiagnostics(sample) {
  requireSafe(
    !/(?:ocw-test-private-|fake-kc-token|(?:person|group)(?:@|%40)signin\.ocw\.test)/iu.test(sample) &&
      !/(?:fabricated-private-control|Bearer [A-Za-z0-9._~-]{24,}|[?&](?:code|id_token|access_token|code_verifier|client_secret|refresh_token|password|state)=[^\s&"']{8,}|(?:private_action|external-mcp)\/callback\?|__Host-ocw-fixture=|otpauth:\/\/)/iu.test(
        sample,
      ),
  );
}
export function captureJourney(specs, rows, dir, destination) {
  privateDir(dir);
  const output = join(dir, "output"),
    evidence = join(dir, "evidence");
  privateDir(evidence);
  const required = new Set(["api", "web", "fake", "tei"]);
  for (const spec of specs) {
    const profile = fixtures(spec);
    if (profile.sandbox) required.add("sandboxd");
    if (profile.mail) required.add("greenmail");
  }
  for (const p of ["api", "web", "sandboxd", "fake", "tei", "greenmail"]) {
    const name = join(dir, `${p}.log`);
    if (existsSync(name)) checkDiagnostics(file(name, 128 * 1024 * 1024).toString("utf8"));
    else requireSafe(!required.has(p));
  }
  for (const entry of readdirSync(output, { recursive: true })) {
    const path = join(output, entry);
    if (lstatSync(path).isDirectory()) continue;
    requireSafe(entry === ".last-run.json");
    checkDiagnostics(file(path).toString("utf8"));
  }
  const entries = readdirSync(evidence).sort();
  requireSafe(isDeepStrictEqual(entries, specs.flatMap(approvedImages).sort()));
  const images = entries.map((name) => ({ name, sha256: png(join(evidence, name)) }));
  const item = { specs, rows, images, clean: true, released: true };
  validateJourney(item);
  if (destination) {
    privateDir(destination);
    for (const { name } of images)
      copyFileSync(join(evidence, name), join(destination, name), constants.COPYFILE_EXCL);
  }
  return item;
}

/** The reviewed pixels also depend on styles, icons and fonts. Never read recorded test output. */
export function evidenceInput(name) {
  if (!name || /(?:\.test\.[^.]+$|\/(?:test-results|playwright-report|__snapshots__)\/)/u.test(name))
    return false;
  return (
    /\.(?:[cm]?[jt]sx?|json|ya?ml|cfg|sql|sh|css)$|Dockerfile|Caddyfile/u.test(name) ||
    /^apps\/web\/(?:app|public)\/.+\.(?:svg|png|jpe?g|webp|ico|woff2?)$/u.test(name)
  );
}
function source() {
  const names = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "apps",
      "packages",
      "e2e",
      "scripts",
      "infra",
      "compose.yaml",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  )
    .split("\0")
    .filter(evidenceInput)
    .sort();
  const state = createHash("sha256");
  for (const name of names) {
    const path = join(REPO_ROOT, name);
    if (!existsSync(path) || !lstatSync(path).isFile()) continue;
    state
      .update(name)
      .update("\0")
      .update(hash(readFileSync(path)));
  }
  return state.digest("hex");
}
const prefix = `ocw-proof-${hash(REPO_ROOT).slice(0, 16)}-`;
function latest() {
  const root = tmpdir();
  const candidates = readdirSync(root)
    .filter((n) => n.startsWith(prefix) && /^[a-zA-Z0-9]{6}$/.test(n.slice(prefix.length)))
    .map((n) => join(root, n));
  requireSafe(candidates.length > 0);
  const dir = candidates.sort((a, b) => lstatSync(b).birthtimeMs - lstatSync(a).birthtimeMs)[0];
  privateDir(dir);
  return dir;
}
export function startMatrix() {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  privateDir(dir);
  const data = { started: Date.now(), input: source(), journeys: [] };
  return {
    dir,
    add(item) {
      validateJourney(item);
      data.journeys.push(item);
    },
    finish() {
      const receipt = { ...data, issuer: "verified", negativeReporter: "verified", finished: Date.now() };
      const totals = requireEvidence(receipt, source());
      const bytes = JSON.stringify(receipt);
      writeFileSync(join(dir, "proof.json"), bytes, { mode: 0o600, flag: "wx" });
      return { totals, review: hash(bytes) };
    },
  };
}
function verify(received) {
  const dir = latest(),
    path = join(dir, "proof.json");
  const bytes = file(path);
  const data = JSON.parse(bytes.toString("utf8"));
  const counts = requireEvidence(data, source());
  const list = ["proof.json"];
  for (const item of data.journeys)
    for (const image of item.images) {
      const path = join(dir, image.name);
      requireSafe(lstatSync(path).mtimeMs >= data.started && png(path) === image.sha256);
      list.push(image.name);
    }
  const reviewed = join(dir, "reviewed");
  if (received) {
    requireSafe(digest(received) && received === hash(bytes));
    writeFileSync(reviewed, received, { mode: 0o600, flag: "wx" });
  }
  list.push("reviewed");
  requireSafe(
    isDeepStrictEqual(readdirSync(dir).sort(), list.sort()) &&
      file(reviewed).toString("utf8") === hash(bytes),
  );
  return counts;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [arg, received] = process.argv.slice(2);
    requireSafe(
      (arg === "--verify" && process.argv.length === 3) ||
        (arg === "--reviewed" && !!received && process.argv.length === 4),
    );
    console.log("Private evidence verified", JSON.stringify(verify(received)));
  } catch {
    console.error("Private evidence missing, stale, invalid or awaiting visual review");
    process.exitCode = 1;
  }
}
