import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type EventEmitter, once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { signedDeviceFixture } from "../../apps/local-runtime/src/testing-signed-device.ts";
import { DeviceToServerFrame, SessionFilesResultFrame } from "../../packages/contracts/src/device-link.ts";
import { includesDeviceReview, isDeviceReview } from "./screenshots";
import {
  createFileFixture,
  createScratchRepo,
  type FakeDeviceHandle,
  fakeDeviceEnv,
  reviewedFixtureRequest,
  scratchReadme,
  withReplayBarriers,
} from "./work-zone-device";

it("binds replay controls to the enrolled device and project and removes their barriers on stop", async () => {
  const deviceId = randomUUID();
  const projectId = randomUUID();
  const stop = vi.fn<FakeDeviceHandle["stop"]>().mockResolvedValue(undefined);
  let dir = "";
  const replay = await withReplayBarriers(async (root) => {
    dir = root;
    return { deviceId, projectId, projectName: "sample", stop, ocwHome: root };
  });
  try {
    expect(replay).toMatchObject({ deviceId, projectId, projectName: "sample" });
    expect("ocwHome" in replay).toBe(false);
    replay.advance(1, true);
    replay.complete(1);
    replay.advance(2);
    expect(readdirSync(dir).sort()).toEqual(["advance-1", "advance-2", "complete-1", "window-1"]);
  } finally {
    await replay.stop();
  }
  expect(stop).toHaveBeenCalledExactlyOnceWith({ requireRevoke: true });
  expect(existsSync(dir)).toBe(false);
});

it("keeps fixture creation inside its scratch repository with another checkout in the environment", () => {
  const root = mkdtempSync(join(tmpdir(), "ocw-test-git-"));
  try {
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "README.md"), "existing");
    vi.stubEnv("GIT_DIR", join(other, ".git"));
    vi.stubEnv("GIT_WORK_TREE", other);
    vi.stubEnv("GIT_INDEX_FILE", join(other, "other-index"));
    const repo = createScratchRepo(root, "project");
    expect(readdirSync(other)).toEqual(["README.md"]);
    expect(readFileSync(join(other, "README.md"), "utf8")).toBe("existing");
    expect(readFileSync(join(repo, ".git/HEAD"), "utf8").trim()).toBe("ref: refs/heads/main");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe(scratchReadme("project"));
    expect(statSync(join(repo, ".git/index")).size).toBeGreaterThan(0);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * 07.22-24: `startFakeDevice` can give the real daemon a projects folder (`OCW_PROJECTS_ROOT`, project creation, D-04)
 * and say how it runs (`OCW_RUNTIME_HOST`) for the projects on a server or on "My computer".
 */

const HOME = "/tmp/ocw-e2e-home-test";
const BASE = { PATH: "/usr/bin", HOME: "/Users/someone" };

describe("signed Work Zone acceptance", () => {
  for (const journey of [
    "work-zone",
    "work-zone-steer",
    "work-zone-layout",
    "work-zone-panels",
    "work-zone-shared-devices",
    "device-trust",
    "work-zone-headless-server",
    "work-zone-controls",
    "headless-pairing",
    "work-zone-browser",
  ]) {
    it(`keeps private failure handling on ${journey}`, () => {
      const spec = readFileSync(join(import.meta.dirname, `../tests/${journey}.spec.ts`), "utf8");
      expect(spec.includes('from "../support/keys-test"')).toBe(true);
      expect(/test\.(?:beforeAll|afterAll)\(async \(\s*\)/u.test(spec)).toBe(false);
      expect(/legacyDeviceFixture|OCW_DEVICE_TOKEN|process\.env\.HOME|spawn\(/u.test(spec)).toBe(false);
    });
  }

  it.each([
    "layout",
    "panels",
    "queue",
    "timeline",
    "changes",
    "people",
    "session-owners",
    "visibility",
    "mentions",
    "usage",
    "coordination",
  ])("protects the %s journey by file and runner filter", (part) => {
    const name = `work-zone-${part}`;
    expect(isDeviceReview(`e2e/tests/${name}.spec.ts`)).toBe(true);
    expect(includesDeviceReview([name])).toBe(true);
    expect(includesDeviceReview(["unrelated", name.slice(0, -1)])).toBe(true);
  });

  it("treats named, partial and full device runs as private by default", () => {
    const match = includesDeviceReview;
    for (const files of [
      [],
      ["device-trust"],
      ["work-zone-shared"],
      ["other", "headless-pairing"],
      ["work-zone-steer"],
      ["work-zone-headless-server"],
      ["device-.*"],
    ]) {
      expect(match(files)).toBe(true);
    }
    expect(match(["work-zone-visibility-marker", "inbox"])).toBe(false);
    expect(match(["ordinary"])).toBe(false);
  });

  it("provisions the interactive pairing journey with an isolated signed daemon", () => {
    const helper = readFileSync(join(import.meta.dirname, "work-zone-device.ts"), "utf8");
    const spec = readFileSync(join(import.meta.dirname, "../tests/work-zone.spec.ts"), "utf8");
    expect(helper.includes("legacyDeviceFixture")).toBe(false);
    expect(spec.includes("startFakeDevice(")).toBe(true);
    expect(spec.includes("device.deviceId")).toBe(true);
    expect(spec.includes("device.projectId")).toBe(true);
  });
});

describe("fakeDeviceEnv", () => {
  it("never gives a fixture ambient device authority or a loader injection", () => {
    const input = {
      OCW_DEVICE_TOKEN: "private",
      OCW_DEVICE_TOKEN_FILE: "private",
      OCW_SERVER_URL: "private",
      NODE_OPTIONS: "private",
      OCW_SETUP_TOKEN: "private",
      OPENAI_API_KEY: "private",
      CLAUDE_CODE_OAUTH_TOKEN: "private",
    };
    const env = fakeDeviceEnv({ ...BASE, ...input }, HOME, { env: { ...input, OCW_HOME: "other" } });
    expect(Object.keys(input).some((name) => name in env)).toBe(false);
    expect(env.OCW_HOME).toBe(HOME);
  });

  it("without the options: the fake runtime, updates off and nothing about projects or the host", () => {
    const env = fakeDeviceEnv(BASE, HOME, {});
    expect(env).toEqual({
      ...BASE,
      OCW_HOME: HOME,
      OCW_RUNTIME_FAKE: "1",
      OCW_RUNTIME_FAKE_DELAY_MS: "120",
      OCW_RUNTIME_UPDATES: "off",
    });
    expect(env).not.toHaveProperty("OCW_PROJECTS_ROOT");
    expect(env).not.toHaveProperty("OCW_RUNTIME_HOST");
  });

  it("projectsRoot and host set OCW_PROJECTS_ROOT and OCW_RUNTIME_HOST", () => {
    const env = fakeDeviceEnv(BASE, HOME, { projectsRoot: "/tmp/ocw-e2e-projects-x", host: "service" });
    expect(env.OCW_PROJECTS_ROOT).toBe("/tmp/ocw-e2e-projects-x");
    expect(env.OCW_RUNTIME_HOST).toBe("service");
    expect(fakeDeviceEnv(BASE, HOME, { host: "desktop" }).OCW_RUNTIME_HOST).toBe("desktop");
  });

  it("the spec's own env still overrides the defaults, and the named options win over it", () => {
    const env = fakeDeviceEnv(BASE, HOME, {
      env: { OCW_RUNTIME_UPDATES: "auto", OCW_RUNTIME_HOST: "desktop", OCW_PROJECTS_ROOT: "/tmp/a" },
      host: "service",
      projectsRoot: "/tmp/b",
    });
    expect(env.OCW_RUNTIME_UPDATES).toBe("auto");
    expect(env.OCW_RUNTIME_HOST).toBe("service");
    expect(env.OCW_PROJECTS_ROOT).toBe("/tmp/b");
  });
});

it("selects the legacy workspace wire only through a per-device choice", () => {
  const inherited = { ...BASE, OCW_RUNTIME_FAKE_LEGACY_WORKSPACE: "1", OCW_DEVICE_TOKEN: "synthetic-old" };
  const wire = fakeDeviceEnv(inherited, HOME, { workspacePeer: "legacy" });
  const current = fakeDeviceEnv(inherited, HOME, { env: { OCW_RUNTIME_FAKE_LEGACY_WORKSPACE: "1" } });
  expect(current).not.toHaveProperty("OCW_RUNTIME_FAKE_LEGACY_WORKSPACE");
  expect(wire.OCW_RUNTIME_FAKE_LEGACY_WORKSPACE).toBe("1");
  for (const candidate of [wire, current]) expect(candidate).not.toHaveProperty("OCW_DEVICE_TOKEN");
});

it("isolates a legacy peer to one fixture daemon and keeps the current protocol as the default", () => {
  const legacy = fakeDeviceEnv(BASE, HOME, { workspacePeer: "legacy" });
  expect(legacy.OCW_RUNTIME_FAKE_LEGACY_WORKSPACE).toBe("1");
  expect(fakeDeviceEnv(BASE, HOME, {})).not.toHaveProperty("OCW_RUNTIME_FAKE_LEGACY_WORKSPACE");
});

it("approves only the same signed new-device request and never a changed code, key, machine or intent", () => {
  const expected = { name: "Fixture", checksum: "a".repeat(64), code: "ABCD-EFGH" };
  const machine = { name: expected.name, platform: process.platform, runtimeVersion: "1.2.3" };
  const review = {
    intent: "new",
    reviewId: randomUUID(),
    organizationId: randomUUID(),
    ownerUserId: randomUUID(),
    clientId: "ocw-runtime",
    fingerprint: expected.checksum,
    machine,
  };
  const view = {
    userCode: expected.code,
    ...machine,
    requestIp: null,
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    review,
  };
  expect(reviewedFixtureRequest(view, expected)).toEqual(review);
  const laptop = { ...view, review: { ...review, clientId: "ocw-desktop" } };
  const ownerView = { ...expected, clientId: "ocw-desktop" as const };
  expect(reviewedFixtureRequest(laptop, expected)).toBeNull();
  expect(reviewedFixtureRequest(view, ownerView)).toBeNull();
  expect(reviewedFixtureRequest(laptop, ownerView)).toEqual(laptop.review);
  expect(reviewedFixtureRequest(laptop, { ...ownerView, checksum: "b".repeat(64) })).toBeNull();
  const platform = process.platform === "linux" ? "darwin" : "linux";
  const other = { ...view, platform, review: { ...review, machine: { ...machine, platform } } };
  expect(reviewedFixtureRequest(view, { ...expected, platform })).toBeNull();
  expect(reviewedFixtureRequest(other, { ...expected, platform })).toEqual(other.review);
  expect(reviewedFixtureRequest(other, { ...expected, platform, checksum: "b".repeat(64) })).toBeNull();
  for (const changed of [
    { ...view, userCode: "WXYZ-EFGH" },
    { ...view, review: { ...review, fingerprint: "b".repeat(64) } },
    { ...view, review: { ...review, clientId: "other" } },
    { ...view, review: { ...review, machine: { ...machine, name: "other" } } },
    {
      ...view,
      review: {
        ...review,
        intent: "upgrade",
        deviceId: randomUUID(),
        targetName: "Fixture",
        generation: 0,
        nextGeneration: 1,
      },
    },
    { ...view, review: undefined },
    { ...view, expiresAt: new Date(0).toISOString() },
  ])
    expect(reviewedFixtureRequest(changed, expected) === null).toBe(true);
});

describe("installed headless proof", () => {
  // Exercise the real controller and traps with private synthetic worker output.
  // Never enter the image, build or installer steps in this unit test.
  function runController(worker: string, cleanup = "true", before = ":", kept = false) {
    const shell = readFileSync(join(import.meta.dirname, "../../scripts/headless-server-proof.sh"), "utf8");
    const begin = shell.indexOf("umask 077");
    const setup = shell.indexOf("command -v docker");
    const launch = shell.indexOf("\nstage=6\n");
    if (!(begin > 0 && setup > begin && launch > setup)) throw Error("Controller boundaries changed");
    const profile = realpathSync(mkdtempSync(join(tmpdir(), "ocw-headless-proof.")));
    try {
      const fixture = [
        "set -euo pipefail",
        'NAME="ocw-headless-proof-456"',
        shell.slice(begin, setup),
        'WORK="$TMPDIR"',
        'WORK_ID="$(owned_root "$WORK")"',
        'container_id="$(printf "%064d" 1)"',
        `docker() { case "$1" in inspect) echo "$container_id";; rm) ${cleanup};; *) return 1;; esac; }`,
        "pnpm() {",
        'printf "private synthetic output %s" "$WORK" >&2',
        worker,
        "}",
        before,
        shell.slice(launch),
      ].join("\n");
      const result = spawnSync("bash", ["-c", fixture], {
        cwd: join(import.meta.dirname, "../.."),
        env: {
          PATH: process.env.PATH,
          TMPDIR: profile,
          OCW_E2E_BASE_URL: "http://127.0.0.1:7189",
          OCW_E2E_API_URL: "http://127.0.0.1:7190",
        },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(result.stderr === "").toBe(true);
      expect(result.stdout.includes(profile) || result.stdout.includes("private synthetic")).toBe(false);
      expect(existsSync(profile)).toBe(kept);
      return { status: result.status, label: result.stdout };
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
  const marker = 'printf "1\\n" >"$WORK/provider-unavailable"';
  it("rejects a failed worker even after an exact provider marker", () => {
    expect(runController(`${marker}\nreturn 1`)).toEqual({
      status: 1,
      label: "Headless proof failed at stage 7.\n",
    });
  });

  const acknowledgment = 'printf "1\\n" >"$WORK/reporter-clean"';
  const both = `${marker}\n${acknowledgment}`;
  const failed = { status: 1, label: "Headless proof failed at stage 7.\n" };
  const cleanupFailed = { status: 1, label: "Headless proof cleanup incomplete.\n" };

  it.each([
    ["missing marker", acknowledgment],
    ["missing reporter", marker],
    ["failed worker with reporter", `${both}\nreturn 1`],
    ["worker exits 78", `${both}\nreturn 78`],
    ["worker interrupted", `${both}\nexec bash -c 'kill -TERM "$$"'`],
    ["malformed bytes", `${both}\nprintf "\\0" >>"$WORK/provider-unavailable"`],
    ["truncated marker", `${both}\nprintf 1 >"$WORK/provider-unavailable"`],
    ["permissive marker", `${both}\nchmod 644 "$WORK/provider-unavailable"`],
    ["linked marker", `${acknowledgment}\nln -s reporter-clean "$WORK/provider-unavailable"`],
    ["hardlinked marker", `${acknowledgment}\nln "$WORK/reporter-clean" "$WORK/provider-unavailable"`],
    ["malformed report", `${both}\nprintf extra >>"$WORK/reporter-clean"`],
    ["permissive directory", `${both}\nchmod 755 "$WORK"`],
    ["capture", `${both}\nmkdir "$WORK/results" && touch "$WORK/results/screenshot.png"`],
    ["contradictory completion", `${both}\ntouch "$WORK/complete"`],
    ["dangling completion", `${both}\nln -s absent "$WORK/complete"`],
    ["bad metadata", `${both}\nmkdir "$WORK/results" && touch "$WORK/results/.last-run.json"`],
    ["unexpected approval", `${both}\ntouch "$WORK/reviewed"`],
  ])("rejects %s", (_label, outcome) => {
    expect(runController(outcome)).toEqual(failed);
  });
  it("rejects a marker already present before launch", () => {
    expect(runController(acknowledgment, "true", marker)).toEqual({
      status: 1,
      label: "Headless proof failed at stage 6.\n",
    });
  });
  it("rejects a timeout even with complete evidence", () => {
    expect(
      runController(`${both}\ncommand sleep 1`, "true", "sleep() { SECONDS=$((SECONDS + 241)); }"),
    ).toEqual(failed);
  });
  it("rejects either cleanup failure after a clean worker", () => {
    expect(runController(both, "false")).toEqual(cleanupFailed);
    expect(runController(both, "true", 'WORK_ID="changed"', true)).toEqual(cleanupFailed);
    expect(runController(both, "true", "rm() { return 1; }", true)).toEqual(cleanupFailed);
  });

  // Run the actual private reporter in the synthetic worker. Hooks may fail
  // after the test wrote a valid refusal. No Playwright or guest process runs.
  function report(scenario: string) {
    return runController(
      `node --input-type=module -e '
      import Reporter from "./e2e/support/headless-reporter.ts";
      import { recordHeadlessEvidence } from "./e2e/support/headless-profile.ts";
      const reporter = new Reporter();
      const scenario = process.argv[1];
      const issue = {message:"private synthetic failure"};
      for (const name of ["setup","headless"]) {
        const use = { trace:"off", video:"off", screenshot:"off" };
        const test = {parent:{project:()=>({name, retries:0, use})}, expectedStatus:"passed",
          location:{file:name==="setup"?"setup.spec.ts":"headless-server.proof.ts"}};
        const result = {status:"passed", retry:0, errors:[], attachments:[], stdout:[], stderr:[]};
        if (name === "headless") {
          recordHeadlessEvidence(process.env, "provider-unavailable");
          if (scenario === "duplicate marker") recordHeadlessEvidence(process.env, "provider-unavailable");
          if (scenario === "missing case") continue;
          if (scenario === "trace") use.trace="on";
          if (scenario === "retry") result.retry=1;
          if (scenario === "attachment") result.attachments.push(issue);
          if (scenario === "unexpected output") result.stdout.push(issue.message);
          if (scenario === "skip") result.status="skipped";
          if (scenario === "test error") result.errors.push(issue);
          if (scenario === "duplicate") reporter.onTestEnd(test,result);
          if (scenario === "afterAll")
            reporter.onStepEnd(test,result,{category:"hook", title:"afterAll", error:issue, attachments:[]});
        }
        reporter.onTestEnd(test,result);
      }
      const end = await reporter.onEnd({status:scenario === "teardown"?"failed":"passed"});
      const dir = process.env.OCW_HEADLESS_ROOT + "/results";
      const fs = await import("node:fs");
      fs.mkdirSync(dir, {mode:0o700});
      fs.writeFileSync(dir+"/.last-run.json", JSON.stringify({status:"passed", failedTests:[]}, null, 2), {mode:0o600});
      if (scenario === "late error") reporter.onError(issue);
      if (scenario === "late output") reporter.onStdErr(issue.message);
      await reporter.onExit();
      if (end?.status === "failed") process.exitCode=1;
    ' "${scenario}"`,
    );
  }
  it("returns only unavailable after two passed cases, clean hooks, reporter and cleanup", () => {
    expect(report("clean")).toEqual({
      status: 78,
      label: "Headless proof blocked. Protected service identity unavailable.\n",
    });
  });
  it.each([
    "afterAll",
    "teardown",
    "missing case",
    "trace",
    "retry",
    "attachment",
    "unexpected output",
    "skip",
    "test error",
    "duplicate",
    "duplicate marker",
    "late error",
    "late output",
  ])("rejects reporter condition %s after the provider marker exists", (scenario) => {
    expect(report(scenario)).toEqual(failed);
  });

  it("accepts only the runner's private directory and isolated origins", async () => {
    const { headlessOutput } = await import("./headless-profile");
    const profile = realpathSync(mkdtempSync(join(tmpdir(), "ocw-headless-proof.")));
    const input = {
      OCW_HEADLESS_ROOT: profile,
      OCW_KEYS_PRIVATE: "1",
      PROOF_CONTAINER: "ocw-headless-proof-456",
      OCW_E2E_BASE_URL: "http://127.0.0.1:7189",
      OCW_E2E_API_URL: "http://127.0.0.1:7190",
    };
    try {
      expect(headlessOutput(input)).toBe(join(profile, "results"));
      for (const change of [
        { OCW_HEADLESS_ROOT: tmpdir() },
        { OCW_KEYS_PRIVATE: "0" },
        { OCW_E2E_API_URL: "https://elsewhere.invalid" },
        { OCW_E2E_BASE_URL: "http://127.0.0.1:7189/?pair=ABCD-EFGH" },
        { OCW_E2E_BASE_URL: input.OCW_E2E_API_URL },
        { PROOF_CONTAINER: "another-container" },
      ])
        expect(() => headlessOutput({ ...input, ...change })).toThrow("Private headless run required");
      chmodSync(profile, 0o755);
      expect(() => headlessOutput(input)).toThrow("Private headless run required");
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
  it("rejects an incomplete setup stream, registration or a nonzero request count", async () => {
    const { guestResult, unpairedGuest } = await import("./headless-profile");
    const child = { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    const noFiles = guestResult(child);
    const counts = guestResult({ ...child, stdout: Buffer.from("0\n200") });
    expect(unpairedGuest(noFiles, counts)).toBe(true);
    expect(unpairedGuest({ ...noFiles, code: 1 }, counts)).toBe(false);
    expect(unpairedGuest(noFiles, { ...counts, code: 1 })).toBe(false);
    for (const output of ["1\n200", "0\n403", "0", "", "0\n200\n"]) {
      expect(unpairedGuest(noFiles, { ...counts, output })).toBe(false);
    }
    for (const observation of [
      { ...child, signal: "SIGTERM" as const },
      { ...child, status: null },
      { ...child, error: new Error("private synthetic overflow") },
      { ...child, stderr: Buffer.alloc(1025) },
      { ...child, stdout: Buffer.alloc(1025) },
    ])
      expect(() => guestResult(observation)).toThrow("Incomplete guest command");
  });
  it("accepts only the complete protected-provider refusal and no stdout", async () => {
    const { classifySetup } = await import("./headless-profile");
    const refused =
      "A protected device key is required. Unlock the key store or contact your service administrator.";
    const canary = "synthetic marker ABCD-EFGH https://example.invalid/path";
    expect(classifySetup(1, `${refused}\n`)).toBe("provider-unavailable");
    expect(classifySetup(0, `${refused}\n`)).toBe("failed");
    expect(classifySetup(null, `${refused}\n`)).toBe("failed");
    expect(classifySetup(1, `${refused}\n`, "User code ABCD-EFGH\n")).toBe("failed");
    for (const text of [
      canary,
      refused + canary,
      "",
      `${canary}\n${refused}`,
      refused,
      `${refused}\n\n`,
      `${refused}\r\n`,
      `${refused}\n${" ".repeat(1024)}${canary}`,
    ]) {
      expect(classifySetup(1, text)).toBe("failed");
      expect(classifySetup(0, text)).toBe("failed");
    }
  });
  it("counts and refuses pairing starts in the guest without forwarding a request", () => {
    const shell = readFileSync(join(import.meta.dirname, "../../scripts/headless-server-proof.sh"), "utf8");
    const source = shell.match(/docker exec -d -u node "\$NAME" node -e '([^']+)' "\$API_PORT"/u)?.[1];
    if (!source) throw new Error("Missing guest observer");
    // Substitute the HTTP transport before starting the real observer. No
    // socket is opened, and forwarding even one pairing attempt fails.
    const fakeHttp = String.raw`
      const assert = require("node:assert/strict");
      let ran = false;
      const transport = require("node:http");
      transport.get = () => assert.fail();
      transport.createServer = handle => ({
        on() {},
        listen(port, host) {
          assert.equal(host, "127.0.0.1");
          function request(method, url) {
            let status = 200, body = "";
            handle({method,url,resume(){}}, {
              writeHead(code) { status=code; return this; },
              end(value) { body=value ?? ""; }
            });
            return [status, body];
          }
          const count = () => request("GET", "/_ocw-proof-count");
          assert.deepEqual(count(), [200, "0\n"]);
          for (const route of ["pairings", "enroll"]) {
            assert.deepEqual(request("POST", "/api/v1/devices/"+route), [403,""]);
          }
          assert.deepEqual(count(), [200, "2\n"]);
          ran = true;
        },
      });
    `;
    const child = spawnSync(process.execPath, ["-e", `${fakeHttp}${source}\nassert.ok(ran);`, "7190"], {
      timeout: 5000,
      env: {},
    });
    expect(child.status === 0 && !child.stdout.length && !child.stderr.length).toBe(true);
  });
  it("uses private output on every path through the server proof", () => {
    const shell = readFileSync(join(import.meta.dirname, "../../scripts/headless-server-proof.sh"), "utf8");
    const spec = readFileSync(join(import.meta.dirname, "../proof/headless-server.proof.ts"), "utf8");
    const config = readFileSync(join(import.meta.dirname, "../playwright.proof.config.ts"), "utf8");
    expect(
      /setup\.log|run\.log|install\.log|ocw-proof-npm\.log|PROOF_KEEP_LOG|PROOF_PAIR_URL|PAIR_URL=|OCW_INSTALL_ALLOW_HTTP/.test(
        shell,
      ),
    ).toBe(false);
    expect(spec).not.toMatch(/\["cat",.*device-token|PROOF_PAIR_URL|doctor\.stderr/);
    expect(config).toContain("privateOptions");
    expect(config).toContain("headless-reporter");
    expect(spec).toContain('from "../support/keys-test"');
    expect(spec).toContain("checkUnpaired()");
    expect(spec).toContain("/_ocw-proof-count");
    expect(spec).not.toMatch(
      /pair-approve|pair-candidate-key|followPairingLink|startDaemon|shareDevice|revoke/,
    );
    expect(shell).not.toMatch(/browser-ready|Headless proof passed|PROOF_BROWSER_ZIP|--no-sandbox/);
  });
  it("builds a service for the guest architecture before checking the served bytes", () => {
    const script = readFileSync(join(import.meta.dirname, "../../scripts/headless-server-proof.sh"), "utf8");
    const build = script.indexOf(
      "--require-checkout-matrix --checkout-matrix apps/local-runtime/native/checkout/service-inputs.json",
    );
    expect(build).toBeGreaterThan(0);
    expect(script.indexOf("SERVED_SHA=")).toBeGreaterThan(build);
    expect(script).toContain("install.sha256 !== process.argv[1]");
    expect(script).toContain("docker run --pull never");
    expect(script).toContain('digest("ocw-runtime.mjs") !== process.argv[1]');
    expect(script).toContain('digest("npm-shrinkwrap.json") !== process.argv[4]');
    expect(script).toContain('digest("ocw-checkout") !== helper.sha256');
    expect(script).toContain("--omit=optional --ignore-scripts");
  });
});

it.each([false, true])(
  "holds one signed file response and retires old selections on lease replacement, downgrade and disconnect (prompts %s)",
  async (capturePrompts) => {
    type Fixture = Awaited<ReturnType<typeof signedDeviceFixture>>;
    type Peer = Parameters<Fixture["prove"]>[0];
    const runtime = createRequire(join(import.meta.dirname, "../../apps/local-runtime/package.json"));
    const { WebSocketServer } = runtime("ws") as {
      WebSocketServer: new (options: {
        host: string;
        port: number;
      }) => EventEmitter & { address(): AddressInfo; close(callback: () => void): void; clients: Set<Peer> };
    };
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const port = server.address().port;
    const fixture = await signedDeviceFixture(`http://127.0.0.1:${port}`);
    const seen: DeviceToServerFrame[] = [];
    let socket: Peer | undefined;
    const send = (frame: unknown) => socket!.send(JSON.stringify(frame));
    server.on("connection", (peer: Peer, req: Parameters<Fixture["prove"]>[1]) => {
      const accept = fixture.prove(peer, req);
      peer.once("message", (raw) => {
        accept(JSON.parse(String(raw)));
        if (peer.readyState !== 1) return;
        socket = peer;
        peer.on("message", (data) => {
          const frame = DeviceToServerFrame.parse(JSON.parse(String(data)));
          seen.push(frame);
          if (frame.type === "hello") {
            send({
              type: "welcome",
              deviceId: fixture.binding.deviceId,
              organizationId: fixture.binding.organizationId,
              checkout: 1,
              resume: 1,
              eventReceipts: 1,
              sessionFiles: 1,
              promptFileRefs: 1,
            });
          }
          if (frame.type === "resume")
            send({
              type: "resume.ack",
              cursors: (frame.sessions ?? []).map((sessionId) => ({ sessionId, localSeq: 2 })),
            });
          if (frame.type === "event")
            send({ type: "event.ack", sessionId: frame.sessionId, localSeq: frame.localSeq });
        });
      });
    });
    const file = "docs/Design 文.md";
    const sessionId = randomUUID();
    const localId = "lp_fixture";
    const options = { sessionFiles: true, promptFileRefs: true, paths: [file, "README.md"] };
    let peer: ReturnType<typeof createFileFixture> | undefined;
    try {
      peer = createFileFixture({
        url: `ws://127.0.0.1:${port}/runtime/ws`,
        getSignedCredential: fixture.credential,
        name: "Files",
        projectName: "Example",
        localId,
        ...options,
        ...(capturePrompts ? { capturePrompts: true as const } : {}),
      });
      await peer.start();
      expect(fixture.counts.proofs).toBe(1);
      expect(seen[0]).toMatchObject({ type: "hello", checkout: 1, sessionFiles: 1, promptFileRefs: 1 });
      const start = {
        type: "command",
        id: randomUUID(),
        sessionId,
        kind: "session.start",
        payload: { projectLocalId: localId, runtime: "claude-code", checkout: 1 },
      };
      send({
        ...start,
        id: randomUUID(),
        sessionId: randomUUID(),
        payload: { ...start.payload, projectLocalId: "other" },
      });
      send(start);
      await vi.waitFor(() =>
        expect(seen.some((f) => f.type === "event" && f.event.type === "session.started")).toBe(true),
      );
      const started = seen.filter((f) => f.type === "event" && f.event.type === "session.started");
      expect(started).toHaveLength(1);
      const event = started[0]!;
      if (event.type !== "event" || event.event.type !== "session.started" || !event.event.checkoutGeneration)
        throw Error("Missing admitted checkout");
      const generation = event.event.checkoutGeneration;
      expect(event).toMatchObject({ sessionId, localSeq: 1, event: { startCommandId: start.id } });
      const search = { kind: "search", prefix: "docs/" };
      const request = (query: unknown, checkoutGeneration = generation) => ({
        type: "session.files.query",
        sessionId,
        checkoutGeneration,
        requestId: randomUUID(),
        deadline: new Date(Date.now() + 4500).toISOString(),
        query,
      });
      const results = () => seen.filter((f) => f.type === "session.files.result");
      const issue = async (frame: ReturnType<typeof request>) => {
        const index = results().length;
        send(frame);
        await vi.waitFor(() => expect(results().length).toBe(index + 1));
        const reply = SessionFilesResultFrame.parse(results()[index]);
        expect(reply).toMatchObject({
          requestId: frame.requestId,
          sessionId: frame.sessionId,
          checkoutGeneration: frame.checkoutGeneration,
          deadline: frame.deadline,
        });
        return reply.result;
      };
      const answer = await issue(request(search));
      if (!answer.ok) throw Error("Search refused");
      expect(answer.files.map((f) => f.path)).toEqual([file]);
      const exact = { kind: "validate", selection: answer.files[0]! };
      const held = peer.holdNext();
      const pending = request(exact);
      send(pending);
      await held;
      expect(results()).toHaveLength(1);
      peer.release();
      await vi.waitFor(() => expect(results()).toHaveLength(2));
      expect(results()[1]).toMatchObject({ requestId: pending.requestId, result: answer });
      const batch = peer.prompts;
      expect(!!batch).toBe(capturePrompts);
      const prompt = { promptId: randomUUID(), text: "Review this" };
      const payload = {
        promptFileRefs: 1,
        checkoutGeneration: generation,
        hostFileRefs: answer.files,
        prompt,
      };
      const issuePrompt = async (payload: unknown, ok: boolean) => {
        const id = randomUUID();
        send({ type: "command", id, sessionId, kind: "prompt", payload });
        await vi.waitFor(() =>
          expect(seen.some((f) => f.type === "ack" && f.commandId === id && f.ok === ok)).toBe(true),
        );
      };
      await issuePrompt({ ...payload, checkoutGeneration: randomUUID() }, false);
      await issuePrompt(payload, capturePrompts);
      if (batch) {
        expect(batch.count()).toBe(1);
        expect(batch.matches(prompt.promptId, prompt.text, [file], 0)).toBe(true);
        batch.complete();
        await vi.waitFor(() =>
          expect(
            seen.some(
              (f) =>
                f.type === "event" &&
                f.event.type === "prompt.completed" &&
                f.event.promptId === prompt.promptId,
            ),
          ).toBe(true),
        );
      }
      peer.rename(file, "docs/New name.md");
      expect(await issue(request(exact))).toEqual({ ok: false, reason: "unavailable" });
      peer.deny(true);
      expect(await issue(request(search))).toEqual({ ok: false, reason: "unavailable" });
      peer.deny(false);
      const stale = peer.holdNext();
      send(request(search));
      await stale;
      await peer.replaceCheckout(sessionId);
      peer.release();
      const resumed = seen.filter((f) => f.type === "resume").at(-1);
      const replacement = resumed?.checkouts?.[0]?.checkoutGeneration;
      expect(replacement).toBeTruthy();
      expect(replacement).not.toBe(generation);
      expect(resumed?.sessions).toEqual([sessionId]);
      expect(fixture.counts.proofs).toBe(2);
      expect(await issue(request(search))).toEqual({ ok: false, reason: "unavailable" });
      expect(await issue(request(exact, replacement))).toEqual({ ok: false, reason: "unavailable" });
      expect(await issue({ ...request(search, replacement), sessionId: randomUUID() })).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(await issue(request(search, replacement))).toMatchObject({
        ok: true,
        files: [{ path: "docs/New name.md" }],
      });
      await peer.reconnect({ sessionFiles: true, promptFileRefs: false });
      expect(seen.filter((f) => f.type === "hello").at(-1)).not.toHaveProperty("promptFileRefs");
      expect(seen.filter((f) => f.type === "resume").at(-1)?.checkouts).toEqual([
        { sessionId, checkoutGeneration: replacement },
      ]);
      await peer.reconnect({ sessionFiles: false, promptFileRefs: true });
      const last = seen.filter((f) => f.type === "hello").at(-1);
      expect(last).not.toHaveProperty("sessionFiles");
      expect(last).not.toHaveProperty("promptFileRefs");
      expect(seen.filter((f) => f.type === "resume").at(-1)).not.toHaveProperty("checkouts");
      await peer.disconnect();
      expect(fixture.counts).toMatchObject({ proofs: 4, failures: 0 });
      expect(results()).toHaveLength(8);
    } finally {
      await peer?.disconnect();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(resolve));
    }
  },
  30_000,
);
