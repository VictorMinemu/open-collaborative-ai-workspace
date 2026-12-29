// node --test scripts/guard/guard.test.mjs
//
// `pnpm guard` (scripts/guard/run.mjs): Semgrep with the repository's rules over a temporary tree (`--root`), the rule
// fixtures (`--rule-tests`), the fail-closed path when no Semgrep runner exists, the license policy (licenses.mjs),
// CODEOWNERS lint (codeowners.mjs) and the repository itself. The tokens and patterns the rules look for are assembled
// at runtime so this file never trips the scan it tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lint as lintCodeowners, REQUIRED_AREAS } from "./codeowners.mjs";
import {
  checkFields,
  checkGraph,
  checkPythonManifests,
  collectLockfile,
  collectPythonLock,
  evaluate,
  NPM_LOCKFILES,
  PYTHON_LOCKS,
} from "./licenses.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(HERE, "run.mjs");
const TOKEN = ["bypass", "Permissions"].join("");

let root;
const put = (rel, text) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const guard = (args, env = process.env) => {
  const res = spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8", env });
  return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
};
const semgrep = () => guard(["--only", "semgrep", "--root", root]);

beforeEach(() => {
  // A git repository like the real one: Semgrep anchors rule path patterns at the git root.
  root = mkdtempSync(path.join(tmpdir(), "ocw-guard-"));
  spawnSync("git", ["init", "-q", root]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("guard: ocw.permission-bypass-token", () => {
  it("a bypass token outside the ADR-0012 path fails, naming the rule and the file", () => {
    put("apps/api/src/x.ts", `export const mode = "${TOKEN}";\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.permission-bypass-token/);
    assert.match(res.out, /apps\/api\/src\/x\.ts/);
  });

  it("the same token inside the ADR-0012 path passes, and rule fixtures are never scanned", () => {
    put("apps/local-runtime/src/claude/x.ts", `export const mode = "${TOKEN}";\n`);
    put(".semgrep/tests/rules.ts", `// ruleid: ocw.permission-bypass-token\nconst m = "${TOKEN}";\n`);
    const res = semgrep();
    assert.equal(res.status, 0, res.out);
  });

  it("the allowlist is anchored at the repository root, not matched anywhere in a path", () => {
    put("apps/api/src/apps/local-runtime/src/claude/x.ts", `export const mode = "${TOKEN}";\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /apps\/api\/src\/apps\/local-runtime\/src\/claude\/x\.ts/);
  });

  it("fails closed with an install hint when neither uvx nor docker is available", () => {
    put("apps/api/src/x.ts", "export const ok = 1;\n");
    const res = guard(["--only", "semgrep", "--root", root], {
      ...process.env,
      PATH: path.join(root, "no-bin"),
    });
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /install/i);
    assert.match(res.out, /uv/);
    assert.match(res.out, /docker/i);
  });
});

describe("guard: policy tests, RLS and focused tests", () => {
  const SKIP = ["it", "skip"].join(".");
  const ONLY = ["it", "only"].join(".");
  const RLS_ATTR = ["BYPASS", "RLS"].join("");

  it("a skipped test in a policy test path fails, naming ocw.skipped-policy-test", () => {
    put("packages/db/src/x.int.test.ts", `${SKIP}("denies cross-tenant reads", () => {});\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.skipped-policy-test/);
    assert.match(res.out, /packages\/db\/src\/x\.int\.test\.ts/);
  });

  it("a skipped test anywhere in the API or the packages fails: tenant isolation lives in many modules", () => {
    put("apps/api/src/modules/search/x.int.test.ts", `${SKIP}("org B never sees org A's hits", () => {});\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.skipped-policy-test/);
    assert.match(res.out, /apps\/api\/src\/modules\/search\/x\.int\.test\.ts/);
  });

  it("the same skip outside the API and the packages passes", () => {
    put("apps/web/lib/x.test.ts", `${SKIP}("renders a preview", () => {});\n`);
    const res = semgrep();
    assert.equal(res.status, 0, res.out);
  });

  it("a focused test anywhere under apps fails, naming ocw.focused-test", () => {
    put("apps/web/components/x.test.tsx", `${ONLY}("narrows the suite", () => {});\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.focused-test/);
  });

  it("an RLS bypass grant fails outside bootstrap.sql; a SQL comment naming it passes", () => {
    put("packages/db/sql/bootstrap.sql", `ALTER ROLE ocw_migrator ${RLS_ATTR};\n`);
    put("packages/db/sql/post-migrate.sql", `-- runs as ocw_migrator (${RLS_ATTR})\nselect 1;\n`);
    assert.equal(semgrep().status, 0);
    put("packages/db/drizzle/0099_x.sql", `ALTER ROLE ocw_app ${RLS_ATTR};\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.rls-bypass packages\/db\/drizzle\/0099_x\.sql/);
  });
});

describe("guard: ocw.raw-egress", () => {
  const RULE = /ocw\.raw-egress/;

  it("a raw network call in the connectors, keychain or proxy files fails, naming the rule and each file", () => {
    put("apps/api/src/modules/keychain/a.ts", `export const a = () => fetch("https://example.com");\n`);
    put("apps/api/src/modules/keychain/b.ts", `import { request } from "node:https";\nexport { request };\n`);
    put("apps/api/src/modules/keychain/c.ts", `import { Agent } from "undici";\nexport { Agent };\n`);
    put(
      "apps/api/src/modules/connectors/d.ts",
      `export const d = () => globalThis.fetch("https://x.test");\n`,
    );
    put("apps/api/src/modules/connectors/e.ts", `import net from "node:net";\nexport const e = net;\n`);
    put(
      "apps/api/src/modules/agent-channel/http-requests.ts",
      `export const f = () => fetch("https://x");\n`,
    );
    put(
      "apps/api/src/modules/agent-channel/connectors.ts",
      `const http = require("http");\nexport { http };\n`,
    );
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    for (const file of [
      "apps/api/src/modules/keychain/a.ts",
      "apps/api/src/modules/keychain/b.ts",
      "apps/api/src/modules/keychain/c.ts",
      "apps/api/src/modules/connectors/d.ts",
      "apps/api/src/modules/connectors/e.ts",
      "apps/api/src/modules/agent-channel/http-requests.ts",
      "apps/api/src/modules/agent-channel/connectors.ts",
    ]) {
      assert.match(res.out, new RegExp(`ocw\\.raw-egress ${file.replaceAll(".", "\\.")}`), res.out);
    }
  });

  it("the same calls outside those modules, in their tests, or through the guard pass", () => {
    put("apps/api/src/modules/chat/x.ts", `export const x = () => fetch("https://example.com");\n`);
    put("apps/api/src/modules/agent-channel/memories.ts", `export const m = () => fetch("https://x");\n`);
    put(
      "apps/api/src/modules/keychain/x.test.ts",
      `import { Agent } from "undici";\nfetch("http://127.0.0.1");\n`,
    );
    put(
      "apps/api/src/modules/keychain/ok.ts",
      [
        `import { isIP } from "node:net";`,
        `import type { Socket } from "node:net";`,
        `import { egressFor } from "../../lib/egress";`,
        `export const ok = (env: never, s?: Socket) => isIP("1.1.1.1") && egressFor(env).fetch("https://x.test");`,
        "",
      ].join("\n"),
    );
    const res = semgrep();
    assert.equal(res.status, 0, res.out);
    assert.doesNotMatch(res.out, RULE);
  });
});

describe("guard: ocw.raw-egress in the sandbox egress entrypoint (07.8-12)", () => {
  it("a raw socket or http client in apps/sandboxd/src/egress outside proxy.ts fails", () => {
    put("apps/sandboxd/src/egress/main.ts", `import net from "node:net";\nnet.connect(80, "x");\n`);
    put("apps/sandboxd/src/egress/extra.ts", `import http from "node:http";\nhttp.request("http://x");\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.raw-egress apps\/sandboxd\/src\/egress\/main\.ts/);
    assert.match(res.out, /ocw\.raw-egress apps\/sandboxd\/src\/egress\/extra\.ts/);
  });

  it("proxy.ts, the one allowed file, passes; the allowance is that exact file", () => {
    put(
      "apps/sandboxd/src/egress/proxy.ts",
      `import http from "node:http";\nimport net from "node:net";\nnet.connect(443, "93.184.216.34");\n`,
    );
    assert.equal(semgrep().status, 0);
    put("apps/sandboxd/src/egress/sub/proxy.ts", `import net from "node:net";\nnet.connect(1, "x");\n`);
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.raw-egress apps\/sandboxd\/src\/egress\/sub\/proxy\.ts/);
  });
});

describe("guard: ocw.bot-task-text-in-audit (07.17.1.1.2 PD-19, P1)", () => {
  it("a bot task audit whose metadata carries the goal, a note or the summary fails, naming the rule and the file", () => {
    put(
      "apps/api/src/modules/agent-channel/x.ts",
      [
        "export async function f(core, tx, task) {",
        '  await core.audit.record(tx, { action: "bot.task_started", metadata: { taskId: task.id, goal: task.goal } });',
        "}",
        "",
      ].join("\n"),
    );
    const res = semgrep();
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /ocw\.bot-task-text-in-audit apps\/api\/src\/modules\/agent-channel\/x\.ts:2/);
  });

  it("ids and counts pass, and so does the goal in another action's audit", () => {
    put(
      "apps/api/src/modules/agent-channel/y.ts",
      [
        "export async function g(core, tx, task) {",
        '  await core.audit.record(tx, { action: "bot.task_started", metadata: { taskId: task.id, turnsUsed: 1 } });',
        '  await core.audit.record(tx, { action: "automation.created", metadata: { goal: task.goal } });',
        "}",
        "",
      ].join("\n"),
    );
    const res = semgrep();
    assert.equal(res.status, 0, res.out);
  });
});

describe("guard: rule fixtures", () => {
  it("--rule-tests passes over .semgrep/tests", () => {
    const res = guard(["--rule-tests"]);
    assert.equal(res.status, 0, res.out);
  });
});

describe("guard: dependency licenses", () => {
  const policy = JSON.parse(readFileSync(path.join(HERE, "license-policy.json"), "utf8"));
  const entry = (name, license, version = "1.0.0") => ({ name, version, license, source: "pnpm" });

  it("evaluates SPDX expressions: OR needs one allowed operand, AND needs all, anything unparseable is denied", () => {
    assert.equal(evaluate("MIT", policy), "allow");
    assert.equal(evaluate("GPL-2.0-only", policy), "deny");
    assert.equal(evaluate("(MIT OR GPL-2.0-only)", policy), "allow");
    assert.equal(evaluate("(MIT AND GPL-2.0-only)", policy), "deny");
    assert.equal(evaluate("(MIT AND Zlib)", policy), "allow");
    assert.equal(evaluate("((MIT OR GPL-2.0-only) AND (Apache-2.0 OR SSPL-1.0))", policy), "allow");
    assert.equal(evaluate("Unknown", policy), "deny");
    assert.equal(evaluate("SEE LICENSE IN README.md", policy), "deny");
    assert.equal(evaluate("(MIT OR", policy), "deny");
    assert.equal(evaluate("", policy), "deny");
    assert.equal(evaluate("BUSL-1.1", policy), "deny");
  });

  it("a denied package fails naming it; an allowed graph passes", () => {
    assert.deepEqual(checkGraph([entry("left-pad", "MIT"), entry("isc-thing", "ISC")], policy), []);
    const failures = checkGraph(
      [entry("left-pad", "MIT"), entry("copyleft-v2", "GPL-2.0-only", "2.1.0")],
      policy,
    );
    assert.equal(failures.length, 1);
    assert.match(failures[0], /copyleft-v2@2\.1\.0/);
    assert.match(failures[0], /GPL-2\.0-only/);
  });

  it("the claude-agent-sdk exception admits it and its platform binaries, and says so", () => {
    const notes = [];
    const failures = checkGraph(
      [
        entry("@anthropic-ai/claude-agent-sdk", "Unknown", "0.3.287"),
        entry("@anthropic-ai/claude-agent-sdk-linux-x64", "SEE LICENSE IN README.md", "0.3.287"),
      ],
      policy,
      notes,
    );
    assert.deepEqual(failures, []);
    assert.equal(notes.length, 1);
    assert.match(
      notes[0],
      /^exception: @anthropic-ai\/claude-agent-sdk \(owner-confirmed 2026-11-05 for the desktop app release, ADR-0034\)/,
    );
    // A look-alike name is not covered.
    assert.equal(checkGraph([entry("@anthropic-ai/claude-agent-sdkx", "Unknown")], policy).length, 1);
  });

  it("reads the browser agent's npm lockfile; an unknown license there fails naming it", () => {
    const rel = "infra/sandbox/browser/package-lock.json";
    assert.ok(NPM_LOCKFILES.includes(rel));
    const real = collectLockfile(path.join(HERE, "..", ".."), rel);
    assert.deepEqual(
      real.map((e) => `${e.name}@${e.version} ${e.license}`),
      ["playwright-core@1.64.1 Apache-2.0"],
    );
    assert.deepEqual(checkGraph(real, policy), []);
    put(
      rel,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "ocw-sandbox-browser", license: "AGPL-3.0-only" },
          "node_modules/playwright-core": { version: "1.63.0", license: "Apache-2.0" },
          "node_modules/odd-codec": { version: "2.0.0", license: "SEE LICENSE IN EULA.txt" },
        },
      }),
    );
    const failures = checkGraph(collectLockfile(root, rel), policy);
    assert.equal(failures.length, 1);
    assert.match(
      failures[0],
      /odd-codec@2\.0\.0 \(SEE LICENSE IN EULA\.txt\) \[infra\/sandbox\/browser\/package-lock\.json\]/,
    );
  });

  it("a clarification applies only to the pinned version", () => {
    const pinned = entry("@modelcontextprotocol/server-everything", "SEE LICENSE IN LICENSE", "2026.8.31");
    assert.deepEqual(checkGraph([pinned], policy), []);
    assert.equal(checkGraph([{ ...pinned, version: "2026.9.30" }], policy).length, 1);
  });
});

describe("guard: Python lock licenses (07.17.1.1.1 D-09, PD-15)", () => {
  const policy = JSON.parse(readFileSync(path.join(HERE, "license-policy.json"), "utf8"));
  const REPO_ROOT = path.join(HERE, "..", "..");
  const LOCK = "infra/sandbox/sbx/tools/requirements.lock";
  const MANIFEST = "infra/sandbox/sbx/tools/licenses.json";

  it("names the sbx document toolkit and transcriber locks with their license manifests", () => {
    assert.deepEqual(PYTHON_LOCKS, [
      { lock: LOCK, manifest: MANIFEST },
      { lock: "infra/transcribe/requirements.lock", manifest: "infra/transcribe/licenses.json" },
    ]);
  });

  it("reads every pin of the transcriber's lock (ADR-0164), and the real policy admits them", () => {
    const spec = PYTHON_LOCKS[1];
    const pins = readFileSync(path.join(REPO_ROOT, spec.lock), "utf8")
      .split("\n")
      .filter((line) => /^[A-Za-z0-9._-]+==/.test(line));
    const entries = collectPythonLock(REPO_ROOT, spec);
    assert.ok(pins.length > 0);
    assert.equal(entries.length, pins.length);
    for (const e of entries)
      assert.notEqual(e.license, "Unknown", `${e.name}@${e.version} has no licenses.json entry`);
    assert.deepEqual(checkGraph(entries, policy), []);
  });

  it("reads every pin of the real lock with the license licenses.json records, and the real policy admits them", () => {
    const pins = readFileSync(path.join(REPO_ROOT, LOCK), "utf8")
      .split("\n")
      .filter((line) => /^[A-Za-z0-9._-]*==/.test(line));
    const entries = collectPythonLock(REPO_ROOT, PYTHON_LOCKS[0]);
    assert.ok(pins.length >= 20, `only ${pins.length} pins`);
    assert.equal(entries.length, pins.length);
    for (const e of entries) {
      assert.equal(e.source, LOCK);
      assert.match(e.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
      assert.notEqual(e.license, "Unknown", `${e.name}@${e.version} has no licenses.json entry`);
    }
    assert.ok(entries.some((e) => e.name === "pdfplumber"));
    assert.deepEqual(checkGraph(entries, policy), []);
  });

  it("skips comments, via lines, hash continuations and markers; joins names PEP 503 style on both sides", () => {
    put(
      LOCK,
      [
        "#",
        "# This file is autogenerated by pip-compile with Python 3.11",
        "#",
        "--only-binary :all:",
        "",
        "Alpha_Lib==1.2.0 \\",
        `    --hash=sha256:${"a".repeat(64)} \\`,
        `    --hash=sha256:${"b".repeat(64)}`,
        "    # via -r requirements.in",
        'zope.Thing==5.0 ; python_version >= "3.8" \\',
        `    --hash=sha256:${"c".repeat(64)}`,
        "    # via",
        "    #   -r requirements.in",
        "    #   alpha-lib",
        "gamma==0.1",
        "",
      ].join("\n"),
    );
    put(
      MANIFEST,
      JSON.stringify([
        {
          name: "alpha.lib",
          version: "1.2.0",
          license: "MIT",
          source: "pypi",
          repo: "https://example.org/a",
        },
        {
          name: "Zope_Thing",
          version: "5.0",
          license: "BSD-3-Clause",
          source: "pypi",
          repo: "https://example.org/z",
        },
      ]),
    );
    assert.deepEqual(collectPythonLock(root, PYTHON_LOCKS[0]), [
      { name: "alpha-lib", version: "1.2.0", license: "MIT", source: LOCK },
      { name: "zope-thing", version: "5.0", license: "BSD-3-Clause", source: LOCK },
      { name: "gamma", version: "0.1", license: "Unknown", source: LOCK },
    ]);
  });

  it("returns nothing when the lock is absent", () => {
    assert.deepEqual(collectPythonLock(root, PYTHON_LOCKS[0]), []);
  });

  const record = (name, version, license = "MIT") => ({
    name,
    version,
    license,
    source: "pypi",
    repo: `https://example.org/${name}`,
  });

  it("a pin without a record fails naming it as Unknown", () => {
    put(LOCK, "alpha==1.0.0 \\\n    # via -r requirements.in\nBeta_Pkg==2.0.0\n");
    put(MANIFEST, JSON.stringify([record("alpha", "1.0.0")]));
    const failures = checkGraph(collectPythonLock(root, PYTHON_LOCKS[0]), policy);
    assert.deepEqual(failures, [
      "license not allowed: beta-pkg@2.0.0 (Unknown) [infra/sandbox/sbx/tools/requirements.lock]",
    ]);
    assert.deepEqual(checkPythonManifests(root), []);
  });

  it("a record whose version is not pinned is stale, and the pin it should describe fails as Unknown", () => {
    put(LOCK, "alpha==1.0.0\n");
    put(MANIFEST, JSON.stringify([record("alpha", "0.9.0")]));
    assert.deepEqual(checkPythonManifests(root), [
      `licenses.json entry alpha@0.9.0 has no pin in requirements.lock [${MANIFEST}]`,
    ]);
    const failures = checkGraph(collectPythonLock(root, PYTHON_LOCKS[0]), policy);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /alpha@1\.0\.0 \(Unknown\)/);
  });

  it("a manifest that is not a JSON array, or a record without a license, fails naming the manifest", () => {
    put(LOCK, "alpha==1.0.0\n");
    put(MANIFEST, JSON.stringify({ alpha: "MIT" }));
    const notArray = checkPythonManifests(root);
    assert.equal(notArray.length, 1);
    assert.ok(notArray[0].includes(MANIFEST), notArray[0]);
    put(MANIFEST, "[{");
    assert.equal(checkPythonManifests(root).length, 1);
    put(MANIFEST, JSON.stringify([{ name: "alpha", version: "1.0.0", source: "pypi", repo: "x" }]));
    const noLicense = checkPythonManifests(root);
    assert.equal(noLicense.length, 1);
    assert.ok(noLicense[0].includes(MANIFEST), noLicense[0]);
    assert.match(noLicense[0], /alpha@1\.0\.0/);
  });

  it("with no lock and no manifest nothing fails; a manifest without its lock fails naming the manifest", () => {
    assert.deepEqual(checkPythonManifests(root), []);
    put(MANIFEST, JSON.stringify([record("alpha", "1.0.0")]));
    const failures = checkPythonManifests(root);
    assert.equal(failures.length, 1);
    assert.ok(failures[0].includes(MANIFEST), failures[0]);
    assert.ok(failures[0].includes(LOCK), failures[0]);
  });

  it("a denied license fails; MIT-CMU and PSF-2.0 pass with the real policy", () => {
    put(LOCK, "copyleft==1.0.0\npillow-like==13.0.0\ntyping-like==4.16.0\n");
    put(
      MANIFEST,
      JSON.stringify([
        record("copyleft", "1.0.0", "GPL-2.0-only"),
        record("pillow-like", "13.0.0", "MIT-CMU"),
        record("typing-like", "4.16.0", "PSF-2.0"),
      ]),
    );
    const failures = checkGraph(collectPythonLock(root, PYTHON_LOCKS[0]), policy);
    assert.deepEqual(failures, [
      "license not allowed: copyleft@1.0.0 (GPL-2.0-only) [infra/sandbox/sbx/tools/requirements.lock]",
    ]);
  });

  it("the pypdfium2 record admits only its pinned version; xlrd is not pinned and has no record", () => {
    const REAL = new Map(collectPythonLock(REPO_ROOT, PYTHON_LOCKS[0]).map((e) => [e.name, e]));
    assert.equal(REAL.has("xlrd"), false, "xlrd was dropped: .xls goes through LibreOffice");
    assert.equal(
      policy.exceptions.some((e) => e.name === "xlrd"),
      false,
      "no policy exception for a dropped pin",
    );
    for (const name of ["pypdfium2"]) {
      const pinned = REAL.get(name);
      assert.ok(pinned, `${name} is pinned`);
      assert.equal(evaluate(pinned.license, policy), "deny", `${name} needs its policy record`);
      const notes = [];
      assert.deepEqual(checkGraph([pinned], policy, notes), []);
      assert.equal(notes.length, 1);
      // The exception's status is its audit trail: the recorded approval, never the pre-merge "pending" text.
      assert.match(notes[0], new RegExp(`^exception: ${name} \\(approved 2026-11-12 `));
      assert.match(notes[0], /lock sha256 857f81fd78a1b06d1167999282ee4ed3ad78b486ecb914448b09ea9a78939cdb/);
      assert.doesNotMatch(notes[0], /pending/);
      const [major, minor, patch] = pinned.version.split(".").map(Number);
      const next = { ...pinned, version: `${major}.${minor}.${patch + 1}` };
      assert.equal(checkGraph([next], policy).length, 1, `${name}@${next.version} is not covered`);
    }
  });

  it("pnpm guard --only licenses passes on the real tree and checks the Python pins", () => {
    const res = guard(["--only", "licenses"]);
    assert.equal(res.status, 0, res.out);
    const count = Number(/licenses: (\d+) package versions checked/.exec(res.out)?.[1]);
    assert.ok(count > collectPythonLock(REPO_ROOT, PYTHON_LOCKS[0]).length, res.out);
    assert.match(res.out, /exception: pypdfium2 \(approved 2026-11-12 /);
    assert.doesNotMatch(res.out, /exception: pypdfium2 \(pending/);
    assert.doesNotMatch(res.out, /has no pin/);
  });
});

describe("guard: package license fields", () => {
  const pkg = (dir, license, hasLicenseFile = true) => ({
    dir,
    json: { name: `@ocw/${path.basename(dir)}`, ...(license ? { license } : {}) },
    hasLicenseFile,
  });

  it("passes AGPL apps and Apache packages that ship a LICENSE", () => {
    assert.deepEqual(
      checkFields([pkg("apps/api", "AGPL-3.0-only"), pkg("packages/contracts", "Apache-2.0")]),
      [],
    );
  });

  it("a missing license, a non-project license, or an Apache package without LICENSE fails naming the package", () => {
    const failures = checkFields([
      pkg("apps/api"),
      pkg("apps/web", "MIT"),
      pkg("packages/realtime-client", "Apache-2.0", false),
      pkg("packages/contracts", "AGPL-3.0-only"),
    ]);
    assert.equal(failures.length, 4, failures.join("\n"));
    assert.match(failures.join("\n"), /@ocw\/api/);
    assert.match(failures.join("\n"), /@ocw\/web/);
    assert.match(failures.join("\n"), /@ocw\/realtime-client.*LICENSE/);
    assert.match(failures.join("\n"), /@ocw\/contracts.*Apache-2\.0/);
  });

  it("packages/protocol is checked as Apache once it exists", () => {
    assert.equal(checkFields([pkg("packages/protocol", "AGPL-3.0-only")]).length, 1);
    assert.deepEqual(checkFields([pkg("packages/protocol", "Apache-2.0")]), []);
  });
});

describe("guard: CODEOWNERS", () => {
  const tracked = [
    "packages/db/sql/bootstrap.sql",
    "apps/api/src/authz.ts",
    "apps/api/src/modules/identity/auth.ts",
  ];
  const areas = [
    { area: "db policies", file: "packages/db/sql/bootstrap.sql" },
    { area: "auth", file: "apps/api/src/modules/identity/auth.ts" },
  ];
  const good = "/packages/db/sql/ @VictorMinemu\n/apps/api/src/modules/identity/ @VictorMinemu\n";

  it("passes when every pattern matches a tracked file and every required area is owned", () => {
    assert.deepEqual(lintCodeowners(good, tracked, areas), []);
  });

  it("a pattern that matches no tracked file fails", () => {
    const failures = lintCodeowners(`${good}/apps/api/src/gone.ts @VictorMinemu\n`, tracked, areas);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /apps\/api\/src\/gone\.ts/);
  });

  it("a required area without an owner fails, and so does a pattern without owners", () => {
    const failures = lintCodeowners(
      "/packages/db/sql/ @VictorMinemu\n/apps/api/src/authz.ts\n",
      tracked,
      areas,
    );
    assert.equal(failures.length, 2, failures.join("\n"));
    assert.match(failures.join("\n"), /auth/);
    assert.match(failures.join("\n"), /no owner/);
  });

  // 07.17.1.1.2 (ADR-0042, T-07.17.1.1.2-14-02): the four modules that decide a bot task (the state machine and the
  // Stop rule, the continuation scheduler, the routes, the process wakes) stay owned.
  const TASK_MODULES = [
    "apps/api/src/modules/agent-channel/tasks.ts",
    "apps/api/src/modules/agent-channel/task-wakes.ts",
    "apps/api/src/modules/agent-channel/task-routes.ts",
    "apps/api/src/modules/agent-channel/task-process-wakes.ts",
  ];

  it("REQUIRED_AREAS lists the four bot task modules", () => {
    const files = REQUIRED_AREAS.map((a) => a.file);
    for (const file of TASK_MODULES) assert.ok(files.includes(file), `${file} is not a required area`);
  });

  it("a CODEOWNERS without the bot task modules fails with each required area unowned", () => {
    const areas = REQUIRED_AREAS.filter((a) => TASK_MODULES.includes(a.file));
    assert.equal(areas.length, 4);
    const failures = lintCodeowners(
      "/apps/api/src/modules/agent-channel/consult.ts @VictorMinemu\n",
      TASK_MODULES,
      areas,
    );
    // Each of the four areas has no owner (the pattern also matches no file of this list).
    assert.equal(
      failures.filter((f) => /^required area "bot tasks: .*" \(.*\) has no owner$/.test(f)).length,
      4,
    );
    for (const file of TASK_MODULES)
      assert.match(failures.join("\n"), new RegExp(file.replaceAll(".", "\\.")));
  });

  it("keeps memory review consent, attributable sources, billing and every decision behind ownership", () => {
    const files = [
      "apps/api/src/modules/memory-growth/worker.ts",
      "apps/api/src/modules/memory-growth/guard.ts",
      "apps/api/src/modules/memory-growth/claims.ts",
      "apps/api/src/modules/memory-growth/settings.ts",
      "apps/api/src/modules/chat/learning-origin.ts",
      "apps/api/src/modules/work-session/growth-feedback.ts",
      "apps/api/src/modules/memory/approval-kind.ts",
      "apps/api/src/modules/memory/profile-kind.ts",
      "apps/api/src/modules/skills/save-kind.ts",
      "apps/api/src/modules/skills/publish-kind.ts",
      "apps/api/src/modules/automation/approval-kind.ts",
      "apps/api/src/modules/memory-growth/test-routes.ts",
      "apps/api/src/lib/jobs.ts",
      "apps/api/src/core.ts",
      "apps/api/src/modules/ai-chat/usage.ts",
      "apps/api/src/modules/model-gateway/index.ts",
      "packages/db/drizzle/20261212185519_memory_growth/migration.sql",
      "packages/contracts/src/learning-origin.ts",
      "packages/contracts/src/learning.ts",
      "packages/contracts/src/memory-growth.ts",
    ];
    const areas = REQUIRED_AREAS.filter((a) => a.area.startsWith("memory growth: "));
    assert.deepEqual(areas.map((a) => a.file).sort(), files.toSorted());
    const missing = lintCodeowners("", files, areas);
    assert.equal(missing.length, files.length);
    const covered = files.map((file) => `/${file} @VictorMinemu`).join("\n");
    assert.deepEqual(lintCodeowners(covered, files, areas), []);
    for (const file of files) {
      const errors = lintCodeowners(`${covered}\n/${file}\n`, files, areas);
      assert.ok(
        errors.some((message) => message.includes(file) && message.includes("has no owner")),
        file,
      );
    }
  });

  it("keeps mobile delivery and the protected acceptance checks under owner review", () => {
    const files = [
      "apps/mobile/package.manifest.json",
      "packages/contracts/src/native-notices.ts",
      "apps/api/src/modules/notice/installation-routes.ts",
      "apps/api/src/modules/notice/native-delivery.ts",
      "apps/api/src/modules/notice/native-push.ts",
      "scripts/chmu-package-audit.mjs",
      "scripts/chmu-evidence.mjs",
      "scripts/chmu-privacy.mjs",
      "scripts/chmu-agent-gate.mjs",
      "e2e/support/chmu-reporter.ts",
      "apps/desktop/e2e/chmu-agent.ts",
    ];
    const areas = REQUIRED_AREAS.filter((a) => a.area.startsWith("mobile: "));
    assert.deepEqual(areas.map((a) => a.file).sort(), files.toSorted());
    const owners = readFileSync(path.join(HERE, "../../.github/CODEOWNERS"), "utf8");
    const missing = (text) => lintCodeowners(text, files, areas).filter((f) => f.startsWith("required area"));
    assert.deepEqual(missing(owners), []);
    for (const file of files) {
      const failures = missing(`${owners}\n/${file}\n`);
      assert.equal(failures.length, 1);
      assert.ok(failures[0].includes(file));
    }
  });

  it("the shipped .github/CODEOWNERS passes against the repository", () => {
    const res = guard(["--only", "codeowners"]);
    assert.equal(res.status, 0, res.out);
  });
});

describe("guard: the repository", () => {
  it("pnpm guard passes and prints the claude-agent-sdk exception", () => {
    const res = guard([]);
    assert.equal(res.status, 0, res.out);
    assert.match(
      res.out,
      /exception: @anthropic-ai\/claude-agent-sdk \(owner-confirmed 2026-11-05 for the desktop app release, ADR-0034\)/,
    );
  });
});

describe("guard: mini app isolation", () => {
  it("permits bounded port messages and text rendering alongside the separate Files viewer", () => {
    put(
      "apps/api/src/modules/mini-apps/viewer-runtime.mjs",
      `
      el.textContent=label;
      parent.postMessage(hello, origin, [port]);
      port.postMessage(reply);
    `,
    );
    put(
      "apps/web/components/mini-apps/mini-app-frame.tsx",
      `export const frame = <iframe sandbox="allow-scripts" src={viewer}/>;`,
    );
    put(
      "apps/web/components/files/html-preview.tsx",
      `export const frame = <iframe sandbox="allow-scripts" src={signedPreview}/>;`,
    );
    const result = semgrep();
    assert.equal(result.status, 0, result.out);
  });
  it("refuses direct HTML sinks and wildcard frame messages in either renderer", () => {
    put("apps/api/src/modules/mini-apps/viewer-runtime.mjs", "el.innerHTML = content;\n");
    put(
      "apps/web/components/mini-apps/mini-app-frame.tsx",
      "window.parent.postMessage(data, '*', [port]);\n",
    );
    put("apps/web/lib/mini-app-channel.ts", "peer.postMessage(reply, { targetOrigin: '*' });\n");
    const result = semgrep();
    assert.notEqual(result.status, 0, result.out);
    for (const name of [
      "ocw.mini-app-render",
      "ocw.mini-app-target",
      "viewer-runtime.mjs",
      "mini-app-frame.tsx",
      "mini-app-channel.ts",
    ])
      assert.ok(result.out.includes(name), result.out);
  });
});

describe("guard: fail-closed Semgrep cache", () => {
  it("reuses passing files on unchanged re-runs, rescans only edited files, and never caches failures", () => {
    put("apps/api/src/a.ts", "export const a = 1;\n");
    put("apps/api/src/b.ts", "export const b = 2;\n");

    const first = semgrep();
    assert.equal(first.status, 0, first.out);

    const second = semgrep();
    assert.equal(second.status, 0, second.out);
    assert.match(second.out, /semgrep: 0 scanned, 2 cached/);

    // Edit b.ts to introduce a violation: must scan b.ts and fail, and never cache the failure.
    put("apps/api/src/b.ts", `export const mode = "${TOKEN}";\n`);
    const bad = semgrep();
    assert.notEqual(bad.status, 0, bad.out);
    assert.match(bad.out, /ocw\.permission-bypass-token/);

    // Re-running without fixing must still fail (failures are never stored).
    const stillBad = semgrep();
    assert.notEqual(stillBad.status, 0, stillBad.out);
    assert.match(stillBad.out, /ocw\.permission-bypass-token/);

    // Fixing b.ts scans only b.ts (reusing a.ts) and stores the new pass.
    put("apps/api/src/b.ts", "export const b = 3;\n");
    const fixed = semgrep();
    assert.equal(fixed.status, 0, fixed.out);
    assert.match(fixed.out, /semgrep: 1 scanned, 1 cached/);

    // --no-cache forces a fresh scan without reusing cached entries, and refreshes the cache on pass.
    const forced = guard(["--only", "semgrep", "--no-cache", "--root", root]);
    assert.equal(forced.status, 0, forced.out);
    assert.doesNotMatch(forced.out, /cached/);

    const afterForced = semgrep();
    assert.equal(afterForced.status, 0, afterForced.out);
    assert.match(afterForced.out, /semgrep: 0 scanned, 2 cached/);
  });

  it("populates the cache from a cold --no-cache pass", () => {
    put("apps/api/src/fresh.ts", "export const fresh = 1;\n");
    const cold = guard(["--only", "semgrep", "--no-cache", "--root", root]);
    assert.equal(cold.status, 0, cold.out);
    assert.doesNotMatch(cold.out, /cached/);

    const warm = semgrep();
    assert.equal(warm.status, 0, warm.out);
    assert.match(warm.out, /semgrep: 0 scanned, 1 cached/);
  });

  it("invalidates the entire cache when .semgrepignore changes", () => {
    put("apps/api/src/a.ts", "export const a = 1;\n");
    assert.equal(semgrep().status, 0);
    assert.match(semgrep().out, /semgrep: 0 scanned, 1 cached/);

    put(".semgrepignore", "docs/\n");
    const afterIgnore = semgrep();
    assert.equal(afterIgnore.status, 0, afterIgnore.out);
    assert.match(afterIgnore.out, /semgrep: 1 scanned, 0 cached/);
  });
});
