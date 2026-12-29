// node --test infra/transcribe/compose-transcribe.test.mjs
//
// The `transcribe` profile (ADR-0164), proven with `docker compose config` only, and the engine's own Python tests: off
// by default with the service set unchanged; with it, a one-shot that fetches the weights over its own egress network
// and an engine on an internal network shared only with the api. Temp env files, never the repository's .env.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(DIR, "..", "..");
const MINIMAL = ["api", "garage", "migrate", "openclaw", "postgres", "redis", "web"];
const REQUIRED = {
  POSTGRES_PASSWORD: "pg-x",
  OCW_DB_APP_PASSWORD: "app-x",
  OCW_DB_AUTH_PASSWORD: "auth-x",
  OCW_DB_MIGRATOR_PASSWORD: "migrator-x",
  BETTER_AUTH_SECRET: "auth-secret-x",
  OCW_SETUP_TOKEN: "setup-token-x",
  OCW_ENCRYPTION_KEY: "enc-key-x",
  OCW_CELL_TOKEN: "cell-token-x",
};
const has = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" }).status === 0;
const needsDocker = { skip: has("docker", ["compose", "version"]) ? false : "docker is not on PATH" };
const needsPython = { skip: has("python3", ["--version"]) ? false : "python3 is not on PATH" };

let tmp;
before(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "ocw-compose-transcribe-"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

function config(vars) {
  const file = path.join(tmp, "case.env");
  const text = Object.entries({ ...REQUIRED, ...vars }).map(([k, v]) => `${k}=${v}\n`);
  writeFileSync(file, text.join(""), { mode: 0o600 });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const k of ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"])
    if (process.env[k]) env[k] = process.env[k];
  const project = `ocw-gate-config-transcribe-${process.pid}`;
  const args = ["compose", "--project-directory", ROOT, "--env-file", file, "-p", project];
  const res = spawnSync(
    "docker",
    [...args, "-f", path.join(ROOT, "compose.yaml"), "config", "--format", "json"],
    { cwd: tmp, env, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

const membersOf = (cfg, network) =>
  Object.entries(cfg.services)
    .filter(([, s]) => s.networks && network in s.networks)
    .map(([name]) => name)
    .sort();

describe("transcribe profile (infra/transcribe)", () => {
  it("is off by default: the default service set, and an empty URL for the api", needsDocker, () => {
    const cfg = config({});
    assert.deepEqual(Object.keys(cfg.services).sort(), MINIMAL);
    assert.equal(cfg.services.api.environment.OCW_TRANSCRIBE_URL, "");
    assert.equal(cfg.services.api.environment.OCW_TRANSCRIBE_MAX_MINUTES, "");
  });

  it("adds the engine and its one-shot fetch, hardened, without a port", needsDocker, () => {
    const cfg = config({ COMPOSE_PROFILES: "transcribe", OCW_TRANSCRIBE_MAX_MINUTES: "90" });
    assert.deepEqual(Object.keys(cfg.services).sort(), [...MINIMAL, "transcribe", "transcribe-model"].sort());
    for (const name of ["transcribe", "transcribe-model"]) {
      const svc = cfg.services[name];
      assert.equal(svc.image, "ocw-transcribe:local");
      assert.equal(path.resolve(svc.build.context), path.resolve(DIR));
      assert.equal(svc.ports, undefined);
      assert.equal(svc.read_only, true);
      assert.deepEqual(svc.cap_drop, ["ALL"]);
      assert.deepEqual(svc.security_opt, ["no-new-privileges:true"]);
      assert.ok(Number(svc.pids_limit) > 0);
    }
    const { transcribe: engine, "transcribe-model": fetcher, api } = cfg.services;
    assert.equal(Number(engine.mem_limit), 2 * 1024 ** 3, "the 2 GB it was measured with");
    assert.equal(Number(engine.memswap_limit), 2 * 1024 ** 3);
    assert.equal(engine.cpus, undefined, "a value above the host's cores fails `up`");
    assert.equal(engine.depends_on["transcribe-model"].condition, "service_completed_successfully");
    assert.equal(engine.volumes[0].read_only, true, "the engine cannot change the weights");
    assert.equal(fetcher.restart, "no");
    for (const svc of [engine, api]) assert.equal(svc.environment.OCW_TRANSCRIBE_MAX_MINUTES, "90");
  });

  it("the engine has no route out and only the api reaches it", needsDocker, () => {
    const cfg = config({ COMPOSE_PROFILES: "transcribe,whisper" });
    assert.equal(cfg.networks.transcribe.internal, true);
    assert.deepEqual(membersOf(cfg, "transcribe"), ["api", "transcribe"]);
    assert.deepEqual(Object.keys(cfg.services.transcribe.networks), ["transcribe"]);
    assert.deepEqual(membersOf(cfg, "transcribe-fetch"), ["transcribe-model"]);
  });

  it("the image is pinned: base by digest, wheels by hash, not root", () => {
    const dockerfile = readFileSync(path.join(DIR, "Dockerfile"), "utf8");
    assert.match(dockerfile, /^FROM python:[^\s]+@sha256:[0-9a-f]{64}$/m);
    assert.match(dockerfile, /--require-hashes --no-deps --only-binary :all:/);
    assert.match(dockerfile, /^USER transcribe$/m);
  });

  it("the engine's Python tests pass", needsPython, () => {
    const res = spawnSync("python3", ["-I", path.join(DIR, "engine_test.py")], {
      cwd: tmp,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
  });
});
