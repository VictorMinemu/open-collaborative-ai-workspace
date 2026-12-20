// node --test scripts/gate/compose-gate.test.mjs
//
// `pnpm gate:compose` stage selection (no Docker): the default run, --steps subsets in canonical order, the profile
// flags appending their stages (--with-sandbox after compose and Playwright), and unknown names refused before anything starts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { checkRuntimeDist, DEFAULT_STAGES, STAGES, selectStages, stackOptions } from "./compose-gate.mjs";

describe("selectStages", () => {
  it("runs compose, playwright, proxy, schema-refusal and backup by default", () => {
    assert.deepEqual(selectStages(), ["compose", "playwright", "proxy", "schema-refusal", "backup"]);
    assert.deepEqual(selectStages(), DEFAULT_STAGES);
  });

  it("--with-observability and --with-vault add their stages after the default ones", () => {
    assert.deepEqual(
      selectStages({ withObservability: true, withVault: true }),
      STAGES.filter((s) => s !== "sandbox"),
    );
    assert.deepEqual(selectStages({ withVault: true }).slice(-2), ["vault", "vault-backup"]);
  });

  it("--steps picks a subset and always runs it in canonical order", () => {
    assert.deepEqual(selectStages({ steps: "playwright" }), ["playwright"]);
    assert.deepEqual(selectStages({ steps: "backup, proxy,compose" }), ["compose", "proxy", "backup"]);
    assert.deepEqual(selectStages({ steps: "playwright", withVault: true }), [
      "playwright",
      "vault",
      "vault-backup",
    ]);
  });

  it("--with-sandbox adds the sandbox stage after compose and Playwright's first-run setup (07.8-24)", () => {
    assert.deepEqual(selectStages({ withSandbox: true }), [
      "compose",
      "playwright",
      "sandbox",
      "proxy",
      "schema-refusal",
      "backup",
    ]);
    assert.deepEqual(selectStages({ steps: "compose,sandbox", withSandbox: true }), ["compose", "sandbox"]);
    assert.deepEqual(selectStages({ steps: "compose", withSandbox: true }), ["compose", "sandbox"]);
    assert.deepEqual(selectStages({ withObservability: true, withVault: true, withSandbox: true }), STAGES);
    assert.ok(!selectStages().includes("sandbox"), "not in the default run");
  });

  it("the sandbox stage needs the sandbox profile: --steps sandbox without --with-sandbox is refused", () => {
    assert.throws(() => selectStages({ steps: "compose,sandbox" }), /--with-sandbox/);
  });

  it("the stack runs the sandbox profile (and the broker URL) only with --with-sandbox", () => {
    assert.deepEqual(stackOptions({ withSandbox: false }), { profiles: [], extra: {} });
    assert.deepEqual(stackOptions({ withSandbox: true }), {
      profiles: ["sandbox"],
      extra: { OCW_SANDBOX_URL: "http://sandboxd:8090" },
    });
  });

  it("refuses an unknown stage name", () => {
    assert.throws(() => selectStages({ steps: "playwright,scenario-c" }), /unknown stage.*scenario-c/);
  });
});

describe("checkRuntimeDist (07.12-06)", () => {
  const bundle = Buffer.from('console.log("ocw-runtime");\n');
  const sha = createHash("sha256").update(bundle).digest("hex");
  /** A fake fetch over a route → [status, body] table; records the URLs asked for. */
  const fakeFetch =
    (table, asked = []) =>
    async (url) => {
      asked.push(url);
      const route = url.replace(/^.*\/api\/v1\/runtime\//, "");
      const [status, body] = table[route] ?? [404, "{}"];
      return new Response(body, { status });
    };
  const good = () => ({
    version: [200, JSON.stringify({ version: "0.1.0", sha256: sha })],
    "bundle.sha256": [200, `${sha}  ocw-runtime.mjs\n`],
    bundle: [200, bundle],
    "install.sh": [200, "#!/bin/sh\nset -eu\n"],
  });

  it("passes when the four routes agree, with only the version and a sha prefix in its details", async () => {
    const asked = [];
    const res = await checkRuntimeDist("http://127.0.0.1:3400", { fetchImpl: fakeFetch(good(), asked) });
    assert.deepEqual(res, { ok: true, version: "0.1.0", sha: sha.slice(0, 12), commit: null });
    assert.deepEqual(asked, [
      "http://127.0.0.1:3400/api/v1/runtime/version",
      "http://127.0.0.1:3400/api/v1/runtime/bundle.sha256",
      "http://127.0.0.1:3400/api/v1/runtime/bundle",
      "http://127.0.0.1:3400/api/v1/runtime/install.sh",
    ]);
  });

  it("fails on a missing dist, a bundle that does not hash, a wrong checksum line or a non-sh script", async () => {
    const cases = [
      { version: [404, '{"error":{"code":"runtime_unavailable"}}'] },
      { bundle: [200, Buffer.from("tampered")] },
      { "bundle.sha256": [200, `${"0".repeat(64)}  ocw-runtime.mjs\n`] },
      { "install.sh": [200, "<html>"] },
    ];
    for (const override of cases) {
      const res = await checkRuntimeDist("http://x", { fetchImpl: fakeFetch({ ...good(), ...override }) });
      assert.equal(res.ok, false, JSON.stringify(override).slice(0, 40));
    }
  });

  it("names the AGPL source: the manifest's source.commit must be the commit the gate built (07.12-11)", async () => {
    const built = "a".repeat(40);
    const withCommit = (commit) => ({
      ...good(),
      version: [
        200,
        JSON.stringify({ version: "0.1.0", sha256: sha, source: { repository: "https://x", commit } }),
      ],
    });
    const same = await checkRuntimeDist("http://x", {
      fetchImpl: fakeFetch(withCommit(built)),
      sourceCommit: built,
    });
    assert.deepEqual(same, { ok: true, version: "0.1.0", sha: sha.slice(0, 12), commit: built.slice(0, 12) });
    for (const commit of [null, "b".repeat(40)]) {
      const res = await checkRuntimeDist("http://x", {
        fetchImpl: fakeFetch(withCommit(commit)),
        sourceCommit: built,
      });
      assert.equal(res.ok, false, String(commit));
      assert.match(res.reason, /source\.commit/);
    }
    // A dirty tree has no commit that is its source: nothing is required then.
    const dirty = await checkRuntimeDist("http://x", {
      fetchImpl: fakeFetch(withCommit(null)),
      sourceCommit: "",
    });
    assert.equal(dirty.ok, true);
  });

  it("compose passes OCW_SOURCE_COMMIT to the api image build (07.12-11)", () => {
    const compose = readFileSync(new URL("../../compose.yaml", import.meta.url), "utf8");
    const migrate = compose.slice(compose.indexOf("\n  migrate:"), compose.indexOf("\n  api:"));
    assert.match(migrate, /dockerfile: apps\/api\/Dockerfile/);
    assert.match(migrate, /args:\n\s+OCW_SOURCE_COMMIT: \$\{OCW_SOURCE_COMMIT:-\}/);
  });
});

const identity = { profile: "compose", run: "1".repeat(32), build: "a".repeat(64), revision: "b".repeat(64) };
function syntheticReport() {
  const tests = [];
  for (const projectName of ["setup", "desktop", "mobile"]) {
    const cases = projectName === "setup" ? ["setup"] : ["consult", "automations", "A", "B"];
    if (projectName === "desktop") cases.push("attachments");
    for (const caseId of cases)
      tests.push({
        projectName,
        caseId,
        status: "expected",
        attempt: 1,
        ms: 1,
        steps: 2,
        ...(caseId === "B" ? { markers: ["B5", "return"] } : {}),
      });
  }
  return {
    ...identity,
    first: null,
    setup: 1,
    cleanup: 1,
    stats: { expected: tests.length, unexpected: 0, flaky: 0, skipped: 0, duration: 22 },
    suites: [{ specs: [{ tests }] }],
  };
}

describe("protected Compose evidence", () => {
  it("counts the unchanged setup, attachment and ordinary cases plus A and extended B on both widths", async () => {
    const { artifactSummary } = await import("./compose-gate.mjs");
    const { projects, stats } = artifactSummary(syntheticReport(), identity);
    assert.equal(stats.expected, 10);
    assert.deepEqual(Object.keys(projects), ["setup", "desktop", "mobile"]);
    assert.equal(projects.setup.expected, 1);
    assert.equal(projects.desktop.expected, 5);
    assert.equal(projects.mobile.expected, 4);
  });
  it("rejects missing, mixed, duplicate, retried, empty or unsuccessful checks even with green totals", async () => {
    const { artifactSummary } = await import("./compose-gate.mjs");
    const reject = (modify) => {
      const report = syntheticReport();
      modify(report, report.suites[0].specs[0].tests);
      assert.throws(() => artifactSummary(report, identity), /Incomplete artifact report/);
    };
    for (const key of ["run", "revision", "build", "profile", "cleanup", "setup", "first", "stats", "suites"])
      reject((r) => delete r[key]);
    for (const index of syntheticReport().suites[0].specs[0].tests.keys()) {
      reject((r, tests) => {
        tests.splice(index, 1);
        r.stats.expected--;
      });
      reject((r, tests) => {
        tests.push(tests[index]);
        r.stats.expected++;
      });
    }
    for (const name of ["setup", "desktop", "mobile"])
      reject((r, tests) => {
        tests.splice(0, tests.length, ...tests.filter((t) => t.projectName !== name));
        r.stats.expected = tests.length;
      });
    for (const project of ["desktop", "mobile"])
      for (const marker of ["B5", "return"])
        reject((_r, tests) => {
          const t = tests.find((row) => row.projectName === project && row.caseId === "B");
          t.markers = t.markers.filter((m) => m !== marker);
        });
    for (const status of ["skipped", "unexpected", "flaky"]) {
      reject((r) => (r.stats[status] = 1));
      reject((_r, tests) => (tests[1].status = status));
    }
    for (const field of ["attempt", "steps", "ms", "projectName", "caseId"])
      reject((_r, tests) => (tests[1][field] = "1"));
    reject((_r, tests) => (tests[1].attempt = 2));
    reject((_r, tests) => (tests[1].steps = 0));
    reject((_r, tests) => (tests[1].url = "private-value"));
    reject((r) => (r.stats.expected = 0));
    reject((r) => (r.stats.duration = NaN));
    reject((r) => (r.cleanup = 0));
    reject((r) => (r.first = { code: 2 }));
    reject((r) => (r.run = "2".repeat(32)));
  });
});

describe("isolated Garage TLS", () => {
  it("holds only the selected successful candidate read before sending headers", async (t) => {
    const { startArtifactTls } = await import("./artifact-tls.mjs");
    const home = mkdtempSync(join(realpathSync(tmpdir()), "ocw-art-hold-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const candidate = "/ocw-attachments/session-artifacts/candidate/00000000-0000-4000-8000-000000000001";
    const garage = createServer((req, res) => {
      req.resume();
      if (req.url === "/ocw-attachments/" || req.url === `${candidate}?denied`) res.writeHead(403).end();
      else res.writeHead(200).end("encrypted fixture");
    });
    garage.listen(0, "127.0.0.1");
    await once(garage, "listening");
    t.after(() => garage.close());
    const tls = await startArtifactTls({ upstream: `http://127.0.0.1:${garage.address().port}`, root: home });
    t.after(() => tls.close());
    let headers = 0;
    const read = (path, method = "GET") =>
      new Promise((resolve, reject) => {
        const req = request(tls.origin, { agent: false, path, ca: tls.ca, method }, (res) => {
          headers++;
          let body = "";
          res.on("data", (data) => {
            body += data;
          });
          res.on("error", reject);
          res.on("end", () => resolve([res.statusCode, body]));
        });
        req.on("error", reject);
        req.end();
      });
    const control = join(home, "read-pause");
    mkdirSync(control, { mode: 0o700 });
    writeFileSync(join(control, "2"), "", { flag: "wx", mode: 0o600 });
    assert.deepEqual(await read(candidate, "HEAD"), [200, ""]);
    assert.deepEqual(await read(`${candidate}?denied`), [403, ""]);
    assert.deepEqual(await read("/ocw-attachments/session-artifacts/other"), [200, "encrypted fixture"]);
    assert.deepEqual(readdirSync(control), ["2"]);
    assert.deepEqual(await read(`${candidate}?part=1`), [200, "encrypted fixture"]);
    assert.deepEqual(readdirSync(control), ["1"]);
    const pending = read(`${candidate}?part=2`);
    try {
      await t.waitFor(() => assert.ok(existsSync(join(control, "held"))), { timeout: 3000 });
      assert.equal(headers, 4);
      assert.deepEqual(await read("/ocw-attachments/unrelated"), [200, "encrypted fixture"]);
      assert.equal(headers, 5);
    } finally {
      if (existsSync(join(control, "held"))) renameSync(join(control, "held"), join(control, "resume"));
    }
    assert.deepEqual(await pending, [200, "encrypted fixture"]);
    assert.deepEqual(readdirSync(control), ["done"]);
    renameSync(join(control, "done"), join(control, "1"));
    const interrupted = assert.rejects(read(candidate), { code: "ECONNRESET" });
    await t.waitFor(() => assert.ok(existsSync(join(control, "held"))), { timeout: 3000 });
    // Simulate the callback throwing after revocation. No response may escape.
    rmSync(control, { recursive: true });
    await interrupted;
    assert.equal(headers, 6);
    assert.deepEqual(await read(candidate), [200, "encrypted fixture"]);
  });
  it("checks trust and readiness, preserving the signed Host and raw path only on the owned loopback proxy", async (t) => {
    const { startArtifactTls, verifyArtifactTls } = await import("./artifact-tls.mjs");
    const home = mkdtempSync(join(realpathSync(tmpdir()), "ocw-art-tls-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const seen = [];
    const garage = createServer((req, res) => {
      seen.push([req.method, req.headers.host, req.url]);
      req.resume();
      res.writeHead(req.method === "GET" ? 403 : 204).end();
    });
    garage.listen(0, "127.0.0.1");
    await once(garage, "listening");
    t.after(() => garage.close());
    const upstream = `http://127.0.0.1:${garage.address().port}`;
    const tls = await startArtifactTls({ upstream, root: home });
    t.after(() => tls.close());
    const { port, host } = new URL(tls.origin);
    const path = "/ocw-attachments/opaque%2Bfile?X-Amz-SignedHeaders=host&partNumber=1";
    const put = (headers = {}) =>
      new Promise((resolve, reject) => {
        const req = request(tls.origin, { agent: false, path, method: "PUT", ca: tls.ca, headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end("fixture bytes");
      });
    assert.equal(await put(), 204);
    assert.deepEqual(seen.at(-1), ["PUT", host, path]);
    assert.match(await verifyArtifactTls(tls.origin, tls.ca), /^[A-Za-z0-9+/]{43}=$/);
    await assert.rejects(verifyArtifactTls(tls.origin, "not-the-CA"));
    await assert.rejects(verifyArtifactTls(upstream, tls.ca));
    await assert.rejects(verifyArtifactTls("https://example.test:4242", tls.ca));
    const before = seen.length;
    await assert.rejects(put({ host: "other.test" }), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    assert.equal(await put({ host: "127.0.0.1:1" }), 403);
    assert.equal(await put({ "x-amz-server-side-encryption-customer-key": "synthetic" }), 403);
    assert.equal(seen.length, before);
    await assert.rejects(startArtifactTls({ upstream, root: home, port: Number(port) }));
    assert.equal(await put(), 204);
    assert.equal(
      readdirSync(home).some((name) => name.includes("key")),
      false,
    );
    await tls.close();
    assert.deepEqual(readdirSync(home), []);
    await assert.rejects(verifyArtifactTls(tls.origin, tls.ca));
    await assert.rejects(startArtifactTls({ upstream, root: home, port: garage.address().port }));
    assert.deepEqual(readdirSync(home), []);
    await assert.rejects(startArtifactTls({ upstream: "http://example.test:4288", root: home }));
  });
  it("never publishes a receipt if the selected storage service is not ready", async (t) => {
    const { startArtifactTls } = await import("./artifact-tls.mjs");
    const home = mkdtempSync(join(realpathSync(tmpdir()), "ocw-art-unready-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const server = createServer((_, res) => res.writeHead(503).end());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    await assert.rejects(
      startArtifactTls({ upstream: `http://127.0.0.1:${server.address().port}`, root: home }),
    );
    assert.deepEqual(readdirSync(home), []);
    assert.equal(existsSync(join(home, "proof", "web.json")), false);
  });
  it("rejects direct or unsafe selection before reaching a stack or a setup file", () => {
    for (const [args, flag] of [
      [["work-zone-artifacts.spec.ts"], undefined],
      [["chat-work-zone.spec.ts"], undefined],
      [["--grep=B5"], undefined],
      [["--cmd", "echo forbidden"], "1"],
      [["--cmd", "playwright test work-zone-artifacts.spec.ts"], undefined],
      [["--reporter=list"], "1"],
      [["--trace=on"], "1"],
      [["--keep-db"], "1"],
      [["--sandbox"], "1"],
      [[], "true"],
    ]) {
      const result = spawnSync("bash", ["scripts/e2e-isolated.sh", ...args], {
        env: {
          PATH: process.env.PATH,
          ...(flag ? { OCW_ART_PROOF: flag } : {}),
          OCW_E2E_ENV_FILE: "/missing/fixture",
        },
        encoding: "utf8",
        timeout: 8000,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr + result.stdout, /artifact/i);
      assert.doesNotMatch(result.stderr + result.stdout, /missing|forbidden/);
    }
  });
});

it("accepts only isolated setup-generated data and binds every proof value to its run", async (t) => {
  const { webSettings, artifactBrowserEnv, artifactObserverDb } = await import("./artifact-tls.mjs");
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ocw-gate-artifact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const init = spawnSync(
    process.execPath,
    ["scripts/setup-env.mjs", "--dir", dir, "--ports", "62", "--project", "ocw-art-local123"],
    { stdio: "ignore" },
  );
  assert.equal(init.status, 0);
  const env = {
    OCW_E2E_ENV_FILE: join(dir, ".env"),
    PRIVATE_RUN_DIR: join(dir, "proof-run"),
    OCW_ART_PROOF: "1",
  };
  const settings = webSettings(env);
  assert.equal(settings.STORAGE_PROJECT, "ocw-art-local123-storage");
  assert.equal(settings.API_PORT, "6210");
  assert.equal(settings.WEB_PORT, "6211");
  assert.equal(settings.STORAGE_PORT, "6213");
  const isolated = (raw) => {
    const url = new URL(raw);
    url.pathname = "/ocw_e2e";
    return url.href;
  };
  const runner = {
    ...env,
    ...settings,
    OCW_E2E_API_URL: "http://127.0.0.1:6210",
    DATABASE_URL: isolated(settings.DATABASE_URL),
    MIGRATE_SUPERUSER_URL: isolated(settings.MIGRATE_SUPERUSER_URL),
  };
  assert.ok(artifactObserverDb(runner) === runner.MIGRATE_SUPERUSER_URL);
  for (const override of [
    { COMPOSE_PROJECT_NAME: "ocw-art-other123" },
    { OCW_E2E_API_URL: "http://127.0.0.1:6310" },
    { OCW_ART_PROOF: undefined },
    { DATABASE_URL: settings.DATABASE_URL },
    { MIGRATE_SUPERUSER_URL: settings.MIGRATE_SUPERUSER_URL },
    { MIGRATE_SUPERUSER_URL: runner.MIGRATE_SUPERUSER_URL.replace(":6202", ":6302") },
    { MIGRATE_SUPERUSER_URL: `${runner.MIGRATE_SUPERUSER_URL}?host=elsewhere` },
  ])
    assert.throws(() => artifactObserverDb({ ...runner, ...override }));
  const child = artifactBrowserEnv({
    ...runner,
    ACCOUNT: "NO",
    OCW_OTHER: "NO",
    OCW_MODEL_PROVIDER: "other",
  });
  for (const name of [
    "DATABASE_URL",
    "MIGRATE_SUPERUSER_URL",
    "OCW_E2E_ENV_FILE",
    "POSTGRES_PASSWORD",
    "ACCOUNT",
    "OCW_OTHER",
    "OCW_MODEL_PROVIDER",
    "OCW_ENCRYPTION_KEY",
  ])
    assert.equal(child[name], undefined);
  for (const key of ["OCW_ART_PROOF", "OCW_SETUP_TOKEN", "OCW_CELL_TOKEN", "PRIVATE_RUN_DIR"])
    assert.ok(child[key]);
  for (const override of [
    { OCW_E2E_API_HOST: "0.0.0.0" },
    { OCW_E2E_STORAGE_PROJECT: "demo" },
    { OCW_E2E_API_PORT: "4000" },
    { COMPOSE_FILE: "foo" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { OCW_S3_PUBLIC_URL: "http://127.0.0.1:1234" },
  ])
    assert.throws(() => webSettings({ ...env, ...override }));
});

it("keeps ordinary gate options unchanged and rejects private partial stacks before any side effects", async () => {
  const { artifactGate } = await import("./compose-gate.mjs");
  const env = { OCW_ART_PROOF: "1", PRIVATE_RUN_DIR: "/synthetic/only" };
  assert.equal(artifactGate({ keep: true }, {}), false);
  assert.equal(artifactGate({}, env), true);
  assert.equal(artifactGate({ steps: "compose,playwright,proxy" }, env), true);
  for (const patch of [
    { steps: "compose" },
    { steps: "proxy,playwright" },
    { keep: true },
    { attach: "env" },
    { down: "env" },
    { "with-vault": true },
  ]) {
    assert.throws(() => artifactGate(patch, env));
  }
  for (const patch of [
    { PRIVATE_RUN_DIR: undefined },
    { OCW_ART_PROOF: "0" },
    { OCW_ART_PROOF: "" },
    { NODE_EXTRA_CA_CERTS: "override" },
    { OCW_E2E_SCREENSHOT_DIR: "" },
    { OCW_E2E_ADMIN_EMAIL: "external@example.test" },
    { OCW_S3_PUBLIC_URL: "http://127.0.0.1:2300" },
  ]) {
    assert.throws(() => artifactGate({}, { ...env, ...patch }));
  }
});
it("runs the Compose profile without a browser and consumes its real report inside the TLS lease", async (t) => {
  const { artifactSummary } = await import("./compose-gate.mjs");
  const { startArtifactTls, withArtifactProof } = await import("./artifact-tls.mjs");
  const { claimArtifactRun, assertArtifactProof } = await import("../../e2e/support/artifact-proof.ts");
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ocw-art-inventory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const garage = createServer((_, res) => res.writeHead(403).end());
  garage.listen(0, "127.0.0.1");
  await once(garage, "listening");
  t.after(() => garage.close());
  const tls = await startArtifactTls({ root: dir, upstream: `http://127.0.0.1:${garage.address().port}` });
  t.after(() => tls.close());
  const root = join(dir, "proof-root");
  claimArtifactRun(root);
  const config = "e2e/playwright.compose.config.ts";
  mkdirSync(join(dir, "e2e", "tests"), { recursive: true });
  mkdirSync(join(dir, "e2e", "compose"));
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, config), `export {default} from ${JSON.stringify(resolve(config))}`);
  for (const name of [
    "tests/setup",
    "tests/attachments-api",
    "compose/agent-consult",
    "compose/automations",
    "compose/scenario-a",
    "compose/scenario-b",
    "compose/unreviewed",
  ]) {
    const action =
      name === "compose/scenario-b"
        ? 'info.annotations.push({ type:"artifact-case",description:"B5" },{ type:"artifact-case",description:"return" });'
        : "";
    writeFileSync(
      join(dir, "e2e", `${name}.spec.ts`),
      `import { test,expect } from "@playwright/test";
      test("private_fixture_canary",async ({},info)=>{console.log("private_fixture_canary"); ${action} expect(true).toBe(true);});`,
    );
  }
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    PRIVATE_RUN_DIR: root,
    OCW_ART_PROOF: "1",
    OCW_SETUP_TOKEN: "a".repeat(32),
    OCW_E2E_ADMIN_EMAIL: "admin@ocw.test",
    OCW_E2E_ADMIN_PASSWORD: "synthetic-only",
    OCW_S3_PUBLIC_URL: tls.origin,
    OCW_S3_ENDPOINT: "http://garage:3900",
    OCW_E2E_API_URL: tls.origin,
    OCW_E2E_BASE_URL: tls.origin,
  };
  let issued;
  const actual = await withArtifactProof("compose", env, identity.build, tls.ca, (child, bound) => {
    issued = child;
    const result = spawnSync(
      process.execPath,
      [resolve("node_modules/@playwright/test/cli.js"), "test", "-c", config],
      { cwd: dir, env: child, encoding: "utf8", timeout: 25000 },
    );
    assert.equal(result.status, 0);
    const raw = readFileSync(join(root, "compose-report.json"), "utf8");
    assert.doesNotMatch(raw + result.stdout + result.stderr, /private_fixture_canary/);
    return artifactSummary(JSON.parse(raw), bound);
  });
  assert.equal(actual.stats.expected, 10);
  assert.throws(() => assertArtifactProof("compose", issued));
  assert.deepEqual(readdirSync(join(root, "proof")), []);
  await assert.rejects(
    withArtifactProof("compose", env, identity.build, tls.ca, () => {
      rmSync(join(root, "proof", "compose.json"));
    }),
  );
  assert.deepEqual(readdirSync(join(root, "proof")), []);
});

// A valid case count is necessary but insufficient. The launcher also
// checks the observed database effects and both actual profile bindings.
describe("protected rehearsal binding", () => {
  it("limits protected selection to the full inventory or its exact reproduction and rejects inherited controls", async () => {
    const { artifactGate } = await import("./compose-gate.mjs");
    const env = { OCW_ART_PROOF: "1", PRIVATE_RUN_DIR: "/synthetic/only" };
    for (const key of [
      "OCW_ART_BUILD",
      "OCW_ART_REVISION",
      "OCW_ART_PIN",
      "OCW_E2E_API_URL",
      "OCW_E2E_BASE_URL",
      "OCW_MODEL_PROVIDER",
      "OCW_E2E_JSON_REPORT",
      "OCW_ART_SIGNED",
      "OCW_S3_ENDPOINT",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "PLAYWRIGHT_HTML_REPORT",
      "PW_TEST_REPORTER",
    ])
      assert.throws(() => artifactGate({}, { ...env, [key]: "override" }));
    for (const steps of [
      "compose,playwright",
      "compose,playwright,proxy,backup",
      "compose,compose,playwright,proxy",
      "proxy,compose,playwright",
    ])
      assert.throws(() => artifactGate({ steps }, env));
    assert.equal(artifactGate({ steps: DEFAULT_STAGES.join(",") }, env), true);
  });
  it("refuses invalid run identities, zero setup durations and manifest omissions", async () => {
    const { artifactSummary } = await import("./compose-gate.mjs");
    for (const key of ["revision", "build", "run"]) {
      const invalid = { ...identity, [key]: "" };
      assert.throws(() => artifactSummary({ ...syntheticReport(), [key]: "" }, invalid));
    }
    const empty = syntheticReport();
    empty.suites[0].specs[0].tests[0].ms = 0;
    assert.throws(() => artifactSummary(empty, identity));
    assert.throws(() =>
      artifactSummary({ ...syntheticReport(), stats: { ...syntheticReport().stats, duration: 0 } }, identity),
    );
  });
  it("requires the installed A and B files in the ordinary and protected discovery inventories", async () => {
    const { artifactSpecFiles, verifyArtifactSpecs } = await import("./compose-gate.mjs");
    const complete = artifactSpecFiles();
    const a = "e2e/compose/scenario-a.spec.ts";
    assert.ok(complete.includes(a));
    assert.throws(() => verifyArtifactSpecs(complete.filter((file) => file !== a)), /artifact inventory/u);
    assert.deepEqual(verifyArtifactSpecs(complete), { ordinary: 8, compose: 10, electron: 1 });
    for (const file of complete)
      assert.throws(() => verifyArtifactSpecs(complete.filter((v) => v !== file)), /artifact inventory/u);
    assert.throws(() => verifyArtifactSpecs([...complete, "e2e/compose/unapproved.spec.ts"]));
    assert.throws(() => verifyArtifactSpecs([...complete, complete[0]]));
  });
  it("requires exactly two different successful publications and two unchanged observed chats", async () => {
    const { artifactObservations } = await import("./compose-gate.mjs");
    const counts = { published: 1, created: 1, shared: 1, audit: 1, unsafe: 0 };
    const chat = { generations: 3, queued: 0, usage: 4 };
    const actors = { ownerId: "owner", viewerId: "other" };
    const records = ["1", "2"].flatMap((n) => [
      [{ kind: "counts", sessionId: n, ownerId: "owner", recipientId: "other", artifactId: n }, counts],
      [{ kind: "chat", ...actors, conversationId: n }, chat],
      [{ kind: "chat", ...actors, conversationId: n }, chat],
    ]);
    const play = async (rows) => {
      let cursor = 0;
      const observer = artifactObservations(async () => rows[cursor++][1]);
      for (const [input] of rows) await observer.observe(input);
      return observer.finish();
    };
    assert.deepEqual(await play(records), { publications: 2, conversations: 2 });
    for (let i = 0; i < records.length; i++) await assert.rejects(play(records.filter((_, at) => at !== i)));
    for (const change of [
      [3, { sessionId: "1" }],
      [4, { conversationId: "1" }],
      [4, { viewerId: "owner" }],
      [1, { ownerId: "different" }],
    ]) {
      const copy = structuredClone(records);
      copy[change[0]][0] = { ...copy[change[0]][0], ...change[1] };
      await assert.rejects(play(copy));
    }
    for (const [i, change] of [
      [0, { unsafe: 1 }],
      [0, { audit: 0 }],
      [5, { generations: 4 }],
      [4, { queued: 1 }],
      [4, { usage: 5 }],
    ]) {
      const copy = structuredClone(records);
      copy[i][1] = { ...copy[i][1], ...change };
      await assert.rejects(play(copy));
    }
  });
  it("combines sanitized counts from the exact measured bundle and rejects a different source, stack or renderer", async () => {
    const { combineArtifactReports } = await import("./compose-gate.mjs");
    const manifest = {
      origin: "https://localhost:3443",
      project: "ocw-gate-one",
      revision: identity.revision,
      ...Object.fromEntries(
        ["api", "web", "garage", "ca", "electron", "renderer", "daemon", "adapter"].map((key, i) => [
          key,
          String(i + 1).repeat(64),
        ]),
      ),
    };
    const build = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    const compose = { ...syntheticReport(), build };
    const desktop = {
      ...structuredClone(compose),
      profile: "desktop",
      run: "3".repeat(32),
      stats: { ...compose.stats, expected: 1 },
    };
    desktop.suites[0].specs[0].tests = [
      { projectName: "electron", caseId: "electron", ms: 5, attempt: 1, status: "expected", steps: 12 },
    ];
    const summaries = {
      manifest,
      compose,
      desktop,
      pin: `${"a".repeat(43)}=`,
      desktopPin: `${"a".repeat(43)}=`,
    };
    const stats = combineArtifactReports(summaries);
    assert.equal(stats.expected, 11);
    assert.deepEqual(Object.keys(stats.projects), ["setup", "desktop", "mobile", "electron"]);
    for (const field of Object.keys(manifest)) {
      const altered = { ...manifest, [field]: "e".repeat(64) };
      assert.throws(() => combineArtifactReports({ ...summaries, manifest: altered }));
      delete altered[field];
      assert.throws(() => combineArtifactReports({ ...summaries, manifest: altered }));
    }
    for (const patch of [
      { run: compose.run },
      { build: "e".repeat(64) },
      { profile: "compose" },
      { revision: "d".repeat(64) },
      { cleanup: 0 },
    ])
      assert.throws(() => combineArtifactReports({ ...summaries, desktop: { ...desktop, ...patch } }));
    for (const pin of ["", undefined, `${"e".repeat(43)}=`])
      assert.throws(() => combineArtifactReports({ ...summaries, pin }));
  });
});
