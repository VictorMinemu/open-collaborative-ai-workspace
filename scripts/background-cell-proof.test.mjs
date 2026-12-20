import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  cellArgs,
  destination,
  pluginArchive,
  prepareProof,
  validateRunning,
} from "./background-proof-host.mjs";
import {
  createTurnReceipts,
  gatewayStates,
  privateDispatch,
  traceSubject,
} from "./background-proof-state.mjs";

test("a tool-free review receipt belongs only to the exact event's separate session", () => {
  const org = randomUUID(),
    agent = randomUUID(),
    event = randomUUID();
  const line = (lane, tools = "none") =>
    `turn ${event} → session agent:ocw-${agent}:ocw:private:${org}:review:${lane} (tools: ${tools})`;
  assert.equal(privateDispatch(line(event)).subject, traceSubject(event, agent, org, event));
  assert.equal(privateDispatch(line(randomUUID())), undefined);
  assert.equal(privateDispatch(line(event, "ocw_subagent_result")), undefined);
});

test("only a successful API response for the exact turn resolves a wait, regardless of arrival order", async () => {
  const done = createTurnReceipts();
  const id = randomUUID(),
    second = randomUUID();
  const request = (event) =>
    Buffer.from(`POST /agent-channel/v1/turns/${event}/done HTTP/1.1\r\nprivate\r\n`);
  const good = Buffer.from("HTTP/1.1 200 OK\r\n");
  const failed = Buffer.from("HTTP/1.1 403 Forbidden\r\n");
  const upstream = {};
  done.request(upstream, request(id));
  done.response({}, good);
  done.response(upstream, failed);
  done.response(upstream, good);
  assert.equal(done.has(id), false);
  const receipt = done.wait(id);
  done.request(upstream, request(second));
  done.response(upstream, good);
  await done.wait(second);
  assert.equal(done.has(id), false);
  done.request(upstream, request(id));
  done.closed(upstream);
  done.response(upstream, good);
  assert.equal(done.has(id), false);
  done.request(upstream, request(id));
  done.response(upstream, good);
  await receipt;
  assert.equal(done.has(id), true);
});

test("the installed dispatch receipt contains only event and session digests, restricted to private lanes", () => {
  const user = randomUUID(),
    agent = randomUUID(),
    org = randomUUID(),
    event = randomUUID(),
    lane = randomUUID();
  const session = (id) => `agent:ocw-${agent}:ocw:private:${org}:helper:${id}`;
  const trace = (key) =>
    privateDispatch(`[ocw] turn ${event} → session ${key} (tools: ocw_subagent_result) PRIVATE_KEY`);
  const receipt = trace(session(lane));
  assert.equal(receipt.subject, traceSubject(event, agent, org, lane));
  assert.match(receipt.holder, /^[a-f0-9]{64}$/);
  assert.notEqual(receipt.holder, trace(session(user)).holder);
  assert.equal(trace("ordinary"), undefined);
  assert.equal(trace(session("untrusted")), undefined);
  assert.equal(trace(`${session(lane)}-extra`), undefined);
  assert.doesNotMatch(
    JSON.stringify(receipt),
    new RegExp([org, event, lane, "PRIVATE_KEY", "subagent_result"].join("|")),
  );
});

test("the installed proof carries only root-owned, non-writable regular plugin files", () => {
  const archive = pluginArchive("apps/openclaw-channel", ["package.json", "openclaw.plugin.json"]);
  const paths = [];
  for (let i = 0; i + 512 <= archive.length; ) {
    const field = (start, size) =>
      archive
        .toString("ascii", i + start, i + start + size)
        .split("\0")[0]
        .trim();
    const name = field(0, 100);
    if (!name) break;
    paths.push(name);
    assert.equal(Number.parseInt(field(108, 8), 8), 0);
    assert.equal(Number.parseInt(field(116, 8), 8), 0);
    assert.equal(Number.parseInt(field(100, 8), 8) & 0o022, 0);
    assert.equal(field(156, 1), "0");
    i += 512 + Math.ceil(Number.parseInt(field(124, 12), 8) / 512) * 512;
  }
  assert.deepEqual(paths, ["package.json", "openclaw.plugin.json"]);
  for (const file of [
    "../../.env",
    "/etc/passwd",
    "../package.json",
    "--version",
    "src",
    "node_modules",
    "dist/..",
  ])
    assert.throws(() => pluginArchive("apps/openclaw-channel", [file]));
});
test("gateway diagnostics share fixed labels only, even on a failed private turn", () => {
  const line = "failed to load ocw: EACCES /never-print-this secret-what-ever";
  assert.ok(gatewayStates(line).includes("permission"));
  assert.doesNotMatch(JSON.stringify(gatewayStates(line)), /never-print-this|secret-what-ever/);
  assert.deepEqual(gatewayStates("subscribed to agent:abc (server lastSeq=12)"), ["subscribed"]);
  assert.deepEqual(gatewayStates("private text with no signal"), []);
  assert.ok(gatewayStates("provider request: connect timeout").includes("provider_timeout"));
  assert.ok(gatewayStates("blocked by policy: private network address").includes("network_policy"));
  assert.ok(
    gatewayStates("Blocked network request for http://127.0.0.1:18999/v1/chat/completions").includes(
      "local_model",
    ),
  );
  assert.ok(gatewayStates("blocked URL: resolves to a private address").includes("address_refusal"));
});

const env = {
  COMPOSE_PROJECT_NAME: "ocw0732dedicated",
  OCW_E2E_STORAGE_PROJECT: "ocw0732dedicated-storage",
  OCW_E2E_ENV_FILE: "/tmp/ocw0732-only/.env",
  OCW_E2E_API_PORT: "6410",
  OCW_E2E_WEB_PORT: "6411",
  OCW_E2E_FAKE_PORT: "6412",
  OCW_E2E_STORAGE_PORT: "6413",
  OCW_E2E_TEI_PORT: "6416",
};
const values = {
  OCW_MODEL_PROVIDER: "mock",
  OCW_MOCK_MODEL_BASE_URL: "http://fake-model:18999/v1",
  OCW_POSTGRES_PORT: "6402",
  OCW_REDIS_PORT: "6403",
  DATABASE_URL: "postgresql://localhost:6402/ocw",
  AUTH_DATABASE_URL: "postgresql://localhost:6402/ocw",
  MIGRATOR_DATABASE_URL: "postgresql://localhost:6402/ocw",
  MIGRATE_SUPERUSER_URL: "postgresql://localhost:6402/ocw",
  REDIS_URL: "redis://localhost:6403",
  OCW_SETUP_TOKEN: "generated-setup-contents",
  OCW_CELL_TOKEN: "generated-cell-contents",
};
const cellId = `sha256:${"1".repeat(64)}`;
function local() {
  const calls = [];
  const tools = {
    generated: () => values,
    projectUsed: (name) => {
      calls.push(["exists", name]);
      return false;
    },
    localImage: (name) => {
      calls.push(["image", name]);
      return {
        Id: cellId,
        RootFS: {
          Layers: name === "ocw-openclaw:local" ? ["base", "pinned", "current"] : ["base", "pinned"],
        },
      };
    },
  };
  return { tools, calls };
}
test("refuses missing, reused or remote environments before touching any project", () => {
  for (const invalid of [
    { OCW_E2E_ENV_FILE: "" },
    { OCW_E2E_ENV_FILE: ".env" },
    { COMPOSE_PROJECT_NAME: "default" },
    { OCW_E2E_STORAGE_PROJECT: "another-storage" },
    { OCW_E2E_API_HOST: "0.0.0.0" },
    { OCW_E2E_FAKE_PORT: "6410" },
    { COMPOSE_FILE: "other.yml" },
    { DOCKER_HOST: "tcp://remote.example:1234" },
    { OCW_E2E_CLAWHUB_URL: "https://external.invalid" },
    { OCW_MOCK_MODEL_BASE_URL: "http://fake-model:18999/v1?other" },
  ]) {
    const { tools, calls } = local();
    assert.throws(() => prepareProof({ ...env, ...invalid }, tools));
    assert.deepEqual(calls, []);
  }
  for (const invalid of [
    { OCW_MODEL_PROVIDER: "remote" },
    { OCW_MOCK_MODEL_BASE_URL: "https://external.invalid" },
    { DATABASE_URL: "postgres://external.invalid:6402/ocw" },
    { REDIS_URL: "redis://localhost:6379" },
    { OCW_OPENAI_API_KEY: "unexpected" },
    { OCW_E2E_ENV_FILE: "/tmp/other/.env" },
    { OCW_S3_ENDPOINT: "https://external.invalid/" },
    { OCW_PUBLIC_API_URL: "http://localhost.example.test/" },
    { OCW_PUBLIC_WEB_URL: "http://login@127.0.0.1/" },
    { OCW_S3_PUBLIC_URL: "http://127.0.0.1/?redirect=external" },
    { OCW_SANDBOX_URL: "http://sandbox.example.test/" },
    { OCW_WHISPER_URL: "http://whisper.example.test/" },
    { OCW_CLAWHUB_URL: "https://external.invalid" },
    { OCW_TRUSTED_ORIGINS: "https://external.invalid" },
    { OCW_PRESIDIO_URL: "https://external.invalid" },
  ]) {
    const { tools, calls } = local();
    assert.throws(() => prepareProof(env, { ...tools, generated: () => ({ ...values, ...invalid }) }));
    assert.deepEqual(calls, []);
  }
});
test("fresh setup supports the offline proof with all external services disabled", (t) => {
  const { tools } = local();
  const dir = mkdtempSync(join(tmpdir(), "ocw-bg-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("./setup-env.mjs", import.meta.url)),
      "--dir",
      dir,
      "--ports",
      "64",
      "--project",
      env.COMPOSE_PROJECT_NAME,
    ],
    { stdio: "ignore" },
  );
  const path = join(dir, ".env");
  const fresh = parseEnv(readFileSync(path, "utf8"));
  const run = (overrides) =>
    prepareProof(
      { ...env, OCW_E2E_ENV_FILE: path },
      {
        ...tools,
        generated: () => ({ ...fresh, ...overrides }),
      },
    );
  assert.equal(run({}).project, env.COMPOSE_PROJECT_NAME);
  for (const override of [
    { OCW_MESSAGING_TOKEN: "unreviewed" },
    { OCW_MESSAGING_URL: "https://messaging.example.test" },
    { OCW_MESSAGING_TELEGRAM: "on" },
    { OCW_MESSAGING_TARIFFS: "{}" },
    { OCW_MCP_EXTERNAL: "on" },
    { OCW_APP_PUBLIC_ENABLED: "on" },
  ])
    assert.throws(() => run(override));
});
test("requires unused compose projects and exactly the pinned local image ancestry", () => {
  const { tools, calls } = local();
  for (const project of [env.COMPOSE_PROJECT_NAME, env.OCW_E2E_STORAGE_PROJECT]) {
    assert.throws(() => prepareProof(env, { ...tools, projectUsed: (name) => name === project }), /already/i);
  }
  assert.throws(() => prepareProof(env, { ...tools, localImage: () => null }), /local image/i);
  assert.throws(
    () =>
      prepareProof(env, {
        ...tools,
        localImage: (n) =>
          n === "ocw-openclaw:local" ? { Id: cellId, RootFS: { Layers: ["wrong"] } } : tools.localImage(n),
      }),
    /pinned/i,
  );
  const plan = prepareProof(env, tools);
  assert.equal(plan.image, cellId);
  assert.ok(calls.some(([, v]) => v.startsWith("ghcr.io/openclaw/openclaw:") && v.includes("@sha256:")));
  assert.ok(calls.some(([, v]) => v.startsWith("pgvector/pgvector:")));
  assert.ok(!JSON.stringify(plan).includes("generated-cell"));
});
test("a running proof accepts only the ephemeral loopback endpoints and two fixed bridge destinations", () => {
  const current = {
    ...env,
    ...values,
    OCW_E2E_API_URL: "http://127.0.0.1:6410",
    OCW_E2E_FAKE_URL: "http://127.0.0.1:6412",
    OCW_E2E_BASE_URL: "http://127.0.0.1:6411",
    OCW_TEST_ROUTES: "on",
    OCW_BUNDLED_PLUGINS: "none",
    OCW_MOCK_MODEL_BASE_URL: "http://127.0.0.1:18999/v1",
    OCW_E2E_BACKGROUND_IMAGE: cellId,
    OCW_E2E_BACKGROUND_RUN: "ocw0732dedicated-b2d4b328c1f5",
    DATABASE_URL: "postgresql://localhost:6402/ocw_e2e",
    MIGRATE_SUPERUSER_URL: "postgresql://localhost:6402/ocw_e2e",
    AUTH_DATABASE_URL: "postgresql://localhost:6402/ocw_e2e",
    MIGRATOR_DATABASE_URL: "postgresql://localhost:6402/ocw_e2e",
    REDIS_URL: "redis://localhost:6403/9",
  };
  const plan = validateRunning(current, () => values);
  assert.deepEqual(destination(plan, "api"), { host: "127.0.0.1", port: 6410 });
  assert.deepEqual(destination(plan, "model"), { host: "127.0.0.1", port: 6412 });
  for (const name of ["metadata", "web", 6412, "http://127.0.0.1:6412", "localhost"])
    assert.throws(() => destination(plan, name));
  for (const invalid of [
    { OCW_TEST_ROUTES: "off" },
    { OCW_E2E_BACKGROUND_RUN: "" },
    { OCW_MOCK_MODEL_BASE_URL: "http://fake-model:18999/v1" },
    { OCW_MOCK_MODEL_BASE_URL: "http://127.0.0.1:18998/v1" },
    { OCW_E2E_API_URL: "http://localhost:6410" },
    { OCW_E2E_FAKE_URL: "https://other.invalid" },
    { OCW_BUNDLED_PLUGINS: "all" },
    { OCW_CELL_TOKEN: "unrelated" },
    { MIGRATE_SUPERUSER_URL: "postgresql://localhost:6402/application" },
    { AUTH_DATABASE_URL: "postgresql://localhost:6402/ocw" },
    { REDIS_URL: "redis://localhost:6403/0" },
  ])
    assert.throws(() => validateRunning({ ...current, ...invalid }, () => values));
  const args = cellArgs(plan);
  assert.equal(args[0], "run");
  assert.ok(args.includes("--pull=never"));
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(args.includes(cellId));
  assert.ok(!args.includes("--add-host"));
  assert.ok(!JSON.stringify(args).includes("allowPrivateNetwork"));
  assert.ok(!args.some((s) => ["-v", "-p", "--privileged", "--publish", "--mount"].includes(s)));
  assert.ok(!JSON.stringify(args).includes("generated-cell"));
});
test("only the offline installed plugin is used and cleanup cannot target unrelated compose services", () => {
  const script = readFileSync(new URL("./background-cell-proof.sh", import.meta.url), "utf8");
  assert.doesNotMatch(
    script,
    /\b(?:curl|wget|npm install|git|sudo|prune)\b|docker (?:compose|pull)|\bscripts\/cell-proof\.sh/,
  );
  assert.match(script, /background-proof-host\.mjs/);
});
