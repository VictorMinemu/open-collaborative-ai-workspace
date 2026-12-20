#!/usr/bin/env node
// Compose gate (`pnpm gate:compose`; Phase 7: SELF-07, SELF-05, SELF-04, SELF-03, FOUND-05, FOUND-06, D-09, D-11,
// D-18): builds the api, web, openclaw and fake-model images under a per-run tag, boots the whole stack in project
// ocw-gate-<id> on loopback ports of one block (default 34xx) behind Caddy (https://localhost:<NN43>), runs every
// compose-level check of the phase on that one stack and tears everything down. The env file comes from the operator
// commands: `ocw setup --ports NN --project … --image-tag …` and `ocw enable proxy --site-address localhost --no-up`.
// The demo's `:local` images, its project and ports 3000/4000 are fingerprinted before and after; any difference
// fails the run.
//
//   pnpm gate:compose [--steps a,b] [--with-observability] [--with-vault] [--with-sandbox] [--block NN] [--run-id ID]
//                     [--keep]
//   pnpm gate:compose --attach <envFile> [--steps …]   checks against a stack left by --keep (no build/up/teardown)
//   pnpm gate:compose --down <envFile>                 tears down a stack left by --keep
//
// Stages, always in this order (default: compose … backup; the flags add the profile stages at the end):
//   compose         migrate exited 0, api /health, runtime-dist (07.12-06: /api/v1/runtime/version, bundle.sha256,
//                   the bundle hashing to the manifest, install.sh), web /login, cell healthy, admin setup/sign-in
//                   (loopback)
//   playwright      e2e/playwright.compose.config.ts from the host through Caddy: setup, Scenario B at 1440 and 390,
//                   the attachments API flow; fails if any test is skipped, failed or flaky, or if none ran
//   sandbox         --with-sandbox (the stack runs the `sandbox` profile): scripts/gate/sandbox-check.mjs (sandboxd
//                   healthy, no published port, only `sandbox-control`; the API's isolation view; kill and resume
//                   through the API, proven at the broker; no sandbox object left)
//   proxy           scripts/gate/proxy-check.mjs (WebSocket, presigned URLs, forwarded headers, cookies)
//   schema-refusal  scripts/gate/schema-refusal.mjs (unknown applied migration keeps the api down, then recovers)
//   backup          scripts/gate/backup-roundtrip.mjs (backup → restore, fresh volumes, --consistent, --force-recreate)
//   observability   --with-observability: scripts/gate/observability-smoke.mjs (`ocw enable observability` on this
//                   stack; traces, metrics, logs, Grafana, leak canaries)
//   vault           --with-vault: scripts/gate/vault-check.mjs (`ocw enable vault`; api boots on openbao:// refs)
//   vault-backup    --with-vault: backup-roundtrip.mjs runVault (OpenBao data + secrets/ restored on a new machine)
//
// stdout: one JSON summary { ok, runId, project, imageTag, urls, totalMs, stages: [{ name, ok, ms }],
// playwright: { expected, skipped, unexpected, flaky, durationMs, projects }, steps: [{ name, ok, ms, details }] }.
// Progress, build and Playwright output go to stderr. Exit 0 = every stage ok. Env: OCW_GATE_MIN_FREE_GB (default
// 6), OCW_GATE_KEEP_BUILD_CACHE=1, OCW_E2E_SCREENSHOT_DIR (review screenshots of the Playwright stage).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  checkArtifactArgs,
  claimArtifactRun,
  composeFiles,
  readProofFile,
  webFiles,
} from "../../e2e/support/artifact-proof.ts";
import { withArtifactObserver } from "../../e2e/support/artifact-receipts.ts";
import { readArtifactJourneys } from "./artifact-acceptance.mjs";
import { composeArtifactObserver } from "./artifact-observations.mjs";
import { artifactRevision, verifyArtifactTls, withArtifactProof } from "./artifact-tls.mjs";
import * as backupStep from "./backup-roundtrip.mjs";
import {
  ADMIN,
  artifactOutcome,
  assertPlaywrightStats,
  demoSnapshot,
  diffDemo,
  ensureAdmin,
  newRunId,
  playwrightSummary,
  preflightArtifactBrowser,
  REPO_ROOT,
  teardownGateStack,
  withGateStack,
} from "./lib.mjs";
import * as observabilityStep from "./observability-smoke.mjs";
import * as proxyStep from "./proxy-check.mjs";
import * as sandboxStep from "./sandbox-check.mjs";
import * as schemaRefusalStep from "./schema-refusal.mjs";
import * as vaultStep from "./vault-check.mjs";

export const STAGES = [
  "compose",
  "playwright",
  "sandbox",
  "proxy",
  "schema-refusal",
  "backup",
  "observability",
  "vault",
  "vault-backup",
];
export const DEFAULT_STAGES = ["compose", "playwright", "proxy", "schema-refusal", "backup"];
const PLAYWRIGHT_CONFIG = "e2e/playwright.compose.config.ts";
const PLAYWRIGHT_CLI = path.join(REPO_ROOT, "node_modules", "@playwright", "test", "cli.js");

/**
 * The stages to run, in canonical order, from --steps and the profile flags. `sandbox` runs after Playwright, whose
 * setup project must find the instance fresh (the sandbox check signs the admin in, redeeming the setup token when
 * Playwright is not part of the run).
 */
export function selectStages({
  steps,
  withObservability = false,
  withVault = false,
  withSandbox = false,
} = {}) {
  const wanted = new Set(
    steps
      ? steps
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_STAGES,
  );
  if (withObservability) wanted.add("observability");
  if (withVault) {
    wanted.add("vault");
    wanted.add("vault-backup");
  }
  if (withSandbox) wanted.add("sandbox");
  const unknown = [...wanted].filter((s) => !STAGES.includes(s));
  if (unknown.length)
    throw new Error(`unknown stage(s): ${unknown.join(", ")} (known: ${STAGES.join(", ")})`);
  if (wanted.has("sandbox") && !withSandbox)
    throw new Error("the sandbox stage needs the sandbox profile: add --with-sandbox");
  return STAGES.filter((s) => wanted.has(s));
}

/** What the gate stack runs beyond the default: the `sandbox` profile and the API's broker URL (07.8-24). */
export function stackOptions({ withSandbox = false } = {}) {
  return withSandbox
    ? { profiles: ["sandbox"], extra: { OCW_SANDBOX_URL: "http://sandboxd:8090" } }
    : { profiles: [], extra: {} };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, { timeoutMs, intervalMs = 2000 }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last.ok) return last;
    } catch (err) {
      last = { ok: false, error: String(err.message ?? err) };
    }
    if (Date.now() >= deadline) return last;
    await sleep(intervalMs);
  }
}

/** `docker compose ps -a --format json <service>` → the service's container record (or undefined). */
function serviceState(ctx, service) {
  const res = ctx.compose(["ps", "-a", "--format", "json", service], { check: true });
  const rows = res.stdout
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      const v = JSON.parse(l);
      return Array.isArray(v) ? v : [v];
    });
  return rows.find((r) => r.Service === service);
}

async function httpOk(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  await res.arrayBuffer();
  return { ok: res.status === 200, status: res.status };
}

/**
 * Phase 07.12-06 (D-01, PD-05): the API image serves the Local Runtime it was built with. The manifest has a 64-hex
 * sha256, the checksum line starts with it, the bundle's bytes hash to it and install.sh is a POSIX script. Details
 * carry only the version and a sha prefix.
 */
export async function checkRuntimeDist(apiUrl, { fetchImpl = fetch, sourceCommit = "" } = {}) {
  const get = (route) =>
    fetchImpl(`${apiUrl}/api/v1/runtime/${route}`, { signal: AbortSignal.timeout(30_000) });
  const res = await get("version");
  if (res.status !== 200) {
    await res.arrayBuffer();
    return { ok: false, route: "version", status: res.status };
  }
  const manifest = await res.json();
  const sha256 = typeof manifest?.sha256 === "string" ? manifest.sha256 : "";
  const commit = typeof manifest?.source?.commit === "string" ? manifest.source.commit : null;
  const details = {
    version: manifest?.version ?? null,
    sha: sha256.slice(0, 12),
    commit: commit?.slice(0, 12) ?? null,
  };
  if (!/^[0-9a-f]{64}$/.test(sha256))
    return { ok: false, ...details, reason: "manifest sha256 is not 64 hex" };
  // A gate built from a clean commit must serve a bundle that names that commit as its source (AGPL, ADR-0033).
  if (sourceCommit && commit !== sourceCommit)
    return { ok: false, ...details, reason: "manifest source.commit is not the commit the gate built" };
  const line = await get("bundle.sha256");
  const lineText = await line.text();
  if (line.status !== 200 || !lineText.startsWith(sha256))
    return { ok: false, ...details, route: "bundle.sha256", status: line.status };
  const bundle = await get("bundle");
  const bytes = Buffer.from(await bundle.arrayBuffer());
  if (bundle.status !== 200 || createHash("sha256").update(bytes).digest("hex") !== sha256)
    return {
      ok: false,
      ...details,
      route: "bundle",
      status: bundle.status,
      reason: "bundle does not hash to sha256",
    };
  const script = await get("install.sh");
  const scriptText = await script.text();
  if (script.status !== 200 || !scriptText.startsWith("#!/bin/sh"))
    return { ok: false, ...details, route: "install.sh", status: script.status };
  return { ok: true, ...details };
}

/**
 * The stack checks (gate step convention): pushes one step per check to ctx.steps. `admin: false` skips the admin
 * check, which would redeem the setup token: when Playwright follows, its `setup` project does the first-run setup in
 * the browser (and must not find it done).
 */
export async function run(ctx, { admin = true } = {}) {
  const checks = [];
  const check = async (name, fn) => {
    const t0 = Date.now();
    let res;
    try {
      res = await fn();
    } catch (err) {
      res = { ok: false, error: String(err.message ?? err) };
    }
    const { ok, ...details } = res;
    const step = { name, ok: ok === true, ms: Date.now() - t0, details };
    checks.push(step);
    ctx.steps.push(step);
  };

  await check("migrate-exit-0", async () => {
    const s = serviceState(ctx, "migrate");
    return { ok: s?.State === "exited" && s?.ExitCode === 0, state: s?.State, exitCode: s?.ExitCode };
  });
  await check("api-health", () => poll(() => httpOk(`${ctx.urls.api}/health`), { timeoutMs: 120_000 }));
  await check("runtime-dist", () =>
    checkRuntimeDist(ctx.urls.api, { sourceCommit: ctx.env.OCW_SOURCE_COMMIT ?? "" }),
  );
  await check("web-login", () => poll(() => httpOk(`${ctx.urls.web}/login`), { timeoutMs: 120_000 }));
  // The cell image is ~5 GB and its gateway takes a while on first boot (Pitfall 11).
  await check("cell-healthy", () =>
    poll(
      async () => {
        const s = serviceState(ctx, "openclaw");
        return { ok: s?.Health === "healthy", state: s?.State, health: s?.Health };
      },
      { timeoutMs: 10 * 60_000, intervalMs: 5000 },
    ),
  );
  if (admin)
    await check("admin", async () => {
      // First call redeems the setup token (or signs in on a used stack); the second must sign in.
      const first = await ensureAdmin(ctx);
      const second = await ensureAdmin(ctx);
      return {
        ok: second.created === false && first.me?.user?.email === second.me?.user?.email,
        created: first.created,
      };
    });
  return { name: "compose", ok: checks.every((c) => c.ok), details: { checks: checks.map((c) => c.name) } };
}

/** Only the closed, one-attempt report from this runner may reach playwrightSummary. */
export function artifactSummary(json, identity) {
  function verify(ok) {
    if (!ok) throw new Error("Incomplete artifact report");
  }
  function exact(object, keys) {
    verify(
      object && Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key)),
    );
  }
  function one(items) {
    verify(Array.isArray(items) && items.length === 1);
    return items[0];
  }
  exact(json, ["profile", "run", "revision", "build", "first", "setup", "cleanup", "stats", "suites"]);
  verify(
    ["compose", "desktop"].includes(json.profile) &&
      json.setup === 1 &&
      json.cleanup === 1 &&
      json.first === null,
  );
  for (const name of ["profile", "run", "revision", "build"])
    verify(typeof json[name] === "string" && json[name] === identity[name]);
  verify(
    /^[a-f0-9]{32}$/u.test(json.run) && [json.revision, json.build].every((v) => /^[a-f0-9]{64}$/u.test(v)),
  );
  exact(json.stats, ["expected", "unexpected", "skipped", "flaky", "duration"]);
  verify(Object.values(json.stats).every((n) => Number.isSafeInteger(n) && n >= 0));
  verify(
    json.stats.duration > 0 &&
      json.stats.skipped === 0 &&
      json.stats.flaky === 0 &&
      json.stats.unexpected === 0,
  );
  const suite = one(json.suites);
  exact(suite, ["specs"]);
  const spec = one(suite.specs);
  exact(spec, ["tests"]);
  const required = new Set(
    json.profile === "desktop" ? ["electron/electron"] : ["setup/setup", "desktop/attachments"],
  );
  if (json.profile === "compose") {
    for (const project of ["desktop", "mobile"])
      for (const name of Object.values(composeFiles)) required.add(`${project}/${name}`);
  }
  verify(
    Array.isArray(spec.tests) && spec.tests.length === required.size && json.stats.expected === required.size,
  );
  for (const row of spec.tests) {
    exact(row, [
      "projectName",
      "caseId",
      "ms",
      "steps",
      "attempt",
      "status",
      ...(row?.caseId === "B" ? ["markers"] : []),
    ]);
    verify(
      typeof row.projectName === "string" &&
        typeof row.caseId === "string" &&
        required.delete(`${row.projectName}/${row.caseId}`),
    );
    verify(
      row.status === "expected" &&
        row.attempt === 1 &&
        Number.isSafeInteger(row.steps) &&
        row.steps > 0 &&
        Number.isSafeInteger(row.ms) &&
        row.ms >= 0 &&
        (row.caseId !== "setup" || row.ms > 0),
    );
    if (row.caseId === "B") verify(JSON.stringify(row.markers) === '["B5","return"]');
  }
  verify(required.size === 0);
  const result = playwrightSummary(json);
  assertPlaywrightStats(result.stats);
  return result;
}

const caseFiles = [
  "e2e/tests/setup.spec.ts",
  "e2e/tests/attachments-api.spec.ts",
  "apps/desktop/e2e/artifact-workspace.e2e.ts",
  "apps/desktop/e2e/workspace-session.e2e.ts",
  ...Object.keys(webFiles).map((stem) => `e2e/tests/${stem}.spec.ts`),
];
export function artifactSpecFiles() {
  const compose = readdirSync("e2e/compose")
    .filter((name) => name.endsWith(".spec.ts"))
    .map((name) => `e2e/compose/${name}`);
  return [...caseFiles, ...compose].filter((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile());
}

export function verifyArtifactSpecs(paths) {
  // Keep this contract independent of the profile selectors. Both this check
  // and the real Playwright result must agree with the reviewed file inventory.
  const expected = [
    "e2e/tests/setup.spec.ts",
    "e2e/tests/attachments-api.spec.ts",
    "apps/desktop/e2e/artifact-workspace.e2e.ts",
    "apps/desktop/e2e/workspace-session.e2e.ts",
    ...[
      "work-zone-artifacts",
      "chat-work-zone",
      "work-zone-policy",
      "work-zone-visibility",
      "work-zone",
      "agent-cards",
      "ai-chat-multiplayer-day",
    ].map((stem) => `e2e/tests/${stem}.spec.ts`),
    ...["scenario-a", "scenario-b", "agent-consult", "automations"].map(
      (stem) => `e2e/compose/${stem}.spec.ts`,
    ),
  ];
  if (
    !isDeepStrictEqual([...paths].sort(), expected.sort()) ||
    !isDeepStrictEqual(composeFiles, {
      "scenario-a": "A",
      "scenario-b": "B",
      "agent-consult": "consult",
      automations: "automations",
    })
  )
    throw Error("Incomplete artifact inventory");
  return { ordinary: 8, compose: 10, electron: 1 };
}

// Preserve the two independent browser projects without retaining any
// identities in the receipt. Only the launcher sees the scoped observations.
export function artifactObservations(read) {
  const sessions = new Map(),
    chats = new Map();
  let invalid = false;
  return {
    async observe(input) {
      const result = await read(input);
      if (input.kind === "counts") {
        if (result.unsafe !== 0) invalid = true;
        if (
          result.published === 1 &&
          result.created === 1 &&
          result.shared === 1 &&
          result.audit === 1 &&
          input.ownerId !== input.recipientId
        ) {
          if (sessions.has(input.sessionId) && !isDeepStrictEqual(sessions.get(input.sessionId), input))
            invalid = true;
          sessions.set(input.sessionId, input);
        }
      } else if (input.kind === "chat") {
        const previous = chats.get(input.conversationId);
        if (previous) {
          if (!isDeepStrictEqual(previous.input, input) || !isDeepStrictEqual(previous.result, result))
            invalid = true;
          previous.count++;
        } else if (
          input.ownerId !== input.viewerId &&
          result.generations === 3 &&
          result.queued === 0 &&
          result.usage >= 3
        ) {
          chats.set(input.conversationId, { input, result, count: 1 });
        }
      } else invalid = true;
      return result;
    },
    finish() {
      if (
        invalid ||
        sessions.size !== 2 ||
        new Set([...sessions.values()].map((v) => v.artifactId)).size !== 2 ||
        chats.size !== 2 ||
        [...chats.values()].some((row) => row.count < 2)
      )
        throw Error("Incomplete artifact observations");
      return { publications: sessions.size, conversations: chats.size };
    },
  };
}

export function combineArtifactReports({ manifest, compose, desktop, pin, desktopPin }) {
  const hashes = ["revision", "api", "web", "garage", "ca", "electron", "renderer", "daemon", "adapter"];
  if (
    !manifest ||
    Object.keys(manifest).length !== hashes.length + 2 ||
    !hashes.every((key) => typeof manifest[key] === "string" && /^[a-f0-9]{64}$/u.test(manifest[key])) ||
    !/^https:\/\/localhost:\d{4,5}$/u.test(manifest.origin) ||
    !/^ocw-gate-[a-z0-9][a-z0-9-]*$/u.test(manifest.project) ||
    !/^[A-Za-z0-9+/]{43}=$/u.test(pin) ||
    pin !== desktopPin ||
    compose.run === desktop.run
  )
    throw Error("Mismatched artifact profiles");
  const build = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  const bound = { revision: manifest.revision, build };
  const web = artifactSummary(compose, { ...bound, profile: "compose", run: compose.run });
  const installed = artifactSummary(desktop, { ...bound, profile: "desktop", run: desktop.run });
  return {
    ...web.stats,
    expected: web.stats.expected + installed.stats.expected,
    durationMs: web.stats.durationMs + installed.stats.durationMs,
    projects: { ...web.projects, ...installed.projects },
  };
}

/** Only what Playwright needs from this shell; inherited OCW_* never reach it (the gate sets its own). */
function playwrightEnv() {
  const env = {};
  for (const k of [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "LANG",
    "PLAYWRIGHT_BROWSERS_PATH",
    "DISPLAY",
    "XDG_RUNTIME_DIR",
  ]) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

/** Protected checks always own the fresh stack and the original setup and teardown. */
export function artifactGate(values, env) {
  if (!checkArtifactArgs("compose", env, [])) return false;
  const stages = selectStages({ steps: values.steps });
  if (
    !env.PRIVATE_RUN_DIR ||
    !path.isAbsolute(env.PRIVATE_RUN_DIR) ||
    values.keep ||
    values.attach ||
    values.down ||
    values["with-vault"] ||
    values["with-sandbox"] ||
    values["with-observability"] ||
    (values.steps !== undefined &&
      ![DEFAULT_STAGES.join(","), "compose,playwright,proxy"].includes(values.steps)) ||
    !stages.includes("compose") ||
    !stages.includes("playwright") ||
    stages.some((name) => !DEFAULT_STAGES.includes(name)) ||
    [
      "OCW_E2E_ADMIN_EMAIL",
      "OCW_E2E_ADMIN_PASSWORD",
      "OCW_E2E_ADMIN_NAME",
      "OCW_E2E_ORG",
      "OCW_S3_PUBLIC_URL",
      "OCW_S3_ENDPOINT",
      "NODE_EXTRA_CA_CERTS",
      "OCW_ART_PROFILE",
      "OCW_ART_BUILD",
      "OCW_ART_REVISION",
      "OCW_ART_PIN",
      "OCW_E2E_API_URL",
      "OCW_E2E_BASE_URL",
      "OCW_MODEL_PROVIDER",
      "OCW_ART_SIGNED",
      "OCW_ART_RUN",
      "OCW_SETUP_TOKEN",
      "OCW_GATE_LOCK_INHERIT",
    ].some((key) => env[key] !== undefined)
  )
    throw Error("Expected a fresh isolated artifact gate");
  return true;
}

// The desktop worker uses a normal development build, never the release or
// proof entry. Stage the same supervised runtime layout as packaged-workspace.
function buildArtifactDesktop(base) {
  const app = path.join(base, "desktop");
  const daemon = path.join(base, "local-runtime");
  const desktop = path.join(REPO_ROOT, "apps/desktop");
  const runtime = path.join(REPO_ROOT, "apps/local-runtime");
  const options = {
    cwd: desktop,
    stdio: "ignore",
    timeout: 10 * 60_000,
    env: { PATH: process.env.PATH, HOME: base, TMPDIR: base, LANG: "en_US.UTF-8" },
  };
  mkdirSync(app, { mode: 0o700 });
  cpSync(path.join(desktop, "package.json"), path.join(app, "package.json"));
  execFileSync(
    process.execPath,
    [path.join(desktop, "scripts/build.mjs"), "--out", path.join(app, "dist")],
    options,
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const { buildBundle } = await import(process.argv[1]); await buildBundle({ out: process.argv[2], desktop: true });",
      pathToFileURL(path.join(runtime, "scripts/build-bundle.mjs")).href,
      daemon,
    ],
    { ...options, cwd: runtime },
  );
  symlinkSync(realpathSync(path.join(runtime, "node_modules")), path.join(daemon, "node_modules"), "dir");
  mkdirSync(path.join(daemon, "bin"), { mode: 0o700 });
  writeFileSync(path.join(daemon, "package.json"), '{"type":"module"}\n', { flag: "wx", mode: 0o600 });
  writeFileSync(
    path.join(daemon, "bin", "ocw-runtime"),
    '#!/usr/bin/env node\nawait import("../ocw-runtime.mjs");\n',
    { flag: "wx", mode: 0o700 },
  );
}

function stackImage(ctx, service, containers) {
  const id = ctx.compose(["ps", "--status", "running", "-q", service], { check: true }).stdout.trim();
  if (!/^[a-f0-9]{64}$/u.test(id)) throw Error("Expected one running service");
  const [project, name, image] = ctx
    .docker(
      [
        "inspect",
        "--format",
        '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.Image}}',
        id,
      ],
      { check: true },
    )
    .stdout.trim()
    .split(" ");
  const ref = service === "garage" ? "dxflrs/garage:v2.4.1" : `ocw-${service}:${ctx.imageTag}`;
  if (
    project !== ctx.project ||
    name !== service ||
    !/^sha256:[a-f0-9]{64}$/u.test(image) ||
    ctx.preparedImages?.get(ref) !== image ||
    (containers.has(service) && containers.get(service) !== id)
  )
    throw Error("Unexpected service identity");
  containers.set(service, id);
  return image.slice(7);
}

async function runArtifactPlaywright(ctx, summary, step) {
  const origin = ctx.urls.public;
  if (
    origin !== `https://localhost:${ctx.ports.proxyHttps}` ||
    ctx.env.OCW_S3_PUBLIC_URL !== origin ||
    ctx.env.OCW_MODEL_PROVIDER !== "mock" ||
    ctx.env.OCW_S3_BUCKET !== "ocw-attachments"
  )
    return step(false, { error: "invalid artifact origin" });
  verifyArtifactSpecs(artifactSpecFiles());
  // The gate owns Caddy's fresh data volume. Never install its root on the machine.
  const ca = ctx
    .compose(["exec", "-T", "caddy", "cat", "/data/caddy/pki/authorities/local/root.crt"], { check: true })
    .stdout.trim();
  if (!ca.startsWith("-----BEGIN CERTIFICATE-----") || summary.revision !== artifactRevision())
    return step(false, { error: "artifact build or trust missing" });
  const pin = await verifyArtifactTls(origin, ca);
  const env = {
    ...playwrightEnv(),
    PRIVATE_RUN_DIR: process.env.PRIVATE_RUN_DIR,
    OCW_ART_PROOF: "1",
    OCW_E2E_BASE_URL: origin,
    OCW_E2E_API_URL: origin,
    OCW_SETUP_TOKEN: ctx.env.OCW_SETUP_TOKEN,
    OCW_E2E_ADMIN_EMAIL: ADMIN.email,
    OCW_E2E_ADMIN_PASSWORD: ADMIN.password,
    OCW_S3_PUBLIC_URL: origin,
    OCW_S3_ENDPOINT: "http://garage:3900",
  };
  try {
    const { claimDirectory, electronBinary, measureBuild, sealBuild } = await import(
      "../../e2e/support/artifact-desktop.ts"
    );
    const root = env.PRIVATE_RUN_DIR;
    const base = path.join(root, "bundle");
    const dispose = claimDirectory(base);
    try {
      buildArtifactDesktop(base);
      const containers = new Map();
      const measure = () =>
        measureBuild(root, electronBinary(), {
          revision: artifactRevision(),
          origin,
          project: ctx.project,
          ca,
          api: stackImage(ctx, "api", containers),
          web: stackImage(ctx, "web", containers),
          garage: stackImage(ctx, "garage", containers),
        });
      const manifest = measure();
      if (manifest.revision !== summary.revision) throw Error("Source changed during build");
      const build = sealBuild(manifest);
      writeFileSync(path.join(root, "proof", "bundle.json"), JSON.stringify(manifest), {
        flag: "wx",
        mode: 0o600,
      });
      const run = async (profile, selection) =>
        withArtifactProof(profile, env, build, ca, async (child, identity) => {
          if (
            identity.revision !== manifest.revision ||
            identity.pin !== pin ||
            sealBuild(measure()) !== build
          )
            throw Error("Artifact build changed");
          const scoped = { ...child, OCW_MODEL_PROVIDER: ctx.env.OCW_MODEL_PROVIDER };
          checkArtifactArgs(profile, scoped, selection);
          const play = async () => {
            const worker = spawn(process.execPath, [PLAYWRIGHT_CLI, "test", ...selection], {
              cwd: REPO_ROOT,
              env: scoped,
              stdio: "ignore",
              timeout: 60 * 60_000,
            });
            const [code, signal] = await once(worker, "close");
            if (code !== 0 || signal !== null) throw Error("Artifact runner failed");
          };
          let observations, journeys;
          if (profile === "compose") {
            const { Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))(
              "pg",
            );
            const observer = artifactObservations(composeArtifactObserver(ctx, Client));
            await withArtifactObserver(scoped, observer.observe, play);
            observations = observer.finish();
            journeys = readArtifactJourneys(scoped);
          } else await play();
          if (
            sealBuild(measure()) !== build ||
            existsSync(path.join(root, "desktop-lease")) ||
            existsSync(path.join(root, "proof", "obs"))
          )
            throw Error("Artifact fixture changed");
          const report = JSON.parse(readProofFile(path.join(identity.root, `${profile}-report.json`)));
          artifactSummary(report, identity);
          return { report, pin: identity.pin, observations, journeys };
        });
      // The Compose setup is the sole redeemer of the first-run token.
      const web = await run("compose", ["-c", PLAYWRIGHT_CONFIG]);
      const desktop = await run("desktop", [
        "-c",
        "apps/desktop/e2e/playwright.config.ts",
        "apps/desktop/e2e/artifact-workspace.e2e.ts",
        "--workers=1",
        "--retries=0",
        "--trace=off",
      ]);
      summary.playwright = combineArtifactReports({
        manifest,
        compose: web.report,
        desktop: desktop.report,
        pin: web.pin,
        desktopPin: desktop.pin,
      });
      summary.observations = web.observations;
      summary.journeys = web.journeys;
    } finally {
      dispose();
    }
    return step(true, summary.playwright);
  } catch {
    return step(false, { error: "artifact proof failed" });
  }
}

/**
 * Playwright from this checkout against the stack's public HTTPS origin. The setup token goes into the child's
 * environment only (never argv, never printed), so e2e/tests/env.ts never falls back to the repository's .env.
 * Must run on a fresh stack: the setup project redeems the setup token (it skips once setup is done, and the gate
 * accepts no skipped test). Returns the step result; `summary.playwright` gets the counts.
 */
export async function runPlaywright(ctx, summary) {
  const t0 = Date.now();
  const step = (ok, details) => {
    const s = { name: "playwright", ok, ms: Date.now() - t0, details };
    ctx.steps.push(s);
    return { name: "playwright", ok, details };
  };
  const token = ctx.env.OCW_SETUP_TOKEN ?? "";
  if (!token || token.startsWith("openbao://")) {
    return step(false, {
      error: "the gate env has no plain OCW_SETUP_TOKEN (run Playwright before the vault)",
    });
  }
  if (process.env.OCW_ART_PROOF === "1") return runArtifactPlaywright(ctx, summary, step);
  const origin = ctx.urls.public;
  if (!origin.startsWith("https://")) return step(false, { error: `not behind the proxy: ${origin}` });
  const install = spawnSync(process.execPath, [PLAYWRIGHT_CLI, "install", "chromium"], {
    cwd: REPO_ROOT,
    env: playwrightEnv(),
    stdio: ["ignore", 2, 2],
    timeout: 20 * 60_000,
  });
  if (install.status !== 0)
    return step(false, { error: `playwright install chromium exited ${install.status}` });
  const reportFile = path.join(ctx.dir, "playwright-report.json");
  const screenshots = process.env.OCW_E2E_SCREENSHOT_DIR
    ? path.resolve(process.env.OCW_E2E_SCREENSHOT_DIR)
    : "";
  if (screenshots) mkdirSync(screenshots, { recursive: true });
  const env = {
    ...playwrightEnv(),
    OCW_E2E_BASE_URL: origin,
    OCW_E2E_API_URL: origin,
    OCW_SETUP_TOKEN: token,
    OCW_S3_PUBLIC_URL: ctx.env.OCW_S3_PUBLIC_URL ?? "",
    OCW_E2E_JSON_REPORT: reportFile,
    OCW_E2E_OUTPUT_DIR: path.join(ctx.dir, "playwright-results"),
    ...(screenshots ? { OCW_E2E_SCREENSHOT_DIR: screenshots } : {}),
  };
  const res = spawnSync(process.execPath, [PLAYWRIGHT_CLI, "test", "-c", PLAYWRIGHT_CONFIG], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", 2, 2],
    timeout: 60 * 60_000,
  });
  if (!existsSync(reportFile)) return step(false, { exit: res.status, error: "no JSON report" });
  const result = playwrightSummary(JSON.parse(readFileSync(reportFile, "utf8")));
  summary.playwright = { ...result.stats, projects: result.projects };
  let statsError = null;
  try {
    assertPlaywrightStats(result.stats);
  } catch (err) {
    statsError = err.message;
  }
  return step(res.status === 0 && statsError === null, {
    exit: res.status,
    ...result.stats,
    projects: result.projects,
    ...(statsError ? { error: statsError } : {}),
    ...(screenshots ? { screenshots } : {}),
  });
}

/** Runs the selected stages on one stack; a stage failure is recorded and the next stages still run. */
async function runStages(ctx, stages, summary, log) {
  const results = [];
  for (const name of stages) {
    const t0 = Date.now();
    log(`stage ${name}`);
    let res;
    try {
      if (name === "compose") res = await run(ctx, { admin: !stages.includes("playwright") });
      else if (name === "playwright") res = await runPlaywright(ctx, summary);
      else if (name === "sandbox") res = await sandboxStep.run(ctx);
      else if (name === "proxy") res = await proxyStep.run(ctx);
      else if (name === "schema-refusal") res = await schemaRefusalStep.run(ctx);
      else if (name === "backup") res = await backupStep.run(ctx);
      else if (name === "observability") res = await observabilityStep.run(ctx);
      else if (name === "vault") res = await vaultStep.run(ctx, { setSmtp: true });
      else if (name === "vault-backup") res = await backupStep.runVault(ctx);
    } catch (err) {
      res = { name, ok: false, details: { error: String(err.message ?? err).slice(0, 2000) } };
      ctx.steps.push({ name, ok: false, ms: Date.now() - t0, details: res.details });
    }
    results.push({ name, ok: res?.ok === true, ms: Date.now() - t0 });
    log(`stage ${name}: ${res?.ok === true ? "ok" : "FAILED"} (${Math.round((Date.now() - t0) / 1000)} s)`);
    // Without a healthy stack nothing after it means anything.
    if (name === "compose" && res?.ok !== true) break;
  }
  return results;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "run-id": { type: "string" },
      keep: { type: "boolean", default: false },
      attach: { type: "string" },
      down: { type: "string" },
      steps: { type: "string" },
      block: { type: "string", default: "34" },
      "with-observability": { type: "boolean", default: false },
      "with-vault": { type: "boolean", default: false },
      "with-sandbox": { type: "boolean", default: false },
    },
  });
  const artifact = artifactGate(values, process.env);
  if (artifact) {
    if (!process.env.OCW_ART_LOCK_OWNER) {
      // Use the exact Bash lock shared by all local browser profiles. The shell
      // silences diagnostics from setup, build, teardown and every child process.
      const child = spawnSync(
        "bash",
        ["scripts/e2e-isolated.sh", "--artifact-compose", ...process.argv.slice(2)],
        {
          cwd: REPO_ROOT,
          stdio: ["ignore", "inherit", "ignore"],
          env: {
            ...playwrightEnv(),
            OCW_ART_PROOF: "1",
            PRIVATE_RUN_DIR: process.env.PRIVATE_RUN_DIR,
            OCW_GATE_KEEP_BUILD_CACHE: process.env.OCW_GATE_KEEP_BUILD_CACHE,
            OCW_GATE_MIN_FREE_GB: process.env.OCW_GATE_MIN_FREE_GB,
          },
        },
      );
      process.exitCode = child.status === 0 ? 0 : 1;
      return;
    }
    if (process.env.OCW_ART_LOCK_OWNER !== String(process.ppid))
      throw Error("Expected the isolated artifact lock");
    claimArtifactRun(process.env.PRIVATE_RUN_DIR);
    verifyArtifactSpecs(artifactSpecFiles());
    preflightArtifactBrowser(process.env.PRIVATE_RUN_DIR);
  }
  const log = (m) => process.stderr.write(`[gate] ${m}\n`);
  if (values.down) {
    const steps = [];
    await teardownGateStack(values.down, { steps });
    process.stdout.write(`${JSON.stringify({ ok: steps.every((s) => s.ok), steps }, null, 2)}\n`);
    process.exitCode = steps.every((s) => s.ok) ? 0 : 1;
    return;
  }
  const stages = selectStages({
    steps: values.steps,
    withObservability: values["with-observability"],
    withVault: values["with-vault"],
    withSandbox: values["with-sandbox"],
  });
  const runId = values["run-id"] ?? newRunId();
  const steps = [];
  const summary = artifact ? { revision: artifactRevision() } : {};
  const started = Date.now();
  const before = await demoSnapshot();
  let error;
  let target = {};
  let stageResults = [];
  try {
    await withGateStack(
      {
        runId,
        keep: values.keep,
        attachEnvFile: values.attach,
        artifactSource: summary.revision,
        block: Number(values.block),
        steps,
        ...stackOptions({ withSandbox: values["with-sandbox"] }),
      },
      async (ctx) => {
        target = { project: ctx.project, imageTag: ctx.imageTag, urls: ctx.urls };
        log(`stages: ${stages.join(", ")}`);
        stageResults = await runStages(ctx, stages, summary, log);
      },
    );
  } catch (err) {
    error = String(err.message ?? err).slice(0, 2000);
  }
  const after = await demoSnapshot();
  const diff = diffDemo(before, after);
  steps.push({
    name: "demo-untouched",
    ok: diff.length === 0,
    details: diff.length
      ? { diff }
      : { localImages: after.images.length, demoContainers: after.containers.length },
  });
  const proof = artifact
    ? artifactOutcome({
        steps,
        stages: stageResults,
        expected: stages,
        completed:
          !!summary.playwright &&
          summary.journeys?.length === 4 &&
          summary.observations?.publications === 2 &&
          summary.observations?.conversations === 2 &&
          artifactRevision() === summary.revision,
        failed: !!error,
      })
    : undefined;
  const ok =
    (!artifact || proof.ok) &&
    !error &&
    stageResults.length === stages.length &&
    stageResults.every((s) => s.ok) &&
    steps.every((s) => s.ok);
  const out = {
    ok,
    runId,
    ...target,
    totalMs: Date.now() - started,
    stages: stageResults,
    ...(summary.playwright ? { playwright: summary.playwright } : {}),
    steps,
    ...(error ? { error } : {}),
  };
  if (artifact) {
    const safe = {
      ok,
      totalMs: out.totalMs,
      stages: stageResults,
      playwright: summary.playwright,
      checks: steps.length,
      passed: steps.filter((s) => s.ok === true).length,
      journeys: summary.journeys,
      observations: summary.observations,
      cleanup: proof.cleanup,
      complete: proof.complete,
      bundledDesktop: Number(!!summary.playwright),
      mockModel: Number(!!summary.playwright),
      recordingAdapter: Number(!!summary.playwright),
      signedInstalled: 0,
      physicalControllers: 0,
      liveProviders: 0,
    };
    writeFileSync(path.join(process.env.PRIVATE_RUN_DIR, "compose-cleanup.json"), JSON.stringify(safe), {
      flag: "wx",
      mode: 0o600,
    });
    process.stdout.write(`${JSON.stringify(safe)}\n`);
  } else process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.env.OCW_ART_PROOF === undefined) await main();
  else
    try {
      await main();
    } catch {
      process.stderr.write("Isolated artifact gate failed\n");
      process.exitCode = 1;
    }
}
