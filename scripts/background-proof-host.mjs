import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createTurnReceipts, isGatewayState, traceSubject } from "./background-proof-state.mjs";

const base = fileURLToPath(new URL("../", import.meta.url));
const mock = "http://127.0.0.1:18999/v1";
const composeMock = "http://fake-model:18999/v1";
const localCell = "ocw-openclaw:local";
const digest = /^sha256:[0-9a-f]{64}$/;
function guard(valid, why = "Expected dedicated local E2E configuration") {
  if (!valid) throw new Error(why);
}

function generated(path) {
  const stat = lstatSync(path);
  const dir = realpathSync(dirname(path));
  guard(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0 && stat.size <= 65536);
  guard(
    [tmpdir(), "/tmp"].some((root) => dir.startsWith(`${realpathSync(root)}/`)) &&
      dir !== base &&
      !dir.startsWith(`${base}/`),
  );
  const input = readFileSync(path, "utf8");
  const seen = new Set();
  for (const row of input.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(row)) continue;
    const key =
      /^((?:OCW_[A-Z0-9_]+|POSTGRES_PASSWORD|BETTER_AUTH_SECRET|DATABASE_URL|AUTH_DATABASE_URL|MIGRATOR_DATABASE_URL|MIGRATE_SUPERUSER_URL|REDIS_URL|GARAGE_RPC_SECRET|COMPOSE_PROJECT_NAME))=[a-zA-Z0-9:/_@.,~=+?!%#-]*$/.exec(
        row,
      )?.[1];
    guard(key && !seen.has(key) && !key.startsWith("OCW_E2E_"), "Unsafe environment file");
    seen.add(key);
  }
  const values = parseEnv(input);
  guard(!!values.COMPOSE_PROJECT_NAME && !!values.OCW_SETUP_TOKEN && !!values.OCW_CELL_TOKEN);
  return values;
}

// Only the local setup generator's fields can reach the sourced proof file.
// A copied deployment setting must fail before Compose or the shell reads it.
const setupKeys = new Set([
  "POSTGRES_PASSWORD",
  "BETTER_AUTH_SECRET",
  "COMPOSE_PROJECT_NAME",
  "GARAGE_RPC_SECRET",
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "MIGRATOR_DATABASE_URL",
  "MIGRATE_SUPERUSER_URL",
  "REDIS_URL",
  ...[
    "DB_MIGRATOR_PASSWORD",
    "DB_APP_PASSWORD",
    "DB_AUTH_PASSWORD",
    "SETUP_TOKEN",
    "ENCRYPTION_KEY",
    "CELL_TOKEN",
    "MESSAGING_TOKEN",
    "MESSAGING_URL",
    "MESSAGING_TELEGRAM",
    "MESSAGING_TARIFFS",
    "MCP_EXTERNAL",
    "APP_PUBLIC_ENABLED",
    "MODEL_PROVIDER",
    "MOCK_MODEL_BASE_URL",
    "SANDBOX_TOKEN",
    "SANDBOX_URL",
    "PUBLIC_WEB_URL",
    "PUBLIC_API_URL",
    "TRUSTED_ORIGINS",
    "POSTGRES_PORT",
    "REDIS_PORT",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "S3_ENDPOINT",
    "S3_PUBLIC_URL",
    "S3_BUCKET",
    "S3_REGION",
    "S3_PORT",
    "ATTACHMENT_MAX_BYTES",
    "WEB_PORT",
    "API_PORT",
    "PROXY_HTTP_PORT",
    "PROXY_HTTPS_PORT",
    "GRAFANA_PORT",
    "WHISPER_URL",
    "WHISPER_MODEL",
  ].map((key) => `OCW_${key}`),
]);
function checkSetup(values) {
  guard(Object.keys(values).every((key) => setupKeys.has(key)));
  // Current setup emits the worker's separate key even on an installation with no channels.
  // Admit only that generated shape and the disabled defaults of the optional services.
  guard(
    values.OCW_MESSAGING_TOKEN === undefined ||
      /^ocw_msg_[a-zA-Z0-9_-]{43}$/.test(values.OCW_MESSAGING_TOKEN),
  );
  guard(!values.OCW_MESSAGING_URL && !values.OCW_MESSAGING_TARIFFS);
  for (const value of [values.OCW_MESSAGING_TELEGRAM, values.OCW_MCP_EXTERNAL, values.OCW_APP_PUBLIC_ENABLED])
    guard(value === undefined || value === "off");
  guard(!values.OCW_SANDBOX_URL && !values.OCW_TRUSTED_ORIGINS && !values.OCW_WHISPER_URL);
  for (const key of ["OCW_PUBLIC_API_URL", "OCW_PUBLIC_WEB_URL", "OCW_S3_ENDPOINT", "OCW_S3_PUBLIC_URL"]) {
    if (values[key]) guard(/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?\/?$/.test(values[key]));
  }
}

function planFor(env, read) {
  const project = env.COMPOSE_PROJECT_NAME;
  guard(/^ocw0732[a-z0-9]{4,20}$/.test(project) && env.OCW_E2E_STORAGE_PROJECT === `${project}-storage`);
  guard(env.OCW_E2E_ENV_FILE && isAbsolute(env.OCW_E2E_ENV_FILE) && env.OCW_E2E_ENV_FILE.endsWith("/.env"));
  guard(
    !env.COMPOSE_FILE &&
      !env.COMPOSE_PROFILES &&
      !env.DOCKER_HOST &&
      !env.DOCKER_CONTEXT &&
      !env.DOCKER_CONFIG,
  );
  guard(!env.OCW_E2E_CLAWHUB_URL && !env.OCW_PRESIDIO_URL && !env.OCW_E2E_MAIL);
  guard(!env.OCW_E2E_API_HOST || env.OCW_E2E_API_HOST === "127.0.0.1");
  guard(!env.OCW_MOCK_MODEL_BASE_URL || env.OCW_MOCK_MODEL_BASE_URL === mock);
  const api = Number(env.OCW_E2E_API_PORT);
  guard(Number.isSafeInteger(api) && api >= 4010 && api <= 65010 && api % 100 === 10);
  for (const [i, name] of ["API", "WEB", "FAKE", "STORAGE", "IMAP", "SMTP", "TEI"].entries()) {
    const value = env[`OCW_E2E_${name}_PORT`];
    if (!value && (name === "IMAP" || name === "SMTP")) continue;
    guard(value === String(api + i));
  }
  const values = read(env.OCW_E2E_ENV_FILE);
  checkSetup(values);
  guard(!values.COMPOSE_PROJECT_NAME || values.COMPOSE_PROJECT_NAME === project);
  guard(
    (!values.OCW_MODEL_PROVIDER || values.OCW_MODEL_PROVIDER === "mock") &&
      values.OCW_MOCK_MODEL_BASE_URL === composeMock,
  );
  guard(values.OCW_POSTGRES_PORT === String(api - 8) && values.OCW_REDIS_PORT === String(api - 7));
  for (const name of [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "MIGRATOR_DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "REDIS_URL",
  ]) {
    const redis = name === "REDIS_URL";
    const url = new URL(values[name]);
    guard(redis ? url.protocol === "redis:" : ["postgres:", "postgresql:"].includes(url.protocol));
    guard(["127.0.0.1", "localhost"].includes(url.hostname) && !url.search && !url.hash);
    guard(
      url.port === String(api - (redis ? 7 : 8)) &&
        (redis ? ["", "/", "/0"].includes(url.pathname) : url.pathname === "/ocw"),
    );
  }
  return { project, storage: env.OCW_E2E_STORAGE_PROJECT, api, model: api + 2 };
}

function docker(args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 20000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function projectUsed(project) {
  const label = `label=com.docker.compose.project=${project}`;
  return [
    ["ps", "-aq"],
    ["network", "ls", "-q"],
    ["volume", "ls", "-q"],
  ].some((args) => !!docker([...args, "--filter", label]));
}
function localImage(name) {
  try {
    return JSON.parse(
      docker(["image", "inspect", "--format", '{"Id":{{json .Id}},"RootFS":{{json .RootFS}}}', name]),
    );
  } catch {
    return null;
  }
}
function cellImage(lookup) {
  const file = readFileSync(resolve(base, "infra/openclaw/Dockerfile"), "utf8");
  const pinned = /^ARG OPENCLAW_IMAGE=(ghcr\.io\/openclaw\/openclaw:[\w.-]+@sha256:[a-f0-9]{64})$/m.exec(
    file,
  )?.[1];
  guard(pinned, "Missing pinned OpenClaw digest");
  const image = lookup(localCell),
    parent = lookup(pinned);
  guard(image && parent && digest.test(image.Id), "Missing required local image");
  const layers = parent.RootFS.Layers;
  guard(
    layers.length &&
      image.RootFS.Layers.length > layers.length &&
      layers.every((layer, i) => image.RootFS.Layers[i] === layer),
    "Cell does not use the pinned OpenClaw image",
  );
  return image.Id;
}
export function prepareProof(env, tools = { generated, projectUsed, localImage }) {
  const plan = planFor(env, tools.generated);
  guard(
    !tools.projectUsed(plan.project) && !tools.projectUsed(plan.storage),
    "A selected project is already in use",
  );
  const compose = readFileSync(resolve(base, "compose.yaml"), "utf8");
  const names = Array.from(
    compose.matchAll(/^ +image: ((?:pgvector\/pgvector|redis|dxflrs\/garage):\S+)$/gm),
    (m) => m[1],
  );
  guard(
    names.length === 3 && names.every((name) => tools.localImage(name)),
    "Missing a required local image",
  );
  return {
    ...plan,
    image: cellImage(tools.localImage),
    run: `${plan.project}-${randomBytes(6).toString("hex")}`,
  };
}
export function validateRunning(env, read = generated) {
  const plan = planFor(env, read);
  const values = read(env.OCW_E2E_ENV_FILE);
  const image = env.OCW_E2E_BACKGROUND_IMAGE,
    run = env.OCW_E2E_BACKGROUND_RUN;
  guard(
    digest.test(image) &&
      run?.startsWith(`${plan.project}-`) &&
      /^[a-f0-9]{12}$/.test(run.slice(plan.project.length + 1)),
  );
  guard(
    env.OCW_TEST_ROUTES === "on" &&
      env.OCW_BUNDLED_PLUGINS === "none" &&
      env.OCW_MODEL_PROVIDER === "mock" &&
      env.OCW_MOCK_MODEL_BASE_URL === mock,
  );
  guard(
    env.OCW_E2E_API_URL === `http://127.0.0.1:${plan.api}` &&
      env.OCW_E2E_FAKE_URL === `http://127.0.0.1:${plan.model}` &&
      env.OCW_E2E_BASE_URL === `http://127.0.0.1:${plan.api + 1}`,
  );
  for (const key of ["OCW_CELL_TOKEN", "OCW_SETUP_TOKEN"]) guard(values[key] && env[key] === values[key]);
  for (const key of [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "MIGRATOR_DATABASE_URL",
    "REDIS_URL",
  ]) {
    const u = new URL(values[key]);
    u.pathname = key === "REDIS_URL" ? "/9" : "/ocw_e2e";
    guard(env[key] === u.toString());
  }
  return { ...plan, image, run };
}
export function destination(plan, role) {
  guard(role === "api" || role === "model", "Invalid bridge target");
  return { host: "127.0.0.1", port: role === "api" ? plan.api : plan.model };
}
export function cellArgs(plan) {
  return [
    "run",
    "-i",
    "--rm",
    "--pull=never",
    "--network",
    "none",
    "--name",
    plan.run,
    "--user",
    "node",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "200",
    "--cpus",
    "2",
    "--tmpfs",
    "/home/node/.openclaw:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700,size=128m",
    "--entrypoint",
    "tini",
    plan.image,
    "-s",
    "--",
    "node",
    "--input-type=module",
    "-e",
    readFileSync(resolve(base, "scripts/background-bridge.mjs"), "utf8"),
  ];
}

// The local CLI is the only path to the daemon. The proof has no bind mounts,
// published ports or Docker socket and uses the exact installed image ID.
function requireLocalDocker() {
  const endpoint = docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  guard(endpoint.startsWith("unix:///"), "Local Docker context required");
}
const packages = {
  "apps/openclaw-channel": ["dist", "package.json", "openclaw.plugin.json"],
  "infra/openclaw": ["entrypoint.mjs", "render-config.mjs", "install-policy.mjs"],
  scripts: ["background-proof-state.mjs"],
};

// Docker Desktop can retain the macOS owner's UID on docker cp. Preserve
// the image's root-owned extension boundary, with the gateway user read-only.
export function pluginArchive(folder, names) {
  guard(
    Object.hasOwn(packages, folder) && names.length && names.every((name) => packages[folder].includes(name)),
  );
  const cwd = resolve(base, folder);
  guard(realpathSync(cwd) === cwd);
  function checked(path) {
    const st = lstatSync(path);
    guard((st.mode & 0o022) === 0 && !st.isSymbolicLink(), "Unsafe plugin file");
    if (st.isDirectory()) {
      for (const name of readdirSync(path)) {
        guard(/^[A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*$/.test(name));
        checked(resolve(path, name));
      }
    } else guard(st.isFile() && st.nlink === 1 && st.size < 8 * 1024 * 1024, "Expected a regular built file");
  }
  for (const name of names) checked(resolve(cwd, name));
  const flags =
    process.platform === "darwin"
      ? ["--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root"]
      : ["--owner=0", "--group=0", "--numeric-owner"];
  return execFileSync("tar", ["-cf", "-", "--format", "ustar", ...flags, "--", ...names], {
    cwd,
    env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 12000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function copyCurrentPlugin(name) {
  guard(/^[0-9a-f]{64}$/.test(name));
  for (const [folder, names] of Object.entries(packages)) {
    const target = folder === "apps/openclaw-channel" ? "/opt/ocw/openclaw-channel/" : "/opt/ocw/";
    execFileSync("docker", ["cp", "-", `${name}:${target}`], {
      input: pluginArchive(folder, names),
      timeout: 20000,
      stdio: ["pipe", "ignore", "pipe"],
    });
  }
  // Mirror COPY --chown=root:root and reject any writable installed file
  // before the unprivileged gateway starts or receives its synthetic token.
  docker([
    "exec",
    name,
    "node",
    "--input-type=module",
    "-e",
    `
 import {lstatSync,readdirSync} from "node:fs";
 function check(path){
   const st=lstatSync(path);
   if(st.uid!==0||st.gid!==0||st.isSymbolicLink()||(st.mode&0o022)) process.exit(1);
   if(st.isDirectory())for(const name of readdirSync(path))check(path+"/"+name);
   else if(!st.isFile())process.exit(1);
 }
 const root="/opt/ocw/openclaw-channel/";
 for(const name of ["package.json","openclaw.plugin.json","dist"])check(root+name);
 for(const name of ["entrypoint","render-config","install-policy","background-proof-state"])check("/opt/ocw/"+name+".mjs");
 `,
  ]);
}
export async function withInstalledCell(run) {
  const plan = validateRunning(process.env);
  requireLocalDocker();
  guard(plan.image === cellImage(localImage), "Pinned image has changed");
  const cell = spawn("docker", cellArgs(plan), { stdio: ["pipe", "pipe", "ignore"] });
  const sockets = new Map();
  const states = new Set();
  const receipts = new Map();
  const done = createTurnReceipts();
  const apiSockets = new WeakSet();
  const holder = (event, agent, organization, lane) =>
    receipts.get(traceSubject(event, agent, organization, lane));
  const lines = createInterface({ input: cell.stdout });
  const sent = (frame) => cell.stdin.writable && cell.stdin.write(`${JSON.stringify(frame)}\n`);
  let id;
  const exit = new Promise((resolve) => {
    cell.once("close", resolve);
    cell.once("error", () => resolve(1));
  });
  const describe = () => [...states].join(", ") || "no gateway signal";
  const ready = new Promise((resolve, reject) => {
    cell.stdin.on("error", () => reject(new Error("Cell transport closed")));
    lines.on("line", (line) => {
      try {
        guard(line.length < 524288);
        const frame = JSON.parse(line);
        if (frame.receipt) {
          const r = frame.receipt;
          guard(
            Object.keys(r).length === 2 &&
              [r.subject, r.holder].every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)),
          );
          guard(receipts.size < 64 && (!receipts.has(r.subject) || receipts.get(r.subject) === r.holder));
          receipts.set(r.subject, r.holder);
          return;
        }
        if (frame.state) {
          guard(frame.state === "ready" || isGatewayState(frame.state));
          states.add(frame.state);
          if (frame.state === "ready" && !id) {
            const container = docker(["container", "inspect", "--format", "{{.Id}}", plan.run]);
            guard(/^[0-9a-f]{64}$/.test(container));
            id = container;
            copyCurrentPlugin(id);
            sent({ token: process.env.OCW_CELL_TOKEN, api: plan.api });
          }
          if (frame.state === "subscribed") resolve();
          return;
        }
        const key = frame.id;
        guard(Number.isSafeInteger(key) && key > 0);
        if (frame.role) {
          guard(!sockets.has(key) && sockets.size < 48);
          const socket = createConnection(destination(plan, frame.role));
          if (frame.role === "model") states.add("model_contact");
          else apiSockets.add(socket);
          sockets.set(key, socket);
          socket.on("data", (data) => {
            if (apiSockets.has(socket)) done.response(socket, data);
            if (frame.role === "model") {
              states.add("model_reply");
              const prefix = data.subarray(0, 13).toString("ascii");
              if (/^HTTP\/1\.[01] 2\d\d /.test(prefix)) states.add("model_ok");
              if (/^HTTP\/1\.[01] [45]\d\d /.test(prefix)) states.add("model_refusal");
            }
            if (!sent({ id: key, data: data.toString("base64") })) {
              socket.pause();
              cell.stdin.once("drain", () => socket.resume());
            }
          });
          socket.on("error", () => socket.destroy());
          socket.on("close", () => {
            done.closed(socket);
            sockets.delete(key);
            sent({ id: key, end: true });
          });
        } else if (frame.end) sockets.get(key)?.destroy();
        else {
          const socket = sockets.get(key);
          if (!socket) return;
          const data = Buffer.from(frame.data, "base64");
          if (apiSockets.has(socket)) done.request(socket, data);
          socket.write(data);
        }
      } catch {
        reject(new Error("Invalid proof bridge frame or installed plugin copy failure"));
        cell.stdin.end();
      }
    });
  });
  let timer;
  try {
    await Promise.race([
      exit.then(() => {
        throw new Error(`Installed cell stopped before the proof completed (${describe()})`);
      }),
      (async () => {
        await Promise.race([
          ready,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Installed cell did not subscribe (${describe()})`)),
              150000,
            );
          }),
        ]);
        clearTimeout(timer);
        await run(holder, done.wait);
      })(),
    ]);
  } finally {
    clearTimeout(timer);
    cell.stdin.end();
    for (const socket of sockets.values()) socket.destroy();
    const fallback = setTimeout(() => {
      // A container ID is acquired only after this run receives its ready
      // handshake. Never stop a same-name container on a failed start.
      if (id) {
        try {
          docker(["stop", "--time", "3", id]);
        } catch {}
      }
    }, 9000);
    await exit;
    clearTimeout(fallback);
    console.log(`Installed cell states (${describe()})`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--prepare") {
    planFor(process.env, generated);
    requireLocalDocker();
    const plan = prepareProof(process.env);
    process.stdout.write(`${plan.image} ${plan.run}\n`);
  } else if (process.argv[2] === "--run") {
    validateRunning(process.env);
    const runner = spawn(
      "pnpm",
      ["exec", "playwright", "test", "-c", "e2e/playwright.background.config.ts"],
      { stdio: "inherit", cwd: base },
    );
    runner.on("exit", (code) => {
      process.exitCode = code ?? 1;
    });
  } else throw new Error("Use the isolated E2E harness");
}
