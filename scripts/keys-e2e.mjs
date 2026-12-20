// Private, local journeys only. The shell owns the machine lock. An exclusive claim under
// that lock precedes *every* service start, reset and cleanup in this mode.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { captureJourney, evidenceBatches, keysMatrix, startMatrix } from "./keys-evidence.mjs";
import { parseArgs, parseEnvText, REPO_ROOT } from "./ocw/env-file.mjs";

const fail = (reason) => {
  throw new Error(reason);
};
const projectPrefix = "ocw-keys-";
export function keysPlan(block, run) {
  if (!Number.isInteger(block) || block < 10 || block > 654 || !/^[a-z0-9-]{1,18}$/.test(run))
    fail("invalid private slot");
  const base = block * 100,
    project = projectPrefix + block,
    ns = `${project}-${run}`;
  return {
    project,
    storageProject: `${project}-storage`,
    ns,
    mail: `${ns}-mail`,
    tag: ns,
    images: ["sbx", "brw", "egress"].map((name) => `ocw-sandbox-${name}:${ns}`),
    postgres: base + 2,
    redis: base + 3,
    web: base + 89,
    api: base + 90,
    fake: base + 91,
    storage: base + 92,
    sandbox: base + 93,
    imap: base + 94,
    smtp: base + 95,
    tei: base + 96,
    issuer: base + 97,
    tls: base + 98,
  };
}
function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20000,
  }).trim();
}
export function privateResourceBusy(kind, name) {
  if (kind === "network" || kind === "volume")
    return docker(kind, "ls", "-q", "--filter", `name=^${name}$`) !== "";
  if (kind === "image") return docker("image", "ls", "-q", name) !== "";
  if (kind === "container") return docker("ps", "-aq", "--filter", `name=^/${name}$`) !== "";
  const filter = `label=${kind === "namespace" ? "ocw.namespace" : "com.docker.compose.project"}=${name}`;
  return [
    ["ps", "-aq"],
    ["network", "ls", "-q"],
    ["volume", "ls", "-q"],
  ].some((cmd) => docker(...cmd, "--filter", filter) !== "");
}
export function verifyKeysPlan(plan, env, busy = privateResourceBusy) {
  if (
    env.COMPOSE_PROJECT_NAME !== plan.project ||
    Number(env.OCW_POSTGRES_PORT) !== plan.postgres ||
    Number(env.OCW_REDIS_PORT) !== plan.redis
  )
    fail("changed private project");
  for (const name of [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "MIGRATOR_DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "REDIS_URL",
  ]) {
    const uri = new URL(env[name]),
      redis = name === "REDIS_URL";
    if (
      !["localhost", "127.0.0.1"].includes(uri.hostname) ||
      Number(uri.port) !== (redis ? plan.redis : plan.postgres) ||
      uri.protocol !== (redis ? "redis:" : "postgres:") ||
      uri.pathname !== (redis ? "" : "/ocw") ||
      uri.search ||
      uri.hash
    )
      fail("incompatible private database");
  }
  for (const [kind, values] of Object.entries({
    project: [plan.project, plan.storageProject],
    namespace: [plan.ns],
    // Compose can encounter an existing name without a project label. Refuse
    // those names before starting or tearing down any part of the private run.
    network: [`${plan.ns}-sites`, `${plan.project}_default`, `${plan.storageProject}_default`],
    volume: [
      `${plan.project}_pgdata`,
      `${plan.storageProject}_garage-meta`,
      `${plan.storageProject}_garage-data`,
    ],
    container: [
      plan.mail,
      `${plan.ns}-fake-site`,
      `${plan.project}-postgres-1`,
      `${plan.project}-redis-1`,
      `${plan.storageProject}-garage-1`,
    ],
    image: plan.images,
  })) {
    if (values.some((name) => busy(kind, name))) fail("private slot occupied");
  }
}
export async function checkPorts(ports) {
  const held = [];
  try {
    for (const port of ports) {
      const server = createServer();
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
      });
      held.push(server);
    }
  } finally {
    await Promise.all(held.map((s) => new Promise((resolve) => s.close(resolve))));
  }
}
export async function withOwnedRun(claim, run, release) {
  if (!(await claim())) fail("private slot not owned");
  try {
    return await run();
  } finally {
    await release();
  }
}
export function requireOutcomes(outcomes, specs) {
  if (!Array.isArray(outcomes) || !outcomes.length || outcomes.some((row) => row.passed !== true))
    fail("private scenario failed or skipped");
  if (!outcomes.some((row) => row.project === "setup" && row.spec === "setup.spec.ts"))
    fail("private setup missing");
  for (const spec of specs)
    for (const project of ["desktop", "mobile"])
      if (!outcomes.some((row) => row.project === project && row.spec === spec))
        fail("required viewport missing");
}
const privateEnv = (plan) => ({
  COMPOSE_PROJECT_NAME: plan.project,
  OCW_E2E_STORAGE_PROJECT: plan.storageProject,
  OCW_E2E_SANDBOX_NS: plan.ns,
  OCW_KEYS_MAIL_NAME: plan.mail,
  OCW_KEYS_IMAGE_TAG: plan.tag,
  ...Object.fromEntries(
    ["web", "api", "fake", "storage", "sandbox", "imap", "smtp", "tei"].map((n) => [
      `OCW_E2E_${n.toUpperCase()}_PORT`,
      String(plan[n]),
    ]),
  ),
});
// Compile once per exact checkout and public target. Never share databases,
// signing material, cookies, providers or runtime output between invocations.
function* webSources() {
  for (const file of [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "apps/web/package.json",
    "apps/web/next.config.ts",
    "apps/web/tsconfig.json",
    "apps/web/postcss.config.mjs",
    "apps/web/proxy.ts",
    "packages/contracts/package.json",
    "packages/realtime-client/package.json",
  ])
    yield [file, readFileSync(file)];
  for (const root of [
    "apps/web/app",
    "apps/web/components",
    "apps/web/hooks",
    "apps/web/lib",
    "apps/web/types",
    "apps/web/public",
    "apps/web/scripts",
    "packages/contracts/src",
    "packages/realtime-client/src",
  ]) {
    const paths = readdirSync(root, { recursive: true, withFileTypes: true });
    for (const entry of paths
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name))
      .sort()) {
      yield [entry, readFileSync(entry)];
    }
  }
}
export function keysWebInputs(env, sources = webSources()) {
  const state = createHash("sha256").update(
    JSON.stringify([
      process.version,
      env.OCW_KEYS_BLOCK,
      env.OCW_KEYS_ISSUER,
      env.OCW_PUBLIC_API_URL,
      env.OCW_PUBLIC_WEB_URL,
    ]),
  );
  for (const [path, bytes] of sources) {
    state.update(JSON.stringify([path, Buffer.byteLength(bytes)])).update(bytes);
  }
  return state.digest("hex");
}
async function claimKeysSlot() {
  const {
    OCW_KEYS_RUN_DIR: dir,
    OCW_E2E_ENV_FILE: file,
    OCW_KEYS_BLOCK: block,
    OCW_KEYS_RUN_ID: id,
  } = process.env;
  if (
    !dir ||
    !id ||
    file !== join(dir, ".env") ||
    dirname(dir) !== tmpdir() ||
    !basename(dir).startsWith("ocw-keys-") ||
    statSync(dir).mode & 0o077 ||
    statSync(file).mode & 0o077
  )
    fail("private setup changed");
  const plan = keysPlan(Number(block), id);
  const source = Object.fromEntries(parseEnvText(readFileSync(file, "utf8")));
  for (const [name, value] of Object.entries(privateEnv(plan)))
    if (process.env[name] !== value) fail("private controls changed");
  verifyKeysPlan(plan, source);
  await checkPorts(Object.values(plan).filter((v) => typeof v === "number"));
  // A project must not depend on a shared Docker daemon having unused default /16s.
  // These ephemeral /28s do not adopt any existing network. Docker refuses overlaps.
  for (const [suffix, offset] of [
    ["data", 0],
    ["storage", 16],
  ]) {
    const slot = Number(block);
    const subnet = `10.${250 - Math.floor(slot / 256)}.${slot % 256}.${offset}/28`;
    writeFileSync(
      join(dir, `${suffix}-net.yaml`),
      JSON.stringify({ networks: { default: { ipam: { config: [{ subnet }] } } } }),
      { mode: 0o600, flag: "wx" },
    );
  }
  writeFileSync(join(dir, "claimed"), id, { mode: 0o600, flag: "wx" });
}
function safeEnvironment() {
  const env = {};
  for (const name of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "DOCKER_CONTEXT",
    "PNPM_HOME",
    "PLAYWRIGHT_BROWSERS_PATH",
    "XDG_RUNTIME_DIR",
    "USER",
    "SHELL",
    "TERM",
  ])
    if (process.env[name]) env[name] = process.env[name];
  env.NEXT_TELEMETRY_DISABLED = "1";
  env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
  env.OCW_KEYS_PRIVATE = "1";
  return env;
}
function isolated(args, env) {
  return new Promise((resolve, reject) => {
    const proc = spawn("bash", ["scripts/e2e-isolated.sh", ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: "ignore",
    });
    const stop = () => proc.kill("SIGTERM");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    proc.once("error", reject);
    proc.once("exit", (code) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve(code);
    });
  });
}

export { keysMatrix };
export function privateSelection(file) {
  const row = keysMatrix().find((s) => file === `e2e/tests/${s.spec}`);
  if (!row) fail("choose a private spec");
  return row;
}
export function privateBatch(first) {
  const selected = evidenceBatches().find((group) => group[0] === first);
  if (!selected) fail("private batch not recognized");
  const rows = selected.map((name) => privateSelection(`e2e/tests/${name}`));
  if (rows.length > 1 && rows.some((r) => r.sandbox || r.mail || r.issuer || r.spec.startsWith("keys-")))
    fail("private fixture combination refused");
  return rows;
}
// The probe and each complete batch relinquish the machine lock before
// returning. Let other checkouts acquire it before joining the queue again.
export async function handOffMachineSlot(wait = delay) {
  await wait(5000);
}
// A shell compound statement can report its closing line on macOS. Only
// these fixed stages may leave the private run when startup stops early.
export function sandboxStage(value) {
  const stage = typeof value === "string" ? value.trim() : "";
  return [
    "docker-version",
    "local-site",
    "broker-networks",
    "shell-build",
    "browser-build",
    "egress-build",
    "broker-start",
    "site-start",
  ].includes(stage)
    ? stage
    : "sandbox";
}
export async function runKeysE2e(argv, matrix) {
  const { opts, positionals } = parseArgs(argv, {
    boolean: ["matrix", "smoke", "mail", "sandbox", "issuer-probe", "issuer"],
    string: ["spec", "ports", "batch"],
  });
  if (positionals.length) fail("choose a private spec");
  if (opts.matrix) {
    if (Object.keys(opts).some((key) => key !== "matrix" && key !== "ports"))
      fail("private matrix controls invalid");
    const receipt = startMatrix();
    // Inject a deliberate private failure. Only the fixed, redacted result
    // is expected, and its real containment assertion must pass.
    const negative = execFileSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern=^a forced failure after protected input",
        "scripts/keys-e2e.test.mjs",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 100000,
        env: safeEnvironment(),
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (!/^ok 1 - a forced failure after protected input/m.test(negative) || !/^# pass 1$/m.test(negative))
      fail("private reporter control missing");
    await runKeysE2e(["--issuer-probe", ...(opts.ports ? ["--ports", opts.ports] : [])]);
    for (const group of evidenceBatches()) {
      await handOffMachineSlot();
      const [row] = privateBatch(group[0]);
      console.log("Private journeys", ...group);
      await runKeysE2e(
        [
          "--batch",
          row.spec,
          ...["sandbox", "mail", "issuer"].filter((n) => row[n]).map((n) => `--${n}`),
          ...(opts.ports ? ["--ports", opts.ports] : []),
        ],
        receipt,
      );
    }
    const { totals, review } = receipt.finish();
    console.log("Private controls passed", JSON.stringify(totals));
    console.log("Visual review required", receipt.dir, review);
    return;
  }
  const probe = !!opts["issuer-probe"];
  if (probe && (opts.spec || opts.batch || opts.smoke || opts.mail || opts.sandbox || opts.issuer))
    fail("invalid issuer controls");
  if (opts.batch !== undefined && (opts.spec !== undefined || opts.smoke))
    fail("private batch controls invalid");
  const members = probe
    ? []
    : opts.batch !== undefined
      ? privateBatch(opts.batch)
      : [privateSelection(opts.spec)];
  const selectedFiles = members.map((row) => `e2e/tests/${row.spec}`);
  const selectedNames = members.map((row) => row.spec);
  if (!probe) {
    const [selected] = members;
    if (
      selectedFiles.some((name) => !existsSync(join(REPO_ROOT, name))) ||
      ["sandbox", "mail", "issuer"].some((name) => selected[name] !== !!opts[name]) ||
      (opts.smoke && selected.spec !== "keychain.spec.ts")
    )
      fail("private prerequisites do not match the requested scenario");
  }
  const id = randomBytes(6).toString("hex"),
    block = Number(opts.ports ?? 65),
    plan = keysPlan(block, id);
  const dir = mkdtempSync(join(tmpdir(), "ocw-keys-"));
  const file = join(dir, ".env");
  const evidence = join(dir, "evidence"),
    results = join(dir, "outcomes.json");
  const env = {
    ...safeEnvironment(),
    ...privateEnv(plan),
    OCW_KEYS_RUN_ID: id,
    OCW_KEYS_RUN_DIR: dir,
    OCW_KEYS_BLOCK: String(block),
    OCW_E2E_ENV_FILE: file,
    OCW_KEYS_SANDBOX: opts.sandbox ? "1" : "0",
    OCW_KEYS_ISSUER: probe ? "probe" : opts.issuer ? "verify" : "off",
    OCW_KEYS_SIGNIN: ["e2e/tests/keys-signin.spec.ts", "e2e/tests/keys-signin-mail.spec.ts"].includes(
      selectedFiles[0],
    )
      ? "1"
      : "0",
    OCW_KEYS_RESULTS: results,
    OCW_KEYS_EVIDENCE: evidence,
    OCW_E2E_MAIL: opts.mail ? "1" : "0",
  };
  mkdirSync(evidence, { mode: 0o700 });
  try {
    execFileSync(
      process.execPath,
      [
        "scripts/ocw/setup.mjs",
        "--dir",
        dir,
        "--ports",
        String(block),
        "--project",
        plan.project,
        "--image-tag",
        plan.tag,
      ],
      { env, cwd: REPO_ROOT, stdio: "ignore" },
    );
    const args = opts.sandbox ? ["--sandbox"] : [];
    if (!probe) args.push(...selectedFiles);
    if (opts.smoke) args.push("--grep", "first-run setup|member: personal keys");
    const code = await isolated(args, env);
    const claimed = existsSync(join(dir, "claimed")) && readFileSync(join(dir, "claimed"), "utf8") === id;
    if (!claimed) fail("private preflight refused");
    if (!existsSync(join(dir, "released"))) fail("incomplete private teardown");
    if (probe || opts.issuer) {
      const phase = join(dir, "issuer-stage");
      const label = existsSync(phase) ? readFileSync(phase, "utf8") : "setup";
      if (!/^[a-z-]{1,30}$/.test(label)) fail("private stage invalid");
      console.log("Keycloak 26.8.2 local proof", label);
      if (probe) {
        if (code !== 0 || label !== "complete") fail("private issuer check failed");
        return;
      }
    }
    if (!existsSync(results)) {
      const failed = join(dir, "failed-line");
      const safeFiles = ["migrate", "garage", "web-build", "bundle", "fake", "tei", "api", "web"];
      let stage = safeFiles.filter((name) => existsSync(join(dir, `${name}.log`))).at(-1) ?? "preflight";
      const brokerStep = join(dir, "sandbox-stage");
      if (opts.sandbox && existsSync(brokerStep) && !existsSync(join(dir, "bundle.log"))) {
        stage = sandboxStage(readFileSync(brokerStep, "utf8"));
      }
      const line = existsSync(failed) ? Number(readFileSync(failed, "utf8")) : 0;
      console.error("Private startup stopped", stage, line);
      fail("private setup failed");
    }
    const rows = JSON.parse(readFileSync(results, "utf8"));
    for (const row of rows)
      if (!row.passed)
        console.error("private case failed", Number(row.ordinal), Number(row.line), Number(row.step));
    requireOutcomes(rows, selectedNames);
    if (code !== 0) fail("private run failed");
    if (!opts.smoke) {
      const sample = captureJourney(selectedNames, rows, dir, matrix?.dir);
      matrix?.add(sample);
    }
    console.log("Setup, journeys and teardown passed", rows.length);
    if (readdirSync(evidence).length) console.log("Safe evidence", evidence);
  } finally {
    for (const entry of readdirSync(dir))
      if (entry !== "evidence") rmSync(join(dir, entry), { force: true, recursive: true });
    if (!readdirSync(evidence).length) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv[2] === "--claim") await claimKeysSlot();
    else if (process.argv[2] === "--broker-networks") {
      const { reservePrivateNetworks } = await import("../e2e/support/keys-networks.ts");
      reservePrivateNetworks();
    } else if (process.argv[2] === "--web-inputs") {
      const { OCW_KEYS_RUN_DIR: dir, OCW_KEYS_RUN_ID: id } = process.env;
      if (!dir || !id || readFileSync(join(dir, "claimed"), "utf8") !== id) fail("private lease missing");
      console.log(keysWebInputs(process.env));
    } else if (process.argv[2] === "--released") {
      const dir = process.env.OCW_KEYS_RUN_DIR,
        id = process.env.OCW_KEYS_RUN_ID;
      if (!dir || !id || readFileSync(join(dir, "claimed"), "utf8") !== id) fail("private lease missing");
      const plan = keysPlan(Number(process.env.OCW_KEYS_BLOCK), id);
      verifyKeysPlan(plan, Object.fromEntries(parseEnvText(readFileSync(join(dir, ".env"), "utf8"))));
      writeFileSync(join(dir, "released"), id, { mode: 0o600, flag: "wx" });
    } else await runKeysE2e(process.argv.slice(2));
  } catch (e) {
    const message =
      e instanceof Error &&
      /^(private |incomplete private |required viewport missing|choose a private spec)/.test(e.message)
        ? e.message
        : "isolated verification failed";
    console.error(message);
    process.exitCode = 1;
  }
}
