import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PlaywrightTestConfig } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import { pauseCandidateRead, withArtifactReadHeld } from "./artifact-pause";
import {
  type ArtifactProfile,
  artifactOptions,
  assertArtifactProof,
  claimArtifactRun,
  issueArtifactProof,
} from "./artifact-proof";

import {
  artifactChatCounts,
  artifactCounts,
  artifactGenerationCount,
  artifactTransferCount,
  expireArtifactAdmission,
  isolateArtifactActor,
  releaseArtifactActor,
  withArtifactObserver,
} from "./artifact-receipts";

function matches(config: PlaywrightTestConfig, suffix: string, project?: string) {
  const entry = project ? config.projects?.find((row) => row.name === project) : config;
  if (!entry) throw new Error("Missing project");
  const path = `/synthetic/${suffix}`;
  const hit = (pattern: typeof entry.testMatch) =>
    [pattern].flat().some((item) => item instanceof RegExp && item.test(path));
  return (!entry.testMatch || hit(entry.testMatch)) && !hit(entry.testIgnore);
}

it("excludes the new files from the ordinary projects without losing shared regressions", async () => {
  const web = (await import("../playwright.config")).default;
  const desktop = (await import("../../apps/desktop/e2e/playwright.config")).default;
  for (const name of ["desktop", "mobile"]) {
    for (const spec of ["work-zone-artifacts", "chat-work-zone"])
      expect(matches(web, `e2e/tests/${spec}.spec.ts`, name)).toBe(false);
    for (const spec of [
      "work-zone",
      "work-zone-policy",
      "work-zone-visibility",
      "agent-cards",
      "ai-chat-multiplayer-day",
    ])
      expect(matches(web, `e2e/tests/${spec}.spec.ts`, name)).toBe(true);
  }
  expect(matches(desktop, "apps/desktop/e2e/artifact-workspace.e2e.ts")).toBe(false);
  expect(matches(desktop, "apps/desktop/e2e/workspace-session.e2e.ts")).toBe(true);
});

function discover(config: PlaywrightTestConfig, directory: string, project?: string) {
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => /\.(spec|e2e)\.ts$/u.test(name) && matches(config, `${directory}/${name}`, project))
    .sort();
}

const temp: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});
function scratch() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "artifact-test-"));
  temp.push(dir);
  return dir;
}
function fixture(profile: ArtifactProfile = "web") {
  const root = join(scratch(), "fresh");
  claimArtifactRun(root);
  const ca = join(root, "proof", "ca.pem");
  writeFileSync(ca, "synthetic-test-ca", { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    OCW_ART_PROOF: "1",
    PRIVATE_RUN_DIR: root,
    OCW_ART_PROFILE: profile,
    OCW_ART_REVISION: "a".repeat(64),
    OCW_ART_BUILD: "b".repeat(64),
    OCW_ART_RUN: randomBytes(16).toString("hex"),
    OCW_ART_PIN: randomBytes(32).toString("base64"),
    NODE_EXTRA_CA_CERTS: ca,
    OCW_SETUP_TOKEN: randomBytes(32).toString("hex"),
    OCW_CELL_TOKEN: randomBytes(32).toString("hex"),
    OCW_E2E_ADMIN_EMAIL: "admin@ocw.test",
    OCW_E2E_ADMIN_PASSWORD: randomBytes(12).toString("hex"),
    OCW_E2E_API_URL: profile === "web" ? "http://127.0.0.1:6210" : "https://localhost:6243",
    OCW_E2E_BASE_URL: profile === "web" ? "http://127.0.0.1:6211" : "https://localhost:6243",
    OCW_S3_ENDPOINT: profile === "web" ? "https://127.0.0.1:6244" : "http://garage:3900",
    OCW_S3_PUBLIC_URL: profile === "web" ? "https://127.0.0.1:6244" : "https://localhost:6243",
  };
  issueArtifactProof(profile, env);
  return { root, env };
}
function applyEnv(env: NodeJS.ProcessEnv) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}
it("limits the private web observer to bound synthetic references and numeric receipts", async () => {
  const { root, env } = fixture();
  const dir = join(root, "proof");
  const before = readdirSync(dir);
  const sessionId = randomUUID(),
    userId = randomUUID(),
    tag = randomUUID();
  const counts = { published: 1, created: 1, shared: 1, audit: 1, unsafe: 0 };
  const ref = {
    sessionId,
    ownerId: userId,
    recipientId: randomUUID(),
    transferId: randomUUID(),
    artifactId: randomUUID(),
    operationId: randomUUID(),
  };
  const calls: string[] = [];
  await expect(artifactTransferCount(sessionId)).rejects.toThrow();
  applyEnv(env);
  await withArtifactObserver(
    env,
    async (input) => {
      calls.push(input.kind);
      if (input.kind === "transfers") return { count: 2 };
      if (input.kind === "generations") return { count: 0 };
      if (input.kind === "counts") return counts;
      return { ok: true };
    },
    async () => {
      expect(await artifactTransferCount(sessionId)).toBe(2);
      await expect(
        artifactChatCounts({ conversationId: randomUUID(), ownerId: userId, viewerId: tag }),
      ).rejects.toThrow();
      expect(await artifactGenerationCount(randomUUID(), userId)).toBe(0);
      expect(await artifactCounts(ref)).toEqual(counts);
      await isolateArtifactActor(userId, tag);
      await releaseArtifactActor(userId, tag);
      await expireArtifactAdmission({ sessionId, requesterId: userId, admissionId: randomUUID() });
      await expect(artifactTransferCount("not an id")).rejects.toThrow();
      await expect(artifactCounts({ ...ref, ...{ extra: tag } })).rejects.toThrow();
      vi.stubEnv("OCW_ART_RUN", randomBytes(16).toString("hex"));
      await expect(artifactTransferCount(sessionId)).rejects.toThrow();
    },
  );
  expect(calls).toEqual(["transfers", "generations", "counts", "isolate", "release", "expire"]);
  expect(readdirSync(dir)).toEqual(before);
});

it("keeps the Compose observer read-only and separate from web fixture controls", async () => {
  const { root, env } = fixture("compose");
  applyEnv(env);
  const counts = { published: 1, created: 1, shared: 1, audit: 1, unsafe: 0 };
  const chat = { conversationId: randomUUID(), ownerId: randomUUID(), viewerId: randomUUID() };
  const ref = {
    sessionId: randomUUID(),
    ownerId: chat.ownerId,
    recipientId: chat.viewerId,
    transferId: randomUUID(),
    artifactId: randomUUID(),
    operationId: randomUUID(),
  };
  const calls: string[] = [];
  await withArtifactObserver(
    env,
    async (input) => {
      calls.push(input.kind);
      return input.kind === "counts" ? counts : { generations: 3, queued: 0, usage: 4 };
    },
    async () => {
      expect(await artifactChatCounts(chat)).toEqual({ generations: 3, queued: 0, usage: 4 });
      expect(await artifactCounts(ref)).toEqual(counts);
      await expect(artifactGenerationCount(chat.conversationId, chat.ownerId)).rejects.toThrow();
      await expect(isolateArtifactActor(chat.ownerId, chat.viewerId)).rejects.toThrow();
      await expect(releaseArtifactActor(chat.ownerId, chat.viewerId)).rejects.toThrow();
      await expect(
        expireArtifactAdmission({
          sessionId: ref.sessionId,
          requesterId: chat.ownerId,
          admissionId: randomUUID(),
        }),
      ).rejects.toThrow();
      await expect(artifactChatCounts({ ...chat, viewerId: chat.ownerId })).rejects.toThrow();
      vi.stubEnv("OCW_ART_PROFILE", "web");
      await expect(artifactCounts(ref)).rejects.toThrow();
    },
  );
  expect(calls).toEqual(["chat", "counts"]);
  expect(existsSync(join(root, "proof", "obs"))).toBe(false);
});

it("rejects missing, extra and non-numeric Compose counts", async () => {
  const { env } = fixture("compose");
  applyEnv(env);
  const chat = { conversationId: randomUUID(), ownerId: randomUUID(), viewerId: randomUUID() };
  for (const bad of [
    { generations: 0, queued: 0 },
    { generations: 0, queued: 0, usage: 0, extra: 1 },
    { generations: "3", queued: 0, usage: 3 },
    { generations: 3, queued: 0, usage: -1 },
  ]) {
    await withArtifactObserver(
      env,
      async () => bad,
      async () => {
        await expect(artifactChatCounts(chat)).rejects.toThrow(/^Artifact observation failed$/u);
      },
    );
  }
});

it("refuses malformed or overbroad receipts, hides handler errors and releases on failure", async () => {
  const { root, env } = fixture();
  applyEnv(env);
  const answers = [{ count: -1 }, { count: 1.5 }, { count: 1, label: "unwanted" }];
  await expect(
    withArtifactObserver(
      env,
      async () => {
        if (answers.length) return answers.shift();
        throw new Error("unwanted handler details");
      },
      async () => {
        for (let i = 0; i < 4; i++)
          await expect(artifactTransferCount(randomUUID())).rejects.toThrow(/^Artifact observation failed$/u);
        throw new Error("end of fixture");
      },
    ),
  ).rejects.toThrow("end of fixture");
  expect(existsSync(join(root, "proof", "obs"))).toBe(false);
});

it("binds one selected read to the private web proof and cleans up a failed caller", async () => {
  const { root, env } = fixture();
  const proof = join(root, "proof");
  const original = readdirSync(proof);
  applyEnv(env);
  let flowed = false;
  await withArtifactReadHeld(2, async ({ held, release }) => {
    await pauseCandidateRead(proof);
    const waiting = pauseCandidateRead(proof).then(() => {
      flowed = true;
    });
    await held();
    expect(flowed).toBe(false);
    await expect(withArtifactReadHeld(1, async () => {})).rejects.toThrow();
    await release();
    await waiting;
    expect(flowed).toBe(true);
  });
  expect(readdirSync(proof)).toEqual(original);
  let stopped: Promise<void> | undefined;
  await expect(
    withArtifactReadHeld(1, async ({ held }) => {
      stopped = pauseCandidateRead(proof);
      await held();
      throw new Error("caller stopped");
    }),
  ).rejects.toThrow("caller stopped");
  await expect(stopped).rejects.toThrow("interrupted");
  await expect(withArtifactReadHeld(1, async () => {})).rejects.toThrow("Expected a paused");
  expect(readdirSync(proof)).toEqual(original);
  vi.stubEnv("OCW_ART_PROFILE", "desktop");
  await expect(withArtifactReadHeld(1, async () => {})).rejects.toThrow("receipt");
  expect(readdirSync(proof)).toEqual(original);
});

it("refuses an indirect, non-private or malformed read marker", async () => {
  const { root, env } = fixture();
  applyEnv(env);
  const proof = join(root, "proof");
  const dir = join(proof, "read-pause");
  const other = scratch();
  symlinkSync(other, dir);
  await expect(pauseCandidateRead(proof)).rejects.toThrow("directory");
  expect(readdirSync(other)).toEqual([]);
  rmSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  const marker = join(dir, "1");
  writeFileSync(marker, "invalid", { mode: 0o600 });
  await expect(pauseCandidateRead(proof)).rejects.toThrow("Invalid read pause");
  writeFileSync(marker, "");
  chmodSync(marker, 0o644);
  await expect(pauseCandidateRead(proof)).rejects.toThrow("proof");
  expect(readdirSync(dir)).toEqual(["1"]);
});

it("admits only the reviewed web and Electron files with the selected reporter", async () => {
  for (const profile of ["web", "desktop"] as const) {
    const { root, env } = fixture(profile);
    applyEnv(env);
    const config =
      profile === "web"
        ? (await import("../playwright.config")).default
        : (await import("../../apps/desktop/e2e/playwright.config")).default;
    expect(config).toMatchObject({
      outputDir: join(root, profile),
      preserveOutput: "never",
      retries: 0,
      workers: 1,
      forbidOnly: true,
      use: { trace: "off", video: "off", screenshot: "off" },
    });
    expect(config.reporter).toEqual([[expect.stringMatching(/artifact-proof\.ts$/)]]);
    if (profile === "web") {
      expect(matches(config, "e2e/tests/setup.spec.ts", "setup")).toBe(true);
      for (const project of ["desktop", "mobile"]) {
        const required = [
          "work-zone-artifacts",
          "chat-work-zone",
          "work-zone",
          "work-zone-policy",
          "work-zone-visibility",
          "agent-cards",
          "ai-chat-multiplayer-day",
        ];
        expect(discover(config, "e2e/tests", project)).toEqual(
          required.map((spec) => `${spec}.spec.ts`).sort(),
        );
        for (const spec of required) expect(matches(config, `e2e/tests/${spec}.spec.ts`, project)).toBe(true);
        for (const spec of [
          "setup",
          "messaging-public",
          "chmu-agent",
          "work-zone-visibility-marker",
          "work-zone-artifacts-other",
        ])
          expect(matches(config, `e2e/tests/${spec}.spec.ts`, project)).toBe(false);
      }
    } else {
      expect(discover(config, "apps/desktop/e2e")).toEqual(["artifact-workspace.e2e.ts"]);
      expect(matches(config, "apps/desktop/e2e/artifact-workspace.e2e.ts")).toBe(true);
      expect(matches(config, "apps/desktop/e2e/workspace-session.e2e.ts")).toBe(false);
    }
    expect(process.env.OCW_E2E_SCREENSHOT_SPECS).toBeUndefined();
    expect(process.env.PLAYWRIGHT_NO_COPY_PROMPT).toBe("1");
  }
});
it("keeps the shot helper inert with explicit synthetic setup", async () => {
  const { env } = fixture();
  applyEnv(env);
  await import("../playwright.config");
  const { shot, SETUP_TOKEN } = await import("../tests/env");
  expect(SETUP_TOKEN).toBe(env.OCW_SETUP_TOKEN);
  await shot(
    new Proxy({} as Parameters<typeof shot>[0], {
      get() {
        throw Error("capture");
      },
    }),
    "never",
  );
});
it("refuses direct filters, incomplete profiles, collisions and unsafe overrides before selection", () => {
  const { root, env } = fixture();
  for (const path of [
    "e2e/tests/chat-work-zone.spec.ts:42",
    "work-zone-artifacts",
    "--grep=artifact-workspace",
    "scenario-a.spec.ts",
    "--grep=B5",
    "--grep=AI return",
  ]) {
    expect(() => artifactOptions("web", {}, ["test", path])).toThrow();
  }
  for (const bad of [
    "--reporter=list",
    "--trace=retain-on-failure",
    "--output=.",
    "--workers=2",
    "--project=mobile",
    "--retries=1",
    "--grep=anything",
    "--list",
    "--no-deps",
    "--debug",
    "--test-list=unsafe",
    "other.spec.ts",
  ])
    expect(() => artifactOptions("web", env, ["test", bad])).toThrow();
  expect(() =>
    artifactOptions("web", env, [
      "test",
      "-c",
      "e2e/playwright.config.ts",
      "--workers=1",
      "--retries=0",
      "--trace=off",
      `--output=${root}/web`,
      "--project=desktop",
      "--project=mobile",
      "e2e/tests/work-zone-policy.spec.ts",
    ]),
  ).not.toThrow();
  for (const key of [
    "OCW_KEYS_PRIVATE",
    "OCW_CHMU_EVIDENCE",
    "OCW_E2E_MESSAGING",
    "OCW_MINI_APP_PROOF_KEY",
    "OCW_E2E_SCREENSHOT_DIR",
    "OCW_E2E_SCREENSHOT_SPECS",
    "OCW_E2E_JSON_REPORT",
    "OCW_E2E_OUTPUT_DIR",
    "PWDEBUG",
    "PLAYWRIGHT_HTML_REPORT",
    "NODE_TLS_REJECT_UNAUTHORIZED",
  ])
    expect(() => artifactOptions("web", { ...env, [key]: "1" }, ["test"])).toThrow();
  for (const key of [
    "OCW_ART_PROOF",
    "PRIVATE_RUN_DIR",
    "OCW_ART_RUN",
    "OCW_ART_REVISION",
    "OCW_ART_BUILD",
    "OCW_ART_PIN",
    "OCW_E2E_BASE_URL",
    "OCW_S3_PUBLIC_URL",
    "OCW_S3_ENDPOINT",
    "OCW_ART_PROFILE",
    "OCW_SETUP_TOKEN",
    "OCW_CELL_TOKEN",
    "OCW_E2E_ADMIN_EMAIL",
    "OCW_E2E_ADMIN_PASSWORD",
    "NODE_EXTRA_CA_CERTS",
  ])
    expect(() => assertArtifactProof("web", { ...env, [key]: "" })).toThrow();
  expect(() => assertArtifactProof("desktop", env)).toThrow();
  expect(() => assertArtifactProof("web", { ...env, OCW_ART_REVISION: "c".repeat(64) })).toThrow();
  expect(() => artifactOptions("web", { OCW_ART_PROOF: "1" }, ["test"])).toThrow();
  expect(() => artifactOptions("web", { OCW_ART_PROOF: "true" }, ["test"])).toThrow();
  expect(() => claimArtifactRun(root)).toThrow();
  expect(() => claimArtifactRun(process.cwd())).toThrow();
  const link = join(scratch(), "alias");
  symlinkSync(root, link);
  expect(() => claimArtifactRun(link)).toThrow();
  mkdirSync(join(root, "web"));
  expect(() => artifactOptions("web", env, ["test"])).toThrow();
  chmodSync(root, 0o755);
  expect(() => assertArtifactProof("web", env)).toThrow();
});
it("rejects a stale, damaged, replaced or absent receipt", () => {
  const { root, env } = fixture();
  const path = join(root, "proof", "web.json");
  const data = readFileSync(path, "utf8");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(data), issuer: -1 }));
  expect(() => assertArtifactProof("web", env)).toThrow();
  writeFileSync(path, JSON.stringify({ ...JSON.parse(data), started: 0 }));
  expect(() => assertArtifactProof("web", env)).toThrow();
  writeFileSync(path, "{");
  expect(() => assertArtifactProof("web", env)).toThrow();
  rmSync(path);
  expect(() => assertArtifactProof("web", env)).toThrow();
  writeFileSync(join(root, "other"), data, { mode: 0o600 });
  symlinkSync(join(root, "other"), path);
  expect(() => assertArtifactProof("web", env)).toThrow();
});

const hostile = "CANARY_private_URL_header";
function play(body: string, before?: (root: string) => void) {
  const { root, env } = fixture();
  const dir = scratch();
  mkdirSync(join(dir, "e2e", "tests"), { recursive: true });
  mkdirSync(join(dir, "e2e", "support"));
  writeFileSync(
    join(dir, "e2e", "support", "artifact-browser.ts"),
    `export function run(){\n throw Error("${hostile}")\n}`,
  );
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(dir, "e2e", "playwright.config.ts"),
    `export { default } from ${JSON.stringify(resolve("e2e/playwright.config.ts"))}`,
  );
  writeFileSync(
    join(dir, "e2e", "tests", "setup.spec.ts"),
    'import { test } from "@playwright/test"; test("setup",async()=>{});',
  );
  writeFileSync(
    join(dir, "e2e", "tests", "work-zone-artifacts.spec.ts"),
    `import { test, expect } from "@playwright/test";\n${body}`,
  );
  before?.(root);
  const result = spawnSync(
    process.execPath,
    [resolve("node_modules/@playwright/test/cli.js"), "test", "-c", "e2e/playwright.config.ts"],
    { cwd: dir, env, encoding: "utf8", timeout: 15000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.stdout + result.stderr).not.toContain(hostile);
  return { result, root, report: join(root, "web-report.json") };
}
it("runs the actual reporter on a failing Playwright assertion without a browser or a payload", () => {
  const { root, result, report } = play(`test("${hostile}", async ({}, info)=>{
    console.error("Authorization: ${hostile}");
    console.log("signed?url=${hostile}");
    await info.attach("${hostile}",{body:Buffer.from("${hostile}"),contentType:"image/png"});
    expect(1,"${hostile}").toBe(2);
  });`);
  expect(result.status).toBe(1);
  const raw = readFileSync(report, "utf8");
  const data = JSON.parse(raw);
  expect(raw).not.toContain(hostile);
  expect(data.stats).toMatchObject({ expected: 1, unexpected: 2, skipped: 0, flaky: 0 });
  expect(data.first).toMatchObject({
    caseId: "artifacts",
    projectName: "desktop",
    code: 6,
    ms: expect.any(Number),
  });
  expect(data.suites[0].specs[0].tests[1].steps).toBeGreaterThan(0);
  expect(existsSync(join(root, "web"))).toBe(false);
  expect(readdirSync(root).some((file) => file.includes(hostile))).toBe(false);
}, 20000);
it("locates the first failing helper even when the worker then fails cleanup", () => {
  const { report, result } = play(`
    import {run} from "../support/artifact-browser";
    test.afterEach(() => { throw Error("${hostile} cleanup") });
    test("${hostile}", () => run());`);
  expect(result.status).toBe(1);
  const raw = readFileSync(report, "utf8");
  expect(raw).not.toContain(hostile);
  expect(raw).not.toContain("artifact-browser");
  const results = JSON.parse(raw).suites[0].specs[0].tests;
  expect(results[0]).not.toHaveProperty("locations");
  for (const row of results.slice(1)) {
    expect(row.locations.slice(0, 2)).toEqual([100002, 5]);
  }
  expect(results).toHaveLength(3);
}, 20000);

it("keeps a first setup error and fails closed on a partial write", () => {
  const early = play(`throw Error("${hostile}");`);
  expect(early.result.status).toBe(1);
  expect(JSON.parse(readFileSync(early.report, "utf8")).first).toMatchObject({ caseId: "setup", code: 0 });
  const partial = play('test("ok",async()=>{});', (root) =>
    writeFileSync(join(root, "web-report.json.part"), "partial"),
  );
  expect(partial.result.status).toBe(1);
  expect(existsSync(partial.report)).toBe(false);
}, 35000);
it("rejects even a successful retry, keeping the first failure", () => {
  const { root, result, report } = play(`test.describe.configure({retries:1});
    test("retry", async ({},info)=>{
      expect(info.retry,"${hostile}").toBe(1);
    });`);
  expect(result.status).toBe(1);
  const data = JSON.parse(readFileSync(report, "utf8"));
  expect(data.first).toMatchObject({ code: 4, caseId: "artifacts", projectName: "desktop" });
  expect(data.stats.flaky).toBe(2);
  expect(JSON.parse(readFileSync(join(root, "web-first.json"), "utf8"))).toEqual(data.first);
}, 20000);

it("keeps ordinary Compose B and requires the guarded A and B manifests with the original projects", async () => {
  vi.stubEnv("OCW_E2E_BASE_URL", "https://localhost:6243");
  for (const enabled of [false, true]) {
    vi.resetModules();
    if (enabled) applyEnv(fixture("compose").env);
    const config = (await import("../playwright.compose.config")).default;
    expect(config.workers).toBe(1);
    expect(config.retries).toBe(0);
    expect(config.projects?.map((p) => p.name)).toEqual(["setup", "desktop", "mobile"]);
    expect(matches(config, "e2e/tests/setup.spec.ts", "setup")).toBe(true);
    for (const project of ["desktop", "mobile"]) {
      const row = config.projects?.find((p) => p.name === project);
      expect(row?.dependencies).toEqual(["setup"]);
      expect(row?.use?.viewport).toEqual(
        project === "desktop" ? { width: 1440, height: 900 } : { width: 390, height: 844 },
      );
      const composeFiles = ["agent-consult.spec.ts", "automations.spec.ts", "scenario-b.spec.ts"];
      if (enabled) composeFiles.push("scenario-a.spec.ts");
      expect(discover(config, "e2e/compose", project)).toEqual(composeFiles.sort());
      expect(discover(config, "e2e/tests", project)).toEqual(
        project === "desktop" ? ["attachments-api.spec.ts"] : [],
      );
      expect(discover(config, "e2e/tests", "setup")).toEqual(["setup.spec.ts"]);
      for (const name of ["scenario-b", "automations", "agent-consult"])
        expect(matches(config, `e2e/compose/${name}.spec.ts`, project)).toBe(true);
      expect(matches(config, "e2e/compose/scenario-a.spec.ts", project)).toBe(enabled);
      expect(matches(config, "e2e/tests/setup.spec.ts", project)).toBe(false);
      expect(matches(config, "e2e/tests/attachments-api.spec.ts", project)).toBe(project === "desktop");
      if (enabled) expect(matches(config, "e2e/compose/unreviewed.spec.ts", project)).toBe(false);
    }
    if (enabled) {
      expect(config.reporter).toEqual([[expect.stringMatching(/artifact-proof\.ts$/)]]);
      expect(config.use).toMatchObject({
        trace: "off",
        screenshot: "off",
        video: "off",
        ignoreHTTPSErrors: false,
      });
    } else expect(config.reporter).toEqual([["list"], ["json", expect.any(Object)]]);
  }
});

it("refuses explicit A, B5, return or Desktop selection without a validated scoped runner", () => {
  for (const [config, filter] of [
    ["e2e/playwright.compose.config.ts", "e2e/compose/scenario-a.spec.ts"],
    ["e2e/playwright.compose.config.ts", "--grep=B5"],
    ["e2e/playwright.compose.config.ts", "--grep=return"],
    ["e2e/playwright.config.ts", "e2e/tests/work-zone-artifacts.spec.ts"],
    ["apps/desktop/e2e/playwright.config.ts", "artifact-workspace.e2e.ts"],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        'process.argv=["node","playwright","test","-c",process.argv[1],process.argv[2]]; await import("./"+process.argv[4]);',
        config,
        filter,
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: { PATH: process.env.PATH, OCW_E2E_BASE_URL: "https://localhost:6243" },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/isolated artifact proof/);
  }
});
