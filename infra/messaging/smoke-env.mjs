// Used only by the opt-in, machine-locked proof commands.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const failed = () => Error("Isolated messaging proof unavailable");
// The general infrastructure glob has no disposable stack or private evidence.
// Any explicit messaging setting opts in, even if empty or invalid. The real
// runner and the evidence verifier must reject incomplete configurations.
export function proofScope(env) {
  return ["OCW_E2E_MESSAGING", "OCW_E2E_MESSAGING_RUN", "OCW_MESSAGING_EVIDENCE_DIR"].some((key) =>
    Object.hasOwn(env, key),
  )
    ? false
    : "Separate isolated messaging proof required. See docs/MESSAGING.md.";
}
export const load = async (file) => {
  const requireApi = createRequire(new URL("../../apps/api/package.json", import.meta.url));
  const { tsImport } = await import(pathToFileURL(requireApi.resolve("tsx/esm/api")).href);
  return tsImport(file, import.meta.url);
};
export async function smokeEnv() {
  const e = process.env;
  const { assertMessagingRun } = await load("../../e2e/support/messaging-control.ts");
  assertMessagingRun(e);
  if (
    !e.OCW_E2E_MESSAGING_RUN ||
    !existsSync(join(e.OCW_E2E_MESSAGING_RUN, "messaging-project.yaml")) ||
    !["/tmp/ocw-e2e.lock", "/tmp/ocw-e2e.lock.d"].some(existsSync) ||
    !e.OCW_CELL_TOKEN ||
    e.OCW_MODEL_PROVIDER !== "mock" ||
    e.OCW_E2E_MESSAGING !== "1" ||
    new URL(e.MIGRATE_SUPERUSER_URL).pathname !== "/ocw_e2e" ||
    (e.DOCKER_HOST && !e.DOCKER_HOST.startsWith("unix://"))
  )
    throw failed();
  const ns = e.COMPOSE_PROJECT_NAME + "-" + randomBytes(6).toString("hex");
  const socket = cli("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  if (!socket.startsWith("unix:///")) throw failed();
  const { apiAs } = await load("../../e2e/support/actors.ts");
  const { ADMIN } = await load("../../e2e/tests/env.ts");
  const { asSuperuser } = await load("../../e2e/support/superuser.ts");
  const admin = await apiAs(ADMIN);
  const port = Number(e.OCW_E2E_SANDBOX_PORT);
  const block = Number(e.COMPOSE_PROJECT_NAME.split("-").at(-1));
  if (
    Math.floor(port / 100) !== block ||
    Object.keys(e).some((k) => /^OCW_E2E_(WEB|API|FAKE|TEI|STORAGE)_PORT$/.test(k) && Number(e[k]) === port)
  )
    throw failed();
  return {
    socketPath: socket.slice(7),
    ns,
    admin,
    port,
    block,
    asSuperuser,
    run: e.OCW_E2E_MESSAGING_RUN,
    token: e.OCW_E2E_MESSAGING_KEY,
  };
}
export function cli(command, args, options = {}) {
  const r = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 90000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });
  if (r.status !== 0) throw failed();
  return r.stdout?.trim() ?? "";
}
export function ensure(value) {
  if (!value) throw failed();
}
export async function waitUntil(ready, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await ready();
    if (value) return value;
    await delay(150);
  } while (Date.now() < end);
  throw failed();
}
export async function saveProof(name, proof) {
  if (!["broker", "cell"].includes(name)) throw failed();
  const dir = process.env.OCW_MESSAGING_EVIDENCE_DIR;
  if (!dir || !Object.values(proof).every((x) => x === true || Number.isSafeInteger(x))) throw failed();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, name + ".json"), JSON.stringify(proof) + "\n", { mode: 0o600 });
}
export const base = "/api/v1/messaging/accounts";
export async function makeLink(admin, provider = "whatsapp") {
  const response = await admin.post(base, {
    data: { provider, mode: "public", label: "Local control " + randomBytes(4).toString("hex") },
  });
  ensure(response.status() === 201);
  const row = await response.json();
  const saved = await admin.patch(base + "/" + row.id, {
    data: { retentionDays: 1, acknowledgeExpiry: true, expectedRevision: row.revision },
  });
  ensure(saved.ok());
  return row.id;
}
export async function findLink(admin, id) {
  const response = await admin.get(base);
  ensure(response.ok());
  const selected = (await response.json()).accounts.find((a) => a.id === id);
  ensure(selected);
  return selected;
}
export function waitLink(admin, id, status) {
  return waitUntil(async () => {
    const l = await findLink(admin, id);
    return l.status === status ? l : false;
  }, 20000);
}
export async function change(admin, id, op, extra = {}) {
  const row = await findLink(admin, id);
  const result = await admin.post(`${base}/${id}/${op}`, {
    data: { expectedRevision: row.revision, ...extra },
  });
  ensure(result.ok());
}
