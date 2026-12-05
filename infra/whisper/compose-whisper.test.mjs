// node --test infra/whisper/compose-whisper.test.mjs
//
// The `whisper` profile (07.13.1.1.5 D-01, D-08; T-07.13.1.1.5-SC, -02-01, -02-02, -02-04), proven with
// `docker compose config` only: no whisper service without the profile and the default service set unchanged; with it,
// exactly a one-shot `whisper-model` that fetches the model over its own egress network and a `whisper` engine pinned
// by digest that runs offline on an internal network shared only with the api, with no published port, a read-only
// root, no capabilities, a memory limit and a healthcheck. The api's dictation variables default to empty (off).
// `fetch-model.py` refuses English-only models. Temp env files, an explicit `-p ocw-gate-config-whisper-<pid>` and a
// minimal environment; the repository's .env is never read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIR = path.join(ROOT, "infra", "whisper");
const PROJECT = `ocw-gate-config-whisper-${process.pid}`;
const IMAGE =
  "ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cpu@sha256:2163775b6df5e451a71200e8f675fed68dbd8ab184fc604453d549e486f22fd2";
const DEFAULT_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2";
const CACHE = "/home/ubuntu/.cache/huggingface";
const PROFILE_FILE = readFileSync(path.join(DIR, "compose.yaml"), "utf8");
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
const WHISPER_VARS = ["OCW_WHISPER_URL", "OCW_WHISPER_MODEL"];
const hasDocker = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;
const needsDocker = { skip: hasDocker ? false : "docker is not on PATH" };
const hasPython = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
const needsPython = { skip: hasPython ? false : "python3 is not on PATH" };

let tmp;
let n = 0;
before(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "ocw-compose-whisper-"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

function config(vars, args = []) {
  const envFile = path.join(tmp, `case-${++n}.env`);
  writeFileSync(
    envFile,
    Object.entries(vars)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
    { mode: 0o600 },
  );
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const k of ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"])
    if (process.env[k]) env[k] = process.env[k];
  const res = spawnSync(
    "docker",
    [
      "compose",
      "--project-directory",
      ROOT,
      "--env-file",
      envFile,
      "-p",
      PROJECT,
      "-f",
      path.join(ROOT, "compose.yaml"),
      ...args,
      "config",
      "--format",
      "json",
    ],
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

const mountsCache = (svc) =>
  (svc.volumes ?? []).some((v) => v.type === "volume" && v.source === "whisper-models" && v.target === CACHE);

describe("whisper profile (infra/whisper)", () => {
  it("is off by default: no whisper services and the default service set is unchanged", needsDocker, () => {
    const cfg = config(REQUIRED);
    assert.equal(cfg.services.whisper, undefined);
    assert.equal(cfg.services["whisper-model"], undefined);
    assert.deepEqual(Object.keys(cfg.services).sort(), MINIMAL);
  });

  it("COMPOSE_PROFILES=whisper adds exactly whisper and whisper-model", needsDocker, () => {
    const cfg = config({ ...REQUIRED, COMPOSE_PROFILES: "whisper" });
    assert.deepEqual(Object.keys(cfg.services).sort(), [...MINIMAL, "whisper", "whisper-model"].sort());
  });

  it(
    "whisper: pinned image, offline, int8 on CPU, quiet logs, no UI, no port, read-only, no capabilities, limits",
    needsDocker,
    () => {
      const cfg = config(REQUIRED, ["--profile", "whisper"]);
      const svc = cfg.services.whisper;
      assert.ok(svc, "whisper service");
      assert.equal(svc.image, IMAGE);
      assert.equal(svc.build, undefined, "never built locally");
      assert.equal(svc.ports, undefined, "publishes no port");
      assert.equal(svc.expose, undefined, "exposes nothing");
      assert.equal(svc.read_only, true);
      assert.deepEqual(svc.cap_drop, ["ALL"]);
      assert.equal(svc.cap_add, undefined);
      assert.equal(svc.privileged ?? false, false);
      assert.deepEqual(svc.security_opt, ["no-new-privileges:true"]);
      assert.equal(svc.init, true);
      assert.equal(svc.restart, "unless-stopped");
      assert.ok(Number(svc.mem_limit) > 0, `mem_limit ${svc.mem_limit}`);
      assert.ok(Number(svc.pids_limit) > 0, `pids_limit ${svc.pids_limit}`);
      assert.ok(
        (svc.tmpfs ?? []).some((t) => t.startsWith("/tmp:")),
        "tmpfs /tmp",
      );
      assert.match(svc.healthcheck.test.join(" "), /http:\/\/127\.0\.0\.1:8000\/health/);
      const env = svc.environment;
      assert.equal(env.HF_HUB_OFFLINE, "1");
      assert.equal(env.HF_HUB_DISABLE_TELEMETRY, "1");
      assert.equal(env.WHISPER__COMPUTE_TYPE, "int8");
      assert.equal(env.WHISPER__INFERENCE_DEVICE, "cpu");
      assert.equal(env.STT_MODEL_TTL, "-1");
      assert.equal(env.ENABLE_UI, "false");
      assert.equal(env.LOG_LEVEL, "warning");
      assert.equal(env.UVICORN_LOG_LEVEL, "warning");
      assert.deepEqual(Object.keys(svc.networks), ["whisper"]);
      assert.equal(svc.depends_on["whisper-model"].condition, "service_completed_successfully");
      assert.ok(mountsCache(svc), "the model volume at the Hugging Face cache");
    },
  );

  it(
    "whisper-model: one-shot, same pinned image, runs fetch-model.py read-only, default model, own egress network",
    needsDocker,
    () => {
      const cfg = config(REQUIRED, ["--profile", "whisper"]);
      const svc = cfg.services["whisper-model"];
      assert.ok(svc, "whisper-model service");
      assert.equal(svc.image, IMAGE);
      assert.equal(svc.restart, "no");
      assert.equal(svc.ports, undefined, "publishes no port");
      assert.equal(svc.read_only, true);
      assert.deepEqual(svc.cap_drop, ["ALL"]);
      assert.deepEqual(svc.security_opt, ["no-new-privileges:true"]);
      assert.equal(svc.environment.OCW_WHISPER_MODEL, DEFAULT_MODEL);
      assert.equal(svc.environment.HF_HUB_DISABLE_TELEMETRY, "1");
      assert.equal(svc.environment.HF_HUB_OFFLINE, undefined, "the fetch is the only online step");
      const script = (svc.volumes ?? []).find((v) => String(v.source).endsWith("fetch-model.py"));
      assert.ok(script, "fetch-model.py is mounted");
      assert.equal(script.read_only, true);
      assert.ok(svc.command.join(" ").includes(script.target), "runs the mounted script");
      assert.deepEqual(Object.keys(svc.networks), ["whisper-fetch"]);
      assert.ok(mountsCache(svc), "the model volume at the Hugging Face cache");

      const custom = config({ ...REQUIRED, OCW_WHISPER_MODEL: "Systran/faster-whisper-large-v3" }, [
        "--profile",
        "whisper",
      ]);
      assert.equal(
        custom.services["whisper-model"].environment.OCW_WHISPER_MODEL,
        "Systran/faster-whisper-large-v3",
      );
    },
  );

  it(
    "whisper is internal and shared only with the api; whisper-fetch only holds the fetcher",
    needsDocker,
    () => {
      const cfg = config(REQUIRED, ["--profile", "*"]);
      assert.equal(cfg.networks.whisper.internal, true);
      assert.notEqual(cfg.networks["whisper-fetch"].internal, true, "the fetch needs a route out");
      assert.deepEqual(membersOf(cfg, "whisper"), ["api", "whisper"]);
      assert.deepEqual(membersOf(cfg, "whisper-fetch"), ["whisper-model"]);
      assert.ok("whisper-models" in cfg.volumes, "the model cache volume");
    },
  );

  it("the api joins whisper and its dictation variables default to empty (off)", needsDocker, () => {
    for (const args of [[], ["--profile", "whisper"]]) {
      const api = config(REQUIRED, args).services.api;
      assert.ok("whisper" in api.networks, "the api is on the whisper network");
      for (const k of WHISPER_VARS) assert.equal(api.environment[k], "", k);
    }
    const on = config({
      ...REQUIRED,
      COMPOSE_PROFILES: "whisper",
      OCW_WHISPER_URL: "http://whisper:8000",
      OCW_WHISPER_MODEL: DEFAULT_MODEL,
    }).services.api.environment;
    assert.equal(on.OCW_WHISPER_URL, "http://whisper:8000");
    assert.equal(on.OCW_WHISPER_MODEL, DEFAULT_MODEL);
  });

  it("the profile file holds no port, no credential and pins the image twice", () => {
    assert.doesNotMatch(PROFILE_FILE, /^\s*ports:/m);
    const settings = PROFILE_FILE.split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    assert.doesNotMatch(settings, /password|secret|token/i);
    assert.match(PROFILE_FILE, /profiles: \["whisper"\]/);
    assert.equal(PROFILE_FILE.split(IMAGE).length - 1, 2, "both services use the pinned image");
    assert.doesNotMatch(settings, /^\s*cpus:/m, "no cpus limit (a value above the host's cores fails `up`)");
  });

  describe("fetch-model.py pins the weights (review WR-06)", () => {
    const run = (env, args = []) =>
      spawnSync("python3", ["-I", path.join(DIR, "fetch-model.py"), ...args], {
        cwd: tmp,
        env: { PATH: process.env.PATH, ...env },
        encoding: "utf8",
      });
    const SCRIPT = readFileSync(path.join(DIR, "fetch-model.py"), "utf8");

    it("the default model is pinned to a full commit and every file it loads has a sha256", () => {
      assert.match(SCRIPT, /^DEFAULT_REVISION = "[0-9a-f]{40}"$/m);
      for (const name of [
        "config.json",
        "preprocessor_config.json",
        "model.bin",
        "tokenizer.json",
        "README.md",
      ])
        assert.match(SCRIPT, new RegExp(`"${name.replace(".", "\\.")}": "[0-9a-f]{64}"`), name);
      assert.doesNotMatch(
        SCRIPT,
        /snapshot_download\((?![^)]*revision=)/,
        "every download names its revision",
      );
    });

    it(
      "another model without OCW_WHISPER_MODEL_REVISION is refused, before any download",
      needsPython,
      () => {
        const res = run({ OCW_WHISPER_MODEL: "Systran/faster-whisper-large-v3" });
        assert.equal(res.status, 2, res.stderr);
        assert.equal(res.stdout, "");
        assert.equal(res.stderr.trim().split("\n").length, 1, "one line on stderr");
        assert.match(res.stderr, /OCW_WHISPER_MODEL_REVISION/);
      },
    );

    it(
      "a revision that is not a full commit sha is refused (never a branch such as main)",
      needsPython,
      () => {
        for (const revision of ["main", "4df90f7", "v1.0"]) {
          const res = run({ OCW_WHISPER_MODEL_REVISION: revision });
          assert.equal(res.status, 2, `${revision}: ${res.stderr}`);
          assert.match(res.stderr, /40-character commit sha/);
        }
      },
    );

    it("--verify fails on a missing or altered file, naming it", needsPython, () => {
      const folder = mkdtempSync(path.join(tmp, "snapshot-"));
      const missing = run({}, ["--verify", folder]);
      assert.equal(missing.status, 1, missing.stderr);
      assert.match(missing.stderr, /missing README\.md/);
      for (const name of ["README.md", "config.json", "model.bin"])
        writeFileSync(path.join(folder, name), "x");
      const altered = run({}, ["--verify", folder]);
      assert.equal(altered.status, 1, altered.stderr);
      assert.match(altered.stderr, /checksum mismatch README\.md/);
    });

    it("whisper-model receives OCW_WHISPER_MODEL_REVISION, empty by default", needsDocker, () => {
      const cfg = config(REQUIRED, ["--profile", "whisper"]);
      assert.equal(cfg.services["whisper-model"].environment.OCW_WHISPER_MODEL_REVISION, "");
      const sha = "0123456789abcdef0123456789abcdef01234567";
      const pinned = config({ ...REQUIRED, OCW_WHISPER_MODEL_REVISION: sha }, ["--profile", "whisper"]);
      assert.equal(pinned.services["whisper-model"].environment.OCW_WHISPER_MODEL_REVISION, sha);
    });
  });

  describe("fetch-model.py applies the contracts' English-only rule (review IN-03)", () => {
    const cases = JSON.parse(readFileSync(path.join(DIR, "model-language-cases.json"), "utf8"));
    const check = (id) =>
      spawnSync("python3", ["-I", path.join(DIR, "fetch-model.py"), "--is-multilingual", id], {
        cwd: tmp,
        env: { PATH: process.env.PATH },
        encoding: "utf8",
      }).status;
    it("every English-only case is refused and every multilingual one accepted", needsPython, () => {
      for (const id of cases.englishOnly) assert.equal(check(id), 2, id);
      for (const id of cases.multilingual) assert.equal(check(id), 0, id);
    });
  });

  describe("fetch-model.py refuses English-only models", () => {
    for (const model of [
      "Systran/faster-whisper-large-v3.en",
      "Systran/faster-whisper-small.en",
      "Systran/faster-distil-whisper-large-v3",
      "nvidia/parakeet-tdt-0.6b-v2",
    ]) {
      it(model, needsPython, () => {
        const res = spawnSync("python3", ["-I", path.join(DIR, "fetch-model.py")], {
          cwd: tmp,
          env: { PATH: process.env.PATH, OCW_WHISPER_MODEL: model },
          encoding: "utf8",
        });
        assert.equal(res.status, 2, res.stderr);
        assert.equal(res.stdout, "");
        assert.equal(res.stderr.trim().split("\n").length, 1, "one line on stderr");
        assert.match(res.stderr, /multilingual/);
      });
    }
  });
});
