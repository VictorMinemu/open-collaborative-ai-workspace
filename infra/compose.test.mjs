// node --test infra/compose.test.mjs
//
// The compose contract Phase 7 builds on (FOUND-06, D-02, D-18), proven with `docker compose config` only (no
// container starts): a missing required secret fails interpolation naming it, the default service set is exactly the
// minimal profile, image tags follow OCW_IMAGE_TAG, api/web publish on OCW_PUBLISH_ADDRESS, and the api receives the
// proxy / telemetry / OpenBao pass-throughs (empty or false by default). Each optional profile (proxy,
// observability, vault) tests its own services in infra/<profile>/compose-*.test.mjs; this file never changes for them.
//
// Every call uses a temp env file, --project-directory the repo, an explicit `-p ocw-gate-config-<pid>` and a
// minimal environment (no inherited OCW_* / COMPOSE_* variables). The repository's .env is never read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnvText } from "../scripts/ocw/env-file.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = `ocw-gate-config-${process.pid}`;
const compose = readFileSync(path.join(ROOT, "compose.yaml"), "utf8");

/** Every variable compose.yaml requires (`:?` guard). */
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
const MINIMAL = ["api", "garage", "migrate", "openclaw", "postgres", "redis", "web"];
const PROFILE_FILES = [
  "infra/caddy/compose.yaml",
  "infra/observability/compose.yaml",
  "infra/openbao/compose.yaml",
];
const hasDocker = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;
const needsDocker = { skip: hasDocker ? false : "docker is not on PATH" };

let tmp;
let n = 0;
before(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "ocw-compose-contract-"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

/** `docker compose config` with exactly `vars` in a temp env file; returns the raw spawn result. */
function configRaw(vars, { files = ["compose.yaml"], args = [] } = {}) {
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
  return spawnSync(
    "docker",
    [
      "compose",
      "--project-directory",
      ROOT,
      "--env-file",
      envFile,
      "-p",
      PROJECT,
      ...files.flatMap((f) => ["-f", path.join(ROOT, f)]),
      ...args,
      "config",
      "--format",
      "json",
    ],
    { cwd: tmp, env, encoding: "utf8" },
  );
}

function config(vars, opts) {
  const res = configRaw(vars, opts);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

it("keeps both optional disclosure settings unset in a fresh setup so isolated overrides survive", () => {
  const template = readFileSync(path.join(ROOT, ".env.example"), "utf8");
  const defaults = parseEnvText(template);
  for (const key of ["OCW_INVENTORY_ENDPOINTS", "OCW_PUBLIC_FILE_ORIGIN"]) {
    assert.ok(template.includes(`# ${key}=`), key);
    assert.equal(defaults.has(key), false, key);
  }
});

describe("compose.yaml: reviewed inventory adapters", () => {
  it("keeps the lookup allowlist empty by default and passes it to the API alone", needsDocker, () => {
    const key = "OCW_INVENTORY_ENDPOINTS";
    const endpoints = "https://stock.example/mcp,https://inventory.example/warehouse/mcp";
    assert.equal(config(REQUIRED).services.api.environment[key], "");
    const rendered = config({ ...REQUIRED, [key]: endpoints });
    for (const [name, service] of Object.entries(rendered.services)) {
      assert.equal(service.environment?.[key], name === "api" ? endpoints : undefined, name);
    }
  });
});

describe("compose.yaml: isolated file delivery", () => {
  it(
    "leaves public links off by default and passes the exact isolated origins only as configured",
    needsDocker,
    () => {
      const key = "OCW_PUBLIC_FILE_ORIGIN";
      assert.equal(config(REQUIRED).services.api.environment[key], "");
      const origins = {
        OCW_FILE_PREVIEW_ORIGIN: "https://preview.files.example",
        OCW_APP_VIEWER_ORIGIN: "https://viewer.apps.example",
        OCW_APP_PUBLIC_ORIGIN: "https://public.apps.example",
        OCW_PUBLIC_FILE_ORIGIN: "https://files.download.example",
      };
      const rendered = config({ ...REQUIRED, ...origins });
      for (const [name, value] of Object.entries(origins))
        assert.equal(rendered.services.api.environment[name], value, name);
      assert.equal(rendered.services.web.environment[key], undefined);
      assert.equal(rendered.services.openclaw.environment[key], undefined);
    },
  );
});

describe("compose.yaml: required secrets fail fast (FOUND-06)", () => {
  for (const name of Object.keys(REQUIRED)) {
    it(`a missing ${name} fails interpolation naming it`, needsDocker, () => {
      const vars = { ...REQUIRED };
      delete vars[name];
      const res = configRaw(vars);
      assert.notEqual(res.status, 0, `config succeeded without ${name}`);
      assert.match(res.stderr, new RegExp(name));
    });
  }

  it("keeps every `:?` guard for the required variables", () => {
    for (const name of Object.keys(REQUIRED)) assert.match(compose, new RegExp(`\\$\\{${name}:\\?`), name);
  });
});

describe("compose.yaml: default service set is the minimal profile (D-02)", () => {
  it("is exactly postgres, redis, garage, migrate, api, web and the openclaw cell", needsDocker, () => {
    assert.deepEqual(Object.keys(config(REQUIRED).services).sort(), MINIMAL);
  });

  it("includes the proxy, observability and vault profile files, which exist", () => {
    assert.match(compose, /^include:$/m);
    for (const f of PROFILE_FILES) {
      assert.match(compose, new RegExp(`^ {2}- ${f.replaceAll(".", "\\.")}$`, "m"), f);
      assert.ok(existsSync(path.join(ROOT, f)), `${f} exists`);
    }
  });
});

describe("compose.yaml: isolation knobs (D-18)", () => {
  it(
    "OCW_IMAGE_TAG tags every built image, including the e2e fake model and profile-only images",
    needsDocker,
    () => {
      const cfg = config(
        { ...REQUIRED, OCW_IMAGE_TAG: "gate-x" },
        { files: ["compose.yaml", "compose.e2e.yaml"], args: ["--profile", "*"] },
      );
      const ours = Object.entries(cfg.services).filter(([, s]) => s.build || s.image?.startsWith("ocw-"));
      assert.ok(
        ours.length >= 6,
        `expected api, migrate, web, openclaw, mcp-sandbox, fake-model; got ${ours.length}`,
      );
      for (const [name, s] of ours) {
        assert.match(s.image, /^ocw-[a-z-]+:gate-x$/, name);
        assert.doesNotMatch(s.image, /:local$/, name);
      }
      assert.equal(cfg.services.api.image, cfg.services.migrate.image, "api and migrate share one image");
      assert.equal(cfg.services["fake-model"].image, "ocw-fake-model:gate-x");
    },
  );

  it("without OCW_IMAGE_TAG the images stay :local (unchanged default)", needsDocker, () => {
    const cfg = config(REQUIRED, { files: ["compose.yaml", "compose.e2e.yaml"] });
    assert.equal(cfg.services.api.image, "ocw-api:local");
    assert.equal(cfg.services.migrate.image, "ocw-api:local");
    assert.equal(cfg.services.web.image, "ocw-web:local");
    assert.equal(cfg.services.openclaw.image, "ocw-openclaw:local");
    assert.equal(cfg.services["fake-model"].image, "ocw-fake-model:local");
  });

  it("OCW_PUBLISH_ADDRESS binds the api and web ports; unset keeps every interface", needsDocker, () => {
    const pinned = config({
      ...REQUIRED,
      OCW_PUBLISH_ADDRESS: "127.0.0.1",
      OCW_API_PORT: "3401",
      OCW_WEB_PORT: "3400",
    });
    assert.equal(pinned.services.api.ports[0].host_ip, "127.0.0.1");
    assert.equal(pinned.services.api.ports[0].published, "3401");
    assert.equal(pinned.services.api.ports[0].target, 4000);
    assert.equal(pinned.services.web.ports[0].host_ip, "127.0.0.1");
    assert.equal(pinned.services.web.ports[0].published, "3400");
    assert.equal(pinned.services.web.ports[0].target, 3000);
    const dflt = config(REQUIRED);
    for (const svc of ["api", "web"]) {
      const p = dflt.services[svc].ports[0];
      assert.ok(p.host_ip === undefined || p.host_ip === "0.0.0.0", `${svc} host_ip ${p.host_ip}`);
    }
    assert.equal(dflt.services.api.ports[0].published, "4000");
    assert.equal(dflt.services.web.ports[0].published, "3000");
  });

  it("sends optional native notification signer references only to the API", needsDocker, () => {
    const refs = {
      OCW_NATIVE_APNS: JSON.stringify({ provider: "file", path: "/run/secrets/native-apns" }),
      OCW_NATIVE_FCM: JSON.stringify({ provider: "openbao", mount: "kv", path: "mobile", field: "fcm" }),
    };
    const off = config(REQUIRED).services;
    const configured = config({ ...REQUIRED, ...refs }).services;
    for (const [key, ref] of Object.entries(refs)) {
      assert.equal(off.api.environment[key], "", key);
      assert.equal(configured.api.environment[key], ref, key);
      for (const [name, service] of Object.entries(configured)) {
        if (name !== "api") assert.equal(service.environment?.[key], undefined, name);
      }
    }
  });

  it(
    "the api receives the proxy, telemetry and OpenBao pass-throughs, empty or false by default",
    needsDocker,
    () => {
      const api = config(REQUIRED).services.api.environment;
      assert.equal(api.OCW_TRUST_PROXY, "false");
      assert.equal(api.OTEL_EXPORTER_OTLP_ENDPOINT, "");
      assert.equal(api.OTEL_SERVICE_NAME, "ocw-api");
      for (const k of [
        "OCW_OPENBAO_ADDR",
        "OCW_OPENBAO_ROLE_ID",
        "OCW_OPENBAO_SECRET_ID",
        "OCW_OPENBAO_TOKEN",
      ]) {
        assert.equal(api[k], "", k);
      }
      const set = config({
        ...REQUIRED,
        OCW_TRUST_PROXY: "1",
        OCW_OTEL_ENDPOINT: "http://otel-collector:4318",
        OCW_OPENBAO_ADDR: "http://openbao:8200",
      }).services.api.environment;
      assert.equal(set.OCW_TRUST_PROXY, "1");
      assert.equal(set.OTEL_EXPORTER_OTLP_ENDPOINT, "http://otel-collector:4318");
      assert.equal(set.OCW_OPENBAO_ADDR, "http://openbao:8200");
    },
  );

  it(
    "the api passes OCW_JOBS_WORKER through, empty by default (the API reads empty as on; 07.6, ADR-0028)",
    needsDocker,
    () => {
      assert.equal(config(REQUIRED).services.api.environment.OCW_JOBS_WORKER, "");
      const off = config({ ...REQUIRED, OCW_JOBS_WORKER: "off" }).services.api.environment;
      assert.equal(off.OCW_JOBS_WORKER, "off");
    },
  );
});

describe("compose.yaml: the `sandbox` profile (07.8-24; D-01, D-11, D-12, principle 10)", () => {
  const SANDBOX_SERVICES = ["sandboxd", "sandbox-sbx-image", "sandbox-brw-image", "sandbox-egress-image"];
  const IMAGE_SERVICES = {
    "sandbox-sbx-image": "OCW_SANDBOX_SBX_IMAGE",
    "sandbox-brw-image": "OCW_SANDBOX_BRW_IMAGE",
    "sandbox-egress-image": "OCW_SANDBOX_EGRESS_IMAGE",
  };
  /** Every profile and the e2e override: the widest service set an install or a gate can run. */
  const everything = (vars = REQUIRED) =>
    config(vars, { files: ["compose.yaml", "compose.e2e.yaml"], args: ["--profile", "*"] });
  const withSandbox = (vars = REQUIRED) => config(vars, { args: ["--profile", "sandbox"] });
  const mountsSocket = (s) =>
    (s.volumes ?? []).some(
      (v) => String(v.source ?? v).includes("docker.sock") || String(v.target).includes("docker.sock"),
    );

  it(
    "sandboxd is the only service, in any profile, that mounts the Docker socket (T-07.8-24-01)",
    needsDocker,
    () => {
      const cfg = everything();
      const holders = Object.entries(cfg.services)
        .filter(([, s]) => mountsSocket(s))
        .map(([name]) => name);
      assert.deepEqual(holders, ["sandboxd"]);
      const sock = cfg.services.sandboxd.volumes.find((v) => String(v.target).includes("docker.sock"));
      assert.equal(sock.source, "/var/run/docker.sock");
      assert.equal(sock.target, "/var/run/docker.sock");
      assert.match(compose, /\/var\/run\/docker\.sock/);
      assert.equal(
        compose.split("\n").filter((l) => l.includes("/var/run/docker.sock")).length,
        1,
        "one line of compose.yaml names the socket: its mount",
      );
    },
  );

  it(
    "sandboxd: no port, read-only root, no capability, no-new-privileges, init, only `sandbox-control`",
    needsDocker,
    () => {
      const s = withSandbox().services.sandboxd;
      assert.equal(s.ports, undefined, "no published port");
      assert.equal(s.expose, undefined, "nothing exposed");
      assert.equal(s.read_only, true);
      assert.deepEqual(s.cap_drop, ["ALL"]);
      assert.equal(s.cap_add, undefined);
      assert.equal(s.privileged ?? false, false);
      assert.ok((s.security_opt ?? []).includes("no-new-privileges:true"));
      assert.equal(s.init, true);
      assert.ok(
        (s.tmpfs ?? []).some((t) => t.startsWith("/tmp")),
        "a tmpfs at /tmp",
      );
      assert.deepEqual(Object.keys(s.networks ?? {}), ["sandbox-control"]);
      assert.equal(s.image, "ocw-sandboxd:local");
      assert.equal(s.build.dockerfile, "infra/sandbox/sandboxd/Dockerfile");
    },
  );

  it(
    "`sandbox-control` is internal and its members are exactly api and sandboxd (T-07.8-24-05)",
    needsDocker,
    () => {
      for (const cfg of [everything(), withSandbox(), config(REQUIRED)]) {
        assert.equal(cfg.networks["sandbox-control"]?.internal, true);
        const members = Object.entries(cfg.services)
          .filter(([, s]) => Object.keys(s.networks ?? {}).includes("sandbox-control"))
          .map(([name]) => name)
          .sort();
        const expected = "sandboxd" in cfg.services ? ["api", "sandboxd"] : ["api"];
        assert.deepEqual(members, expected);
      }
    },
  );

  it("the openclaw cell carries no OCW_SANDBOX_* variable, with or without the profile", needsDocker, () => {
    const vars = { ...REQUIRED, OCW_SANDBOX_URL: "http://sandboxd:8090", OCW_SANDBOX_TOKEN: "t".repeat(48) };
    for (const cfg of [config(vars), withSandbox(vars), everything(vars)]) {
      const keys = Object.keys(cfg.services.openclaw.environment ?? {});
      assert.deepEqual(
        keys.filter((k) => k.startsWith("OCW_SANDBOX")),
        [],
      );
    }
  });

  it("the image-only services never start and build exactly the images sandboxd runs", needsDocker, () => {
    const cfg = withSandbox({ ...REQUIRED, OCW_IMAGE_TAG: "gate-x" });
    const env = cfg.services.sandboxd.environment;
    for (const [svc, variable] of Object.entries(IMAGE_SERVICES)) {
      const s = cfg.services[svc];
      assert.equal(s.scale, 0, `${svc} has scale 0`);
      assert.ok(s.build, `${svc} is built by compose`);
      assert.match(s.image, /^ocw-sandbox-(sbx|brw|egress):gate-x$/, svc);
      assert.equal(env[variable], s.image, `${variable} is ${svc}'s image`);
      assert.equal(s.networks, undefined, `${svc} joins no network`);
    }
    assert.equal(cfg.services.sandboxd.image, "ocw-sandboxd:gate-x");
  });

  it(
    "brw builds from the repository root with its Dockerfile, the shared engine's context (07.13 D-04, PD-02)",
    needsDocker,
    () => {
      const build = withSandbox().services["sandbox-brw-image"].build;
      assert.equal(path.resolve(build.context), path.resolve(ROOT), "context is the repository root");
      assert.equal(build.dockerfile, "infra/sandbox/browser/Dockerfile");
    },
  );

  it(
    "sandboxd's environment: namespace = project, registries, ClawHub equal to the API's, sweep, seccomp",
    needsDocker,
    () => {
      const env = withSandbox({ ...REQUIRED, OCW_SANDBOX_TOKEN: "t".repeat(48) }).services.sandboxd
        .environment;
      assert.equal(env.OCW_SANDBOX_TOKEN, "t".repeat(48));
      assert.equal(env.OCW_SANDBOX_NAMESPACE, PROJECT);
      assert.equal(env.OCW_SANDBOXD_HOST, "0.0.0.0");
      assert.equal(env.OCW_SANDBOXD_PORT, "8090");
      assert.equal(env.OCW_SANDBOX_RUNTIME, "auto");
      assert.equal(env.OCW_SANDBOX_BRW_SECCOMP, "/app/brw-seccomp.json");
      assert.equal(env.OCW_SANDBOXD_SWEEP_MS, "60000");
      assert.equal(env.OCW_SANDBOX_NPM_REGISTRY, "https://registry.npmjs.org/");
      assert.equal(env.OCW_SANDBOX_PYPI_INDEX, "https://pypi.org/simple/");
      assert.equal(env.OCW_SANDBOX_REGISTRIES, "");
      assert.equal(env.DOCKER_SOCKET, undefined, "the image's default socket path, the mounted one");
      // No value sandboxd would refuse: every variable it parses is set or has a default (an empty string is not unset).
      for (const k of ["OCW_SANDBOX_SBX_IMAGE", "OCW_SANDBOX_BRW_IMAGE", "OCW_SANDBOX_EGRESS_IMAGE"])
        assert.ok(env[k], k);

      const set = withSandbox({
        ...REQUIRED,
        OCW_CLAWHUB_URL: "http://clawhub.internal:8080",
        OCW_SANDBOX_RUNTIME: "runsc",
        OCW_SANDBOX_NAMESPACE: "ocw-prod",
        OCW_SANDBOXD_SWEEP_MS: "5000",
        OCW_SANDBOX_NPM_REGISTRY: "https://npm.internal/",
        OCW_SANDBOX_PYPI_INDEX: "https://pypi.internal/simple/",
        OCW_SANDBOX_REGISTRIES: "npm.internal,pypi.internal",
      }).services;
      assert.equal(set.sandboxd.environment.OCW_CLAWHUB_URL, set.api.environment.OCW_CLAWHUB_URL);
      assert.equal(set.sandboxd.environment.OCW_CLAWHUB_URL, "http://clawhub.internal:8080");
      assert.equal(set.sandboxd.environment.OCW_SANDBOX_RUNTIME, "runsc");
      assert.equal(set.sandboxd.environment.OCW_SANDBOX_NAMESPACE, "ocw-prod");
      assert.equal(set.sandboxd.environment.OCW_SANDBOXD_SWEEP_MS, "5000");
      assert.equal(set.sandboxd.environment.OCW_SANDBOX_NPM_REGISTRY, "https://npm.internal/");
      assert.equal(set.sandboxd.environment.OCW_SANDBOX_PYPI_INDEX, "https://pypi.internal/simple/");
      assert.equal(set.sandboxd.environment.OCW_SANDBOX_REGISTRIES, "npm.internal,pypi.internal");
    },
  );

  it(
    "without the profile: no sandbox service, the api's sandboxd URL is empty; the API takes URL and token from .env",
    needsDocker,
    () => {
      const cfg = config(REQUIRED);
      for (const s of SANDBOX_SERVICES) assert.equal(cfg.services[s], undefined, s);
      assert.equal(cfg.services.api.environment.OCW_SANDBOX_URL, "");
      assert.equal(cfg.services.api.environment.OCW_SANDBOX_TOKEN, "");
      const set = config({
        ...REQUIRED,
        OCW_SANDBOX_URL: "http://sandboxd:8090",
        OCW_SANDBOX_TOKEN: "t".repeat(48),
      });
      assert.equal(set.services.api.environment.OCW_SANDBOX_URL, "http://sandboxd:8090");
      assert.equal(set.services.api.environment.OCW_SANDBOX_TOKEN, "t".repeat(48));
      assert.doesNotMatch(
        compose,
        /\$\{OCW_SANDBOX_TOKEN:\?/,
        "no guard: compose interpolates inactive profiles too",
      );
    },
  );
});

describe("07.28 search infrastructure", () => {
  const image =
    "ghcr.io/huggingface/text-embeddings-inference:cpu-1.10.1@sha256:65757d88b73e0a897d63716e4069116e90789b3dd7524dab420133f175e3718f";
  const arm =
    "ghcr.io/huggingface/text-embeddings-inference:cpu-arm64-1.10.1@sha256:87deff984691099dd5339bfb9dea0da0cd70536915fd4b7369cc6fdf01163f81";
  const models = {
    embeddings: ["intfloat/multilingual-e5-small", "614241f622f53c4eeff9890bdc4f31cfecc418b3"],
    reranker: ["cross-encoder/mmarco-mMiniLMv2-L12-H384-v1", "1427fd652930e4ba29e8149678df786c240d8825"],
  };
  const read = (file) => readFileSync(path.join(ROOT, file), "utf8");
  const ml = { args: ["--profile", "ml"] };

  it(
    "postgres uses the pgvector trixie digest and keeps the PostgreSQL 18 data directory",
    needsDocker,
    () => {
      const pg = config(REQUIRED).services.postgres;
      assert.equal(
        pg.image,
        "pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa",
      );
      for (const file of [
        "packages/db/src/testing.ts",
        "packages/db/scripts/upgrade-baseline.mjs",
        "scripts/gate/lib.mjs",
      ]) {
        assert.ok(read(file).includes(pg.image), file);
      }
      assert.ok(pg.volumes.some((v) => v.source === "pgdata" && v.target === "/var/lib/postgresql"));
      // A full restore replaces all workspace schemas, including the jobs schema, on one server.
      assert.deepEqual(pg.command, ["postgres", "-c", "max_locks_per_transaction=256"]);
    },
  );

  it(
    "embeddings and reranker exist only under profile ml with a private port and pinned image and models",
    needsDocker,
    () => {
      const off = config(REQUIRED);
      const on = config(REQUIRED, ml);
      const override = config({ ...REQUIRED, OCW_TEI_IMAGE: arm, OCW_TEI_MEMORY_LIMIT: "6g" }, ml);
      assert.ok(compose.includes(`\${OCW_TEI_IMAGE:-${image}}`));
      assert.ok(read(".env.example").includes(arm));
      for (const [name, [id, sha]] of Object.entries(models)) {
        assert.ok(!(name in off.services));
        const service = on.services[name];
        assert.deepEqual(service.profiles, ["ml"]);
        assert.equal(service.image, image);
        assert.equal(override.services[name].image, arm);
        assert.equal(Number(override.services[name].mem_limit), 6 * 1024 ** 3);
        assert.equal(Number(service.mem_limit), 3 * 1024 ** 3);
        assert.deepEqual(service.ports ?? [], []);
        assert.deepEqual(service.command, [
          "--model-id",
          id,
          "--revision",
          sha,
          "--max-client-batch-size",
          "32",
          "--tokenization-workers",
          "2",
        ]);
        assert.ok(service.volumes.some((v) => v.source === "ml-models" && v.target === "/data"));
        assert.ok(service.healthcheck.test.some((arg) => arg.endsWith("/health")));
        assert.deepEqual(Object.keys(service.networks), ["ml"]);
      }
      assert.deepEqual(
        Object.entries(on.services)
          .filter(([, s]) => s.networks?.ml !== undefined)
          .map(([k]) => k)
          .sort(),
        ["api", "embeddings", "reranker"],
      );
    },
  );
  it(
    "leaves inference off without URLs and passes the operator's search settings to the API only",
    needsDocker,
    () => {
      const api = config(REQUIRED).services.api.environment;
      assert.equal(api.OCW_WEB_RESEARCH, "on");
      assert.equal(api.OCW_WEB_DIRECT_SOURCES, "on");
      assert.equal(api.OCW_EMBEDDINGS_URL, "");
      assert.equal(api.OCW_RERANKER_URL, "");
      assert.equal(api.OCW_EMBEDDINGS_MODEL, models.embeddings[0]);
      assert.equal(api.OCW_RERANKER_MODEL, models.reranker[0]);
      const settings = {
        OCW_WEB_RESEARCH: "off",
        OCW_WEB_DIRECT_SOURCES: "off",
        OCW_EMBEDDINGS_URL: "http://embeddings:80",
        OCW_RERANKER_URL: "http://reranker:80",
        OCW_EMBEDDINGS_MODEL: "org/e",
        OCW_RERANKER_MODEL: "org/r",
        OCW_AI_SEARXNG_URL: "http://searxng:8080",
      };
      const { services } = config(
        { ...REQUIRED, ...settings, OCW_WEB_TEST_ORIGINS: "fake", OCW_WEB_TEST_HTTP_HOSTS: "fake" },
        ml,
      );
      for (const [key, value] of Object.entries(settings)) {
        assert.equal(services.api.environment[key], value);
        assert.equal(services.openclaw.environment[key], undefined);
      }
      for (const key of ["OCW_WEB_TEST_ORIGINS", "OCW_WEB_TEST_HTTP_HOSTS"])
        assert.equal(services.api.environment[key], undefined);
      assert.equal(services.embeddings.command[1], "org/e");
      assert.equal(services.reranker.command[1], "org/r");
    },
  );
  it("SearXNG enables bing, yandex, duckduckgo, mwmbl, yep, marginalia and wikipedia with JSON output", () => {
    const settings = read("infra/searxng/settings.yml");
    assert.match(settings, /^ {4}- json$/m);
    for (const name of ["bing", "yandex", "duckduckgo", "mwmbl", "yep", "marginalia", "wikipedia"]) {
      assert.ok(settings.includes(`  - name: ${name}\n    disabled: false`), name);
    }
  });
});

it(
  "passes optional mini app origins through at runtime with public access off by default",
  needsDocker,
  () => {
    for (const vars of [
      {},
      {
        OCW_APP_VIEWER_ORIGIN: "https://viewer.test",
        OCW_APP_PUBLIC_ORIGIN: "https://public.test",
        OCW_APP_PUBLIC_ENABLED: "on",
        OCW_S3_PUBLIC_URL: "https://store.test",
      },
    ]) {
      const services = config({ ...REQUIRED, ...vars }).services;
      for (const service of ["api", "web"]) {
        const env = services[service].environment;
        assert.equal(env.OCW_APP_VIEWER_ORIGIN, vars.OCW_APP_VIEWER_ORIGIN ?? "");
        assert.equal(env.OCW_APP_PUBLIC_ORIGIN, vars.OCW_APP_PUBLIC_ORIGIN ?? "");
        assert.equal(env.OCW_S3_PUBLIC_URL, vars.OCW_S3_PUBLIC_URL ?? "http://localhost:3900");
      }
      assert.equal(services.api.environment.OCW_APP_PUBLIC_ENABLED, vars.OCW_APP_PUBLIC_ENABLED ?? "off");
      assert.equal(services.web.environment.OCW_APP_PUBLIC_ENABLED, undefined);
    }
  },
);
