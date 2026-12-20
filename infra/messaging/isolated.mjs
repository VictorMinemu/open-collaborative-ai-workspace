import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnvText } from "../../scripts/ocw/env-file.mjs";

function reject() {
  throw new Error("Messaging requires a dedicated loopback fixture stack");
}
export function assertIsolated(env) {
  const project = env.COMPOSE_PROJECT_NAME,
    group = /^ocw-msg-([1-9][0-9]{1,2})$/.exec(project)?.[1];
  const file = env.OCW_E2E_ENV_FILE;
  if (
    env.NODE_ENV === "production" ||
    env.OCW_E2E_MESSAGING !== "1" ||
    !group ||
    Number(group) > 654 ||
    !file ||
    !isAbsolute(file) ||
    file.endsWith("/.env") ||
    env.OCW_E2E_STORAGE_PROJECT !== project + "-storage" ||
    (env.OCW_E2E_API_HOST && env.OCW_E2E_API_HOST !== "127.0.0.1")
  )
    reject();
  const ports = ["API", "WEB", "FAKE", "STORAGE", "TEI", "SANDBOX"]
    .map((k) => env[`OCW_E2E_${k}_PORT`])
    .concat([env.OCW_POSTGRES_PORT, env.OCW_REDIS_PORT]);
  if (
    new Set(ports).size !== ports.length ||
    !ports.every(
      (p) => /^\d+$/.test(p) && Number(p) >= Number(group) * 100 && Number(p) < Number(group) * 100 + 100,
    )
  )
    reject();
  for (const name of [
    "DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "MIGRATOR_DATABASE_URL",
    "AUTH_DATABASE_URL",
    "REDIS_URL",
  ]) {
    const u = new URL(env[name]);
    const redis = name === "REDIS_URL";
    if (
      !["localhost", "127.0.0.1"].includes(u.hostname) ||
      u.port !== (redis ? env.OCW_REDIS_PORT : env.OCW_POSTGRES_PORT) ||
      u.protocol !== (redis ? "redis:" : "postgres:") ||
      u.search ||
      u.hash ||
      (!redis && u.pathname !== "/ocw")
    )
      reject();
  }
}
export function environment(e) {
  const target = e.OCW_E2E_ENV_FILE;
  if (!target || !isAbsolute(target) || target.endsWith("/.env") || !lstatSync(target).isFile()) reject();
  const file = realpathSync(target);
  const roots = [tmpdir(), "/tmp"].map((root) => realpathSync(root));
  const properties = statSync(file);
  if (
    !roots.some((root) => !relative(root, file).startsWith("..")) ||
    !properties.isFile() ||
    (properties.mode & 0o077) !== 0 ||
    properties.uid !== process.getuid() ||
    properties.size > 256 * 1024
  )
    reject();
  const values = parseEnvText(readFileSync(file, "utf8"));
  for (const [key, v] of values) {
    if (
      !/^(?:OCW_(?!E2E_)[A-Z0-9_]+|COMPOSE_PROJECT_NAME|POSTGRES_PASSWORD|BETTER_AUTH_SECRET|DATABASE_URL|AUTH_DATABASE_URL|MIGRATOR_DATABASE_URL|MIGRATE_SUPERUSER_URL|REDIS_URL|GARAGE_RPC_SECRET)$/.test(
        key,
      ) ||
      /[\0\n\r]/.test(v)
    )
      reject();
  }
  if (values.get("COMPOSE_PROJECT_NAME") !== e.COMPOSE_PROJECT_NAME) reject();
  assertIsolated({ ...e, ...Object.fromEntries(values) });
  return values;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const values = environment(process.env);
    // Write only into the isolated runner's private pipe. Never print setup values.
    if (process.argv[2] === "--environment") {
      for (const [key, value] of values) writeFileSync(3, `${key}=${value}\0`);
      writeFileSync(3, "complete\0");
    }
  } catch {
    console.error("Messaging requires an isolated setup file, port block and storage project.");
    process.exitCode = 1;
  }
}
