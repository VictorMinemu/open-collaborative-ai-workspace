import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { APIRequestContext } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import { SessionEvent } from "../../packages/contracts/src/session-events";
import { withArtifactResources } from "./artifact-actors";
import {
  assertBuild,
  assertReady,
  claimDesktop,
  grantArtifactFiles,
  measureBuild,
  prepareArtifactStorage,
  sealBuild,
} from "./artifact-desktop";
import { claimArtifactRun, issueArtifactProof } from "./artifact-proof";

const scratch: string[] = [];
const origin = "https://localhost:6243";
const source = "a".repeat(64);
function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "desktop-"));
  scratch.push(dir);
  const root = join(dir, "fresh");
  claimArtifactRun(root);
  const write = (name: string, data: string) => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, data, { mode: 0o600 });
    return file;
  };
  const ca = write("proof/ca.pem", "synthetic-ca");
  const binary = write("electron", "synthetic-electron");
  write("bundle/desktop/dist/main/build-flags.json", JSON.stringify({ releaseBuild: false }));
  write("bundle/desktop/package.json", JSON.stringify({ main: "dist/main/index.cjs" }));
  write("bundle/desktop/dist/main/index.cjs", "main");
  write("bundle/desktop/dist/renderer/workspace/index.html", "renderer");
  write("bundle/local-runtime/ocw-runtime.mjs", "daemon");
  write("bundle/local-runtime/npm-shrinkwrap.json", "lock");
  write(
    "bundle/local-runtime/manifest.json",
    JSON.stringify({
      sha256: createHash("sha256").update("daemon").digest("hex"),
      file: "ocw-runtime.mjs",
      bytes: 6,
      externalLockSha256: createHash("sha256").update("lock").digest("hex"),
    }),
  );
  const stack = {
    revision: source,
    origin,
    project: "ocw-gate-0123456789",
    ca: readFileSync(ca, "utf8"),
    api: "b".repeat(64),
    web: "c".repeat(64),
    garage: "d".repeat(64),
  };
  const build = measureBuild(root, binary, stack);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    OCW_ART_PROOF: "1",
    PRIVATE_RUN_DIR: root,
    OCW_ART_PROFILE: "desktop",
    OCW_ART_REVISION: source,
    OCW_ART_BUILD: sealBuild(build),
    OCW_ART_RUN: randomBytes(16).toString("hex"),
    OCW_ART_PIN: randomBytes(32).toString("base64"),
    NODE_EXTRA_CA_CERTS: ca,
    OCW_SETUP_TOKEN: randomBytes(32).toString("hex"),
    OCW_E2E_ADMIN_EMAIL: "admin@ocw.test",
    OCW_E2E_ADMIN_PASSWORD: randomBytes(12).toString("hex"),
    OCW_E2E_API_URL: origin,
    OCW_E2E_BASE_URL: origin,
    OCW_S3_ENDPOINT: "http://garage:3900",
    OCW_S3_PUBLIC_URL: origin,
  };
  issueArtifactProof("desktop", env);
  return { root, binary, env, stack, build, write };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@playwright/test");
  vi.resetModules();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
it("rejects direct selection at the Electron entry before opening any fixture", async () => {
  vi.stubEnv("OCW_ART_PROOF", undefined);
  await expect(import("../../apps/desktop/e2e/artifact-workspace.e2e")).rejects.toThrow(/proof|receipt/);
});
it("collects one protected Electron case under the issued desktop receipt", async () => {
  const { env } = fixture();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const registrar = vi.fn();
  vi.doMock("@playwright/test", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@playwright/test")>()),
    test: registrar,
  }));
  const config = (await import("../../apps/desktop/e2e/playwright.config")).default;
  expect(config.testMatch).toBeInstanceOf(RegExp);
  expect((config.testMatch as RegExp).test("/apps/desktop/e2e/artifact-workspace.e2e.ts")).toBe(true);
  expect(config.use).toMatchObject({
    trace: "off",
    video: "off",
    screenshot: "off",
    ignoreHTTPSErrors: false,
  });
  await import("../../apps/desktop/e2e/artifact-workspace.e2e");
  expect(registrar).toHaveBeenCalledTimes(1);
  expect(registrar).toHaveBeenCalledWith(expect.any(String), expect.any(Function));
});
it("rejects drift of the renderer, daemon, Electron, controller, API, web, engine and trust root", () => {
  const { root, binary, env, stack, build, write } = fixture();
  expect(() => assertBuild(build, env)).not.toThrow();
  for (const field of [
    "renderer",
    "daemon",
    "electron",
    "adapter",
    "api",
    "web",
    "garage",
    "ca",
    "revision",
  ] as const)
    expect(() => assertBuild({ ...build, [field]: "f".repeat(64) }, env)).toThrow();
  expect(() => measureBuild(root, binary, { ...stack, origin: "http://localhost:6243" })).toThrow();
  expect(() => measureBuild(root, binary, { ...stack, api: "b".repeat(12) })).toThrow();
  expect(() => measureBuild(root, binary, { ...stack, project: "default" })).toThrow();
  write("bundle/desktop/dist/renderer/workspace/index.html", "changed");
  expect(() => assertBuild(measureBuild(root, binary, stack), env)).toThrow();
  write("proof/ca.pem", "wrong");
  expect(() => assertBuild(build, env)).toThrow();
});
it("claims a private profile only once and preserves adjacent proof files", () => {
  const { root, env, build } = fixture();
  const lease = claimDesktop(build, env);
  expect(() => claimDesktop(build, env)).toThrow();
  for (const path of [lease.home, lease.profile, lease.project, lease.peer])
    expect(existsSync(path)).toBe(true);
  lease.close();
  expect(existsSync(lease.home)).toBe(false);
  expect(existsSync(join(root, "proof", "desktop.json"))).toBe(true);
});
it("requires distinct authenticated controllers and one project on the one online signed host", () => {
  const ready = {
    owner: "owner",
    controller: "alex",
    organization: "one",
    controllerOrganization: "one",
    device: "host",
    project: "project",
    devices: ["host"],
    projects: ["project"],
    generation: 1,
  };
  expect(() => assertReady(ready)).not.toThrow();
  for (const patch of [
    { controller: "owner" },
    { controllerOrganization: "two" },
    { devices: ["other"] },
    { projects: [] },
    { projects: ["project", "project"] },
    { generation: 0 },
  ])
    expect(() => assertReady({ ...ready, ...patch })).toThrow();
});
it("requires a single successful Electron result bound to this source and build", async () => {
  const { artifactSummary } = await import(
    new URL("../../scripts/gate/compose-gate.mjs", import.meta.url).href
  );
  const identity = {
    profile: "desktop",
    revision: "a".repeat(64),
    build: "b".repeat(64),
    run: "c".repeat(32),
  };
  const row = {
    projectName: "electron",
    caseId: "electron",
    attempt: 1,
    status: "expected",
    ms: 7,
    steps: 1,
  };
  const report = {
    ...identity,
    first: null,
    setup: 1,
    cleanup: 1,
    stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0, duration: 17 },
    suites: [{ specs: [{ tests: [row] }] }],
  };
  expect(artifactSummary(report, identity).projects.electron.expected).toBe(1);
  for (const patch of [
    { cleanup: 0 },
    { first: {} },
    { revision: "d".repeat(64) },
    { build: "d".repeat(64) },
    { run: "d".repeat(32) },
    { profile: "compose" },
  ])
    expect(() => artifactSummary({ ...report, ...patch }, identity)).toThrow();
  for (const patch of [
    { attempt: 2 },
    { status: "skipped" },
    { projectName: "desktop" },
    { caseId: "A" },
    { steps: 0 },
  ]) {
    expect(() =>
      artifactSummary({ ...report, suites: [{ specs: [{ tests: [{ ...row, ...patch }] }] }] }, identity),
    ).toThrow();
  }
});

async function recording() {
  const { root, env, build } = fixture();
  const lease = claimDesktop(build, env);
  const { createRecordingAdapter } = await import("./artifact-desktop");
  const adapter = await createRecordingAdapter(lease.project);
  const events: SessionEvent[] = [];
  const start = { sessionId: randomUUID(), cwd: lease.project, permissionMode: "default" as const };
  const first = { promptId: randomUUID(), text: "First" };
  const next = { promptId: randomUUID(), text: "Next" };
  const sink = (event: SessionEvent) => {
    events.push(SessionEvent.parse(event));
  };
  await adapter.start(start, sink);
  await adapter.prompt(start.sessionId, first);
  return { adapter, events, start, first, next, sink, root, lease };
}
it("records one signed writer, holds the first turn, and creates known bytes only after the exact approval", async () => {
  const { adapter, events, start, first, next, lease } = await recording();
  const session = start.sessionId;
  const target = join(lease.project, "artifact.txt");
  await expect(adapter.prompt(session, next)).rejects.toThrow();
  expect(() => adapter.requestApproval(next.promptId, first.promptId)).toThrow();
  const id = adapter.requestApproval(first.promptId, next.promptId);
  expect(adapter.resolveApproval(session, randomUUID(), "once")).toBe(false);
  expect(adapter.resolveApproval(randomUUID(), id, "once")).toBe(false);
  expect(existsSync(target)).toBe(false);
  expect(events.filter((e) => e.type === "prompt.completed")).toHaveLength(0);
  expect(events.filter((e) => e.type === "approval.requested")).toEqual([
    {
      type: "approval.requested",
      approvalId: id,
      tool: "Write",
      summary: expect.any(String),
      paths: ["artifact.txt"],
    },
  ]);
  expect(adapter.resolveApproval(session, id, "once")).toBe(true);
  expect(adapter.resolveApproval(session, id, "once")).toBe(false);
  const bytes = readFileSync(target);
  expect(bytes.toString()).toBe("Approved rehearsal result.\n");
  expect(adapter.resultDigest).toBe(createHash("sha256").update(bytes).digest("hex"));
  await adapter.prompt(session, next);
  await expect(adapter.prompt(session, next)).rejects.toThrow();
  const terminals = events.filter((e) => e.type === "prompt.completed");
  expect(terminals.map((e) => e.promptId)).toEqual([first.promptId, next.promptId]);
  expect(adaptorEvents(events)).toEqual([
    "prompt.started",
    "approval.requested",
    "approval.resolved",
    "prompt.completed",
    "prompt.started",
    "prompt.completed",
  ]);
});
function adaptorEvents(events: SessionEvent[]) {
  return events
    .map((e) => e.type)
    .filter((type) => type.startsWith("prompt.") || type.startsWith("approval."));
}
it("denies stale, duplicate and misdirected turns, including after stop", async () => {
  const { adapter, start, first, next, sink, root, lease, events } = await recording();
  for (const patch of [{ sessionId: randomUUID() }, { cwd: root }, { permissionMode: "plan" as const }]) {
    await expect(adapter.start({ ...start, ...patch }, sink)).rejects.toThrow();
  }
  const id = adapter.requestApproval(first.promptId, next.promptId);
  expect(adapter.resolveApproval(start.sessionId, id, "deny")).toBe(true);
  expect(adapter.resolveApproval(start.sessionId, id, "once")).toBe(false);
  expect(existsSync(join(lease.project, "artifact.txt"))).toBe(false);
  expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({ isError: true });
  await adapter.stop(start.sessionId);
  await expect(adapter.prompt(start.sessionId, next)).rejects.toThrow();
});
it("never replaces unrelated content or writes after the leased project was exchanged", async () => {
  for (const replace of [false, true]) {
    const { adapter, start, first, next, lease } = await recording();
    const id = adapter.requestApproval(first.promptId, next.promptId);
    const path = join(lease.project, "artifact.txt");
    if (replace) {
      renameSync(lease.project, lease.project + "-original");
      mkdirSync(lease.project, { mode: 0o700 });
    } else writeFileSync(path, "other");
    expect(() => adapter.resolveApproval(start.sessionId, id, "once")).toThrow();
    expect(adapter.resultDigest).toBeUndefined();
    expect(replace ? !existsSync(path) : readFileSync(path, "utf8") === "other").toBe(true);
  }
});
it("rejoins only the same authenticated viewer, device, project, stream and running attempt", async () => {
  const { assertRejoined } = await import("./artifact-desktop");
  const before = {
    viewer: "a",
    login: "b",
    session: "s",
    device: "h",
    project: "p",
    attempt: "u",
    first: "1",
    next: "2",
    approval: "3",
    seq: 7,
  };
  expect(() => assertRejoined(before, { ...before, seq: 8 })).not.toThrow();
  for (const key of Object.keys(before)) {
    expect(() => assertRejoined(before, { ...before, [key]: key === "seq" ? 6 : "other" })).toThrow();
  }
});
it("releases every acquired resource after either setup failure or any teardown refusal", async () => {
  const { withArtifactResources } = await import("./artifact-actors");
  for (const fail of ["first", "last", "release"]) {
    const calls: string[] = [];
    const { root, build, env } = fixture();
    const lease = claimDesktop(build, env);
    await expect(
      withArtifactResources(async (defer) => {
        defer(lease.close);
        defer(() => {
          calls.push("first");
          if (fail === "release") throw Error();
        });
        if (fail === "first") throw Error();
        defer(() => {
          calls.push("daemon");
        });
        defer(() => {
          calls.push("last");
          if (fail === "release") throw Error();
        });
        if (fail === "last") throw Error();
      }),
    ).rejects.toThrow();
    expect(calls).toEqual(fail === "first" ? ["first"] : ["last", "daemon", "first"]);
    expect(existsSync(lease.home)).toBe(false);
    expect(existsSync(join(root, "proof", "desktop.json"))).toBe(true);
  }
});
it("bounds failed releases and continues to the remaining owners", async () => {
  const { withArtifactResources } = await import("./artifact-actors");
  const cleanup = vi.fn();
  await expect(
    withArtifactResources(async (defer) => {
      defer(cleanup);
      defer(() => new Promise<void>(() => {}));
    }, 10),
  ).rejects.toThrow();
  expect(cleanup).toHaveBeenCalledOnce();
});

it("requires the one durable approval response before completing and advancing the queue", async () => {
  const { assertTerminalReceipts } = await import("./artifact-desktop");
  const first = randomUUID(),
    next = randomUUID(),
    approval = randomUUID();
  const events = [
    { type: "prompt.started", promptId: first },
    {
      type: "approval.requested",
      approvalId: approval,
      tool: "Write",
      summary: "Approval",
      paths: ["artifact.txt"],
    },
    { type: "approval.resolved", approvalId: approval, decision: "once" },
    { type: "prompt.completed", promptId: first, usage: { inputTokens: 0, outputTokens: 0 } },
    { type: "prompt.started", promptId: next },
    { type: "prompt.completed", promptId: next, usage: { inputTokens: 0, outputTokens: 0 } },
  ].map((e) => SessionEvent.parse(e));
  function verify(rows: SessionEvent[]) {
    assertTerminalReceipts(
      rows.map((event, i) => ({ event, seq: i + 1 })),
      { first, next, approval },
    );
  }
  expect(() => verify(events)).not.toThrow();
  for (const index of events.keys()) {
    expect(() => verify(events.filter((_, i) => i !== index))).toThrow();
    expect(() => verify([...events, events[index]!])).toThrow();
  }
  for (const patch of [{ decision: "deny" }, { approvalId: randomUUID() }])
    expect(() =>
      verify(events.map((e, i) => (i === 2 ? SessionEvent.parse({ ...e, ...patch }) : e))),
    ).toThrow();
  expect(() => verify(events.toReversed())).toThrow();
});
it("refuses to tear down an exchanged lease", () => {
  const { root, build, env } = fixture();
  const lease = claimDesktop(build, env);
  const base = dirname(lease.home);
  renameSync(base, join(root, "previous"));
  mkdirSync(base, { mode: 0o700 });
  const sibling = join(base, "unrelated");
  writeFileSync(sibling, "untouched");
  expect(() => lease.close()).toThrow();
  expect(readFileSync(sibling, "utf8")).toBe("untouched");
});

it("rejects a substituted desktop entry or unverified daemon before issuing the build receipt", () => {
  for (const [file, data] of [
    ["desktop/dist/main/index.cjs", "OCW_PACKAGED_LOGIN_TEST_ENTRY"],
    ["desktop/dist/main/build-flags.json", JSON.stringify({ releaseBuild: true })],
    ["desktop/package.json", JSON.stringify({ main: "foreign.cjs" })],
    ["local-runtime/npm-shrinkwrap.json", "other lock"],
    ["local-runtime/ocw-runtime.mjs", "other daemon"],
    ["local-runtime/manifest.json", "{}"],
  ] as const) {
    const { root, binary, stack, write } = fixture();
    write("bundle/" + file, data);
    expect(() => measureBuild(root, binary, stack)).toThrow();
  }
});
it("never lets an interrupted writer accept a later decision", async () => {
  const { adapter, start, first, next, events, lease } = await recording();
  expect(adapter.activeTurns()).toBe(1);
  expect(await adapter.retireIdle()).toBe(0);
  const id = adapter.requestApproval(first.promptId, next.promptId);
  await adapter.interrupt(start.sessionId);
  expect(adapter.activeTurns()).toBe(0);
  expect(adapter.resolveApproval(start.sessionId, id, "once")).toBe(false);
  expect(existsSync(join(lease.project, "artifact.txt"))).toBe(false);
  expect(events.filter((e) => e.type === "prompt.completed")).toEqual([
    expect.objectContaining({ promptId: first.promptId, interrupted: true }),
  ]);
});

function privateSetup() {
  const { env } = fixture();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const get = vi.fn();
  const post = vi.fn();
  const put = vi.fn();
  const remove = vi.fn(async (_path: string) => response({}));
  const admin = { get, post, put, delete: remove } as unknown as APIRequestContext;
  const setup = { profile: "desktop" as const, admin };
  return { get, post, put, remove, setup };
}
const response = (data: unknown, status = 200) => ({ status: () => status, json: async () => data });

it("refuses file preparation before a current profile receipt or an exact permission list", async () => {
  const { setup, get, post, put } = privateSetup();
  const input = {
    ...setup,
    subjectId: randomUUID(),
    unitId: randomUUID(),
    permissions: ["work_session.files_download"] as const,
  };
  await withArtifactResources(async (defer) => {
    for (const permissions of [
      [],
      ["work_session.files_share", "work_session.files_share"],
      ["work_session.*"],
    ])
      await expect(
        grantArtifactFiles({
          ...input,
          defer,
          permissions: permissions as (typeof input.permissions)[number][],
        }),
      ).rejects.toThrow();
    await expect(grantArtifactFiles({ ...input, defer, unitId: "" })).rejects.toThrow();
    await expect(prepareArtifactStorage({ ...setup, profile: "web", defer })).rejects.toThrow(/receipt/);
    vi.stubEnv("OCW_ART_PROOF", undefined);
    await expect(prepareArtifactStorage({ ...setup, defer })).rejects.toThrow(/receipt/);
    await expect(grantArtifactFiles({ ...input, defer })).rejects.toThrow(/receipt/);
  });
  for (const call of [get, post, put]) expect(call).not.toHaveBeenCalled();
});

it("enables and restores only the policy revision that the isolated rehearsal owns", async () => {
  const { DEFAULT_WORK_ZONE_POLICY } = await import("../../packages/contracts/src/work-zone-policy");
  const reply = (mode: string, revision: number) =>
    response({
      ...DEFAULT_WORK_ZONE_POLICY,
      updatedAt: null,
      artifactStorageMode: mode,
      artifactPolicyRevision: revision,
      knownModels: { "claude-code": [], codex: [] },
    });
  const { setup, get, put } = privateSetup();
  get.mockResolvedValueOnce(reply("disabled", 7)).mockResolvedValueOnce(reply("enabled", 12));
  put.mockResolvedValueOnce(reply("encrypted_only", 8)).mockResolvedValueOnce(reply("disabled", 9));
  await withArtifactResources(async (defer) => {
    const { restore, policy } = await prepareArtifactStorage({ ...setup, defer });
    expect(policy.artifactStorageMode).toBe("encrypted_only");
    await restore();
    const active = await prepareArtifactStorage({ ...setup, defer });
    expect(active.policy.artifactStorageMode).toBe("enabled");
  });
  expect(put.mock.calls).toEqual([
    [
      "/api/v1/work-zone-policy",
      { data: { artifactStorageMode: "encrypted_only", expectedArtifactPolicyRevision: 7 } },
    ],
    [
      "/api/v1/work-zone-policy",
      { data: { artifactStorageMode: "disabled", expectedArtifactPolicyRevision: 8 } },
    ],
  ]);
  get.mockResolvedValueOnce(reply("disabled", 17));
  put.mockResolvedValueOnce(reply("encrypted_only", 18)).mockResolvedValueOnce(response({}, 409));
  await expect(
    withArtifactResources(async (defer) => prepareArtifactStorage({ ...setup, defer })),
  ).rejects.toThrow();
  expect(put).toHaveBeenCalledTimes(4);
});

it("removes acquired grants after a partial refusal or a mismatched permission receipt", async () => {
  const { setup, post, remove } = privateSetup();
  const subjectId = randomUUID(),
    unitId = randomUUID();
  const input = {
    ...setup,
    subjectId,
    unitId,
    permissions: ["work_session.files_view", "work_session.files_download"] as const,
  };
  const grant = {
    scopeUnitId: unitId,
    subjectId,
    subjectKind: "user",
    effect: "allow",
    tool: null,
    permission: input.permissions[0],
    createdBy: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  for (const mismatch of [false, true]) {
    const first = randomUUID(),
      second = randomUUID();
    post
      .mockResolvedValueOnce(response({ ...grant, id: first }))
      .mockResolvedValueOnce(
        mismatch
          ? response({ ...grant, id: second, permission: input.permissions[1], tool: "other" })
          : response({}, 403),
      );
    await expect(
      withArtifactResources(async (defer) => grantArtifactFiles({ ...input, defer })),
    ).rejects.toThrow();
    expect(remove.mock.calls.map(([path]) => path)).toEqual(
      (mismatch ? [second, first] : [first]).map((id) => "/api/v1/permission-rules/" + id),
    );
    remove.mockClear();
  }
  const id = randomUUID();
  post.mockResolvedValueOnce(response({ ...grant, id }));
  await withArtifactResources(async (defer) => {
    const granted = await grantArtifactFiles({ ...input, defer, permissions: [input.permissions[0]] });
    await granted.revoke();
    expect(granted.rules.map((r) => r.id)).toEqual([id]);
  });
  expect(remove).toHaveBeenCalledExactlyOnceWith("/api/v1/permission-rules/" + id);
});
