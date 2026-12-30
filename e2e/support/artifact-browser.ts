import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { MeResponse } from "../../packages/contracts/src/identity";
import { PermissionRule } from "../../packages/contracts/src/organization";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  type SessionArtifactItem,
  SessionArtifactLink,
  SessionArtifactList,
} from "../../packages/contracts/src/session-artifacts";
import {
  WorkSession,
  WorkSessionDetail,
  WorkSessionParticipant,
} from "../../packages/contracts/src/work-session";
import { artifactRoles, type Defer, ok, withArtifactResources } from "./artifact-actors";
import { assertArtifactProof, readProofFile } from "./artifact-proof";

export type BrowserActor = {
  api: APIRequestContext;
  context: BrowserContext;
  page: Page;
  userId: string;
  name: string;
};
type Original = { sizeBytes: number; sha256: string };
export type ArtifactProject = Original & {
  owner: BrowserActor;
  alex: BrowserActor;
  reviewer: BrowserActor;
  admin: APIRequestContext;
  organizationId: string;
  deviceId: string;
  deviceName: string;
  projectId: string;
  projectName: string;
  unitId: string;
  file: string;
  defer: Defer;
  width: 390 | 1440;
  disconnect: () => Promise<void>;
  reconnect: () => Promise<void>;
};
export type ArtifactBrowser = ArtifactProject & { sessionId: string };
type Options = { runtime?: () => Promise<unknown>; shareDevice?: boolean; manageStorage?: boolean };
const timeout = { timeout: 30_000 };
function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid artifact rehearsal");
}
export async function assertOriginal(stream: AsyncIterable<Uint8Array>, expected: Original) {
  const hash = createHash("sha256");
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    check(total <= expected.sizeBytes);
    hash.update(chunk);
  }
  check(total > 0 && total === expected.sizeBytes && hash.digest("hex") === expected.sha256);
}

type Evidence = {
  requests: number;
  operationId: string;
  transferId: string;
  published: number;
  created: number;
  shared: number;
  audit: number;
  unsafe: number;
};
export function assertPublication(actual: Evidence, operationId: string, transferId: string) {
  check(
    Id.safeParse(operationId).success &&
      Id.safeParse(transferId).success &&
      actual.operationId === operationId &&
      actual.transferId === transferId &&
      actual.requests === 1 &&
      actual.published === 1 &&
      actual.created === 1 &&
      actual.shared === 1 &&
      actual.audit === 1 &&
      actual.unsafe === 0,
  );
}

type Setup = { admin: APIRequestContext; defer: Defer };
export async function artifactRule(
  { admin, defer }: Setup,
  subjectId: string,
  scopeUnitId: string | null,
  permission:
    | typeof G.VIEW
    | typeof G.FULL_CONTROL
    | typeof G.QUEUE
    | typeof G.FILES_VIEW
    | typeof G.FILES_REQUEST
    | typeof G.FILES_SHARE
    | typeof G.FILES_DOWNLOAD
    | "work_session.*",
  effect: "allow" | "deny" = "allow",
) {
  assertArtifactProof("web");
  const data = { effect, subjectKind: "user", subjectId, scopeUnitId, permission };
  const saved = PermissionRule.parse(await ok(await admin.post("/api/v1/permission-rules", { data })));
  let active = true;
  const revoke = async () => {
    if (!active) return;
    await ok(await admin.delete(`/api/v1/permission-rules/${saved.id}`));
    active = false;
  };
  defer(revoke);
  check(
    saved.subjectKind === "user" &&
      saved.subjectId === subjectId &&
      saved.scopeUnitId === scopeUnitId &&
      saved.permission === permission &&
      saved.effect === effect &&
      saved.pathPrefix === null &&
      saved.tool === null,
  );
  return revoke;
}

async function signedProject(
  root: string,
  owner: BrowserActor,
  organizationId: string,
  tag: string,
  defer: Defer,
  options: Options,
) {
  const { expect } = await import("@playwright/test");
  const { claimDirectory } = await import("./artifact-desktop");
  const { DeviceList, ProjectList } = await import("../../packages/contracts/src/device");
  const { pairByDeviceCode } = await import("../../apps/local-runtime/src/pair");
  const { testDeviceSupervisor } = await import("../../apps/local-runtime/src/testing-signed-device");
  const { approveFixtureRequest } = await import("./device-review");
  const origin = process.env.OCW_E2E_API_URL;
  check(origin);
  const directory = join(root, `browser-${tag}`);
  defer(claimDirectory(directory));
  const project = join(directory, `Report-${tag}`);
  const home = join(directory, "home");
  const peer = join(directory, "peer");
  for (const path of [project, home, peer]) mkdirSync(path, { mode: 0o700 });
  const file = "report.txt";
  const target = join(project, file);
  const document = Array.from(
    { length: 9500 },
    (_, i) => `Project report item ${i + 1}. Review is complete.\n`,
  ).join("");
  writeFileSync(target, document, { mode: 0o600, flag: "wx" });
  writeFileSync(join(project, "private.txt"), document.replaceAll("Project", "Private"), {
    mode: 0o600,
    flag: "wx",
  });
  const bytes = readFileSync(target);
  check(bytes.length > 256 * 1024 && bytes.length <= 1024 * 1024);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const deviceName = `Workspace ${tag}`;
  const authority = testDeviceSupervisor(origin);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
  let approved: Promise<boolean> | undefined;
  const pairing = {
    home: peer,
    name: deviceName,
    serverUrl: origin,
    authority,
    signal,
    out: () => {},
    warn: () => {},
    onReview({ userCode, fingerprint }: { userCode: string; fingerprint: string }) {
      check(!approved);
      approved = approveFixtureRequest(
        owner.api,
        { name: deviceName, code: userCode, checksum: fingerprint },
        () => !signal.aborted,
      )
        .catch(() => false)
        .then((allowed) => {
          if (!allowed) controller.abort();
          return allowed;
        });
    },
  };
  const paired = await pairByDeviceCode(pairing).finally(() => controller.abort());
  const { deviceId } = paired;
  defer(async () => {
    await ok(await owner.api.delete(`/api/v1/devices/${deviceId}`));
  });
  check(
    (await approved) &&
      paired.generation === 1 &&
      paired.deviceKeyRef === authority.context.reference &&
      paired.organizationId === organizationId,
  );
  type Peer = {
    registry: { add(path: string): Promise<{ name: string }> };
    start(): Promise<void>;
    stop(): Promise<void>;
    isConnected: boolean;
  };
  const { Daemon }: { Daemon: { create(options: unknown): Promise<Peer> } } = await import(
    new URL("../../apps/local-runtime/src/daemon.ts", import.meta.url).href
  );
  const { FakeRuntime } = await import("../../apps/local-runtime/src/fake/fake-runtime");
  let daemon: Peer | undefined;
  let projectId: string | undefined;
  let projectName: string | undefined;
  async function disconnect() {
    if (!daemon) return;
    await daemon.stop();
    check(!daemon.isConnected);
    daemon = undefined;
  }
  defer(disconnect);
  async function reconnect() {
    check(!daemon);
    const runtime = options.runtime
      ? await options.runtime()
      : new FakeRuntime("claude-code", 120, { findExecutable: () => null });
    const host = await Daemon.create({
      home: peer,
      authority,
      env: {
        HOME: home,
        CODEX_HOME: join(home, "codex"),
        OCW_RUNTIME_UPDATES: "off",
        OCW_RUNTIME_HOST: "desktop",
      },
      config: { serverUrl: origin, deviceId, deviceKeyRef: authority.context.reference },
      artifactCa: Buffer.from(readProofFile(join(root, "proof", "ca.pem"))),
      controlSocket: false,
      runtimes: [runtime],
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      link: { backoffMinMs: 50, backoffMaxMs: 100 },
    });
    daemon = host;
    if (!projectName) projectName = (await host.registry.add(project)).name;
    await host.start();
    await expect
      .poll(async () => {
        if (!host.isConnected) return false;
        const devices = DeviceList.parse(await ok(await owner.api.get("/api/v1/devices"))).devices;
        const device = devices.find(
          (d) => d.id === deviceId && d.ownerUserId === owner.userId && !d.revokedAt && d.status === "online",
        );
        if (
          !device ||
          device.name !== deviceName ||
          device.hostKind !== "desktop" ||
          device.runtimes.length !== 1 ||
          !device.runtimes.some((r) => r.id === "claude-code" && r.version === "fake" && r.loggedIn)
        )
          return false;
        const projects = ProjectList.parse(await ok(await owner.api.get("/api/v1/projects"))).projects.filter(
          (p) => p.available && p.deviceId === deviceId,
        );
        const match = projects[0];
        if (
          !match ||
          match.name !== projectName ||
          projects.length !== 1 ||
          (projectId && projectId !== match.id)
        )
          return false;
        projectId = match.id;
        return true;
      }, timeout)
      .toBe(true);
  }
  await reconnect();
  check(projectId && projectName);
  return {
    file,
    sha256,
    sizeBytes: bytes.length,
    deviceName,
    deviceId,
    projectId,
    projectName,
    disconnect,
    reconnect,
  };
}

/** Set up only the signed project. The caller decides how and where to launch. */
export async function withArtifactProject<T>(
  browser: Browser,
  width: 390 | 1440,
  run: (fixture: ArtifactProject) => Promise<T>,
  options: Options = {},
): Promise<T> {
  const proof = assertArtifactProof("web");
  check(width === 390 || width === 1440);
  const { apiAs, ensureMember, openAs } = await import("./actors");
  const { ADMIN, API_URL } = await import("../tests/env");
  const { createTeamProject, removeTeamProject, linkRepo, shareDevice } = await import(
    "./work-zone-projects"
  );
  const { grantArtifactFiles, prepareArtifactStorage } = await import("./artifact-desktop");
  return withArtifactResources(async (defer) => {
    const tag = randomUUID().slice(0, 10);
    const admin = await apiAs(ADMIN);
    defer(() => admin.dispose());
    const organizationId = MeResponse.parse(await ok(await admin.get("/api/v1/me"))).organization.id;
    const setup = { admin, defer, profile: "web" as const };
    if (options.manageStorage !== false) await prepareArtifactStorage(setup);
    async function actor(name: string, role: "lead" | "developer"): Promise<BrowserActor> {
      const user = { name, email: `${name.toLowerCase()}-${tag}@ocw.test`, password: randomUUID() };
      const userId = await ensureMember(admin, user, role);
      defer(async () => {
        await ok(await admin.post(`/api/v1/members/${userId}/deactivate`, { data: {} }));
      });
      const api = await apiAs(user);
      defer(() => api.dispose());
      const { page, context } = await openAs(browser, user, width === 390 ? "mobile" : "desktop");
      defer(() => context.close());
      const viewer = MeResponse.parse(
        await ok(await context.request.get(`${API_URL}/api/v1/me`, { maxRedirects: 0 })),
      );
      const person = MeResponse.parse(await ok(await api.get("/api/v1/me")));
      check(
        person.user.id === userId &&
          viewer.user.id === userId &&
          viewer.sessionId !== person.sessionId &&
          viewer.organization.role === role &&
          person.organization.role === role &&
          viewer.organization.id === organizationId &&
          person.organization.id === organizationId,
      );
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: width === 390 ? "dark" : "light" });
      return { api, context, page, name, userId };
    }
    const owner = await actor("Owner", artifactRoles.owner);
    const alex = await actor("Alex", artifactRoles.alex);
    const reviewer = await actor("Reviewer", artifactRoles.reviewer);
    check(new Set([owner.userId, alex.userId, reviewer.userId]).size === 3);
    const host = await signedProject(proof.root, owner, organizationId, tag, defer, options);
    const project = await createTeamProject(admin, {
      name: `Results ${tag}`,
      members: [{ userId: owner.userId, role: "lead" }, { userId: alex.userId }, { userId: reviewer.userId }],
    });
    defer(() => removeTeamProject(admin, project));
    const { unitId } = project;
    await linkRepo(owner.api, unitId, host.projectId);
    if (options.shareDevice !== false) {
      await shareDevice(owner.api, host.deviceId, alex.userId, "default");
      defer(async () => {
        await ok(await owner.api.delete(`/api/v1/devices/${host.deviceId}/grants/user/${alex.userId}`));
      });
    }
    await grantArtifactFiles({
      ...setup,
      unitId,
      subjectId: owner.userId,
      permissions: [G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.FILES_DOWNLOAD],
    });
    await artifactRule(setup, owner.userId, unitId, G.FULL_CONTROL);
    await artifactRule(setup, alex.userId, unitId, G.QUEUE);
    for (const person of [alex, reviewer])
      await grantArtifactFiles({ ...setup, unitId, subjectId: person.userId, permissions: [G.FILES_VIEW] });
    return run({ ...host, admin, defer, owner, alex, reviewer, width, unitId, organizationId });
  });
}

export function artifactPath(f: Pick<ArtifactBrowser, "sessionId">) {
  return `/api/v1/work-sessions/${f.sessionId}/artifacts`;
}
export async function artifactList(f: ArtifactBrowser, actor: BrowserActor) {
  return SessionArtifactList.parse(await ok(await actor.api.get(artifactPath(f))));
}
export async function withArtifactBrowser<T>(
  browser: Browser,
  width: 390 | 1440,
  run: (fixture: ArtifactBrowser) => Promise<T>,
  options: Options = {},
): Promise<T> {
  return withArtifactProject(
    browser,
    width,
    async (f) => {
      const { expect } = await import("@playwright/test");
      const { owner, alex, reviewer } = f;
      const session = WorkSession.parse(
        await ok(
          await owner.api.post("/api/v1/work-sessions", {
            data: {
              projectId: f.projectId,
              runtime: "claude-code",
              permissionMode: "default",
              title: "Project report",
              visibility: { kind: "project" },
            },
          }),
        ),
      );
      const sessionId = session.id;
      const path = `/api/v1/work-sessions/${sessionId}`;
      f.defer(async () => {
        await ok(await owner.api.post(`${path}/archive`, { data: {} }));
      });
      const detail = async (actor: BrowserActor) =>
        WorkSessionDetail.parse(await ok(await actor.api.get(path)));
      await expect
        .poll(async () => {
          const view = await detail(owner);
          return (
            view.session.status === "idle" && view.fileAccess?.sessionFiles && view.fileAccess.promptFileRefs
          );
        }, timeout)
        .toBe(true);
      for (const [person, template] of [
        [alex, "collaborator"],
        [reviewer, "reviewer"],
      ] as const) {
        const assigned = WorkSessionParticipant.parse(
          await ok(
            await owner.api.put(`${path}/participants/${person.userId}/template`, {
              data: { template, expectedRevision: 0 },
            }),
          ),
        );
        check(
          assigned.sessionId === sessionId &&
            assigned.userId === person.userId &&
            assigned.template === template &&
            assigned.revision === 1,
        );
      }
      // Both successful template writes above require a live FULL_CONTROL decision.
      // The unassigned creator gets detail controls, not the assigned participant projection.
      const view = await detail(owner);
      const rights = view.viewerCan;
      check(rights);
      check(rights.includes(G.FILES_VIEW));
      check(rights.includes(G.FILES_SHARE));
      check(rights.includes(G.FILES_REQUEST));
      check(rights.includes(G.PROMPT));
      check(rights.includes("work_session.visibility"));
      if (view.session.viewerCan) check(view.session.viewerCan.includes(G.FULL_CONTROL));
      check((await detail(reviewer)).viewerCan?.includes(G.FILES_VIEW));
      const fixture = { ...f, sessionId };
      await assertCollaborator(fixture);
      await enterSession(fixture, owner);
      return run(fixture);
    },
    options,
  );
}
export async function assertCollaborator(f: ArtifactBrowser) {
  const rights = WorkSessionDetail.parse(
    await ok(await f.alex.api.get(`/api/v1/work-sessions/${f.sessionId}`)),
  ).viewerCan;
  check(rights);
  check(rights.includes(G.PROMPT));
  check(rights.includes(G.QUEUE));
  check(!rights.includes(G.FULL_CONTROL));
  check(!rights.includes(G.FILES_SHARE));
  check(!rights.includes("work_session.visibility"));
  check(!rights.includes("work_session.archive"));
}
export async function enterSession(f: ArtifactBrowser, person: BrowserActor) {
  const { expect } = await import("@playwright/test");
  const { page } = person;
  await page.goto(`${process.env.OCW_E2E_BASE_URL}/work-zone/${f.sessionId}`);
  await expect(page.getByTestId("session-view")).toBeVisible(timeout);
}
export async function openArtifactFiles(page: Page) {
  const { expect } = await import("@playwright/test");
  const panel = page.getByTestId("session-panel");
  const activate = async (item: ReturnType<Page["getByRole"]>) => {
    if (page.viewportSize()?.width === 390) await item.tap(timeout);
    else await item.press("Enter", timeout);
  };
  if (!(await panel.count())) {
    const { openPanel } = await import("./session-controls.ts");
    await openPanel(page, "queue");
  }
  if ((await panel.getAttribute("data-panel", timeout)) !== "files")
    await activate(panel.getByRole("tab", { name: "Files", exact: true }));
  await expect(panel).toHaveAttribute("data-panel", "files", timeout);
  const files = panel.getByRole("region", { name: "Session files", exact: true });
  await expect(files).toBeVisible(timeout);
  return files;
}

type ShareOptions = { publisher?: BrowserActor; recipient?: BrowserActor; file?: string };
export async function selectArtifact(f: ArtifactBrowser, options: ShareOptions = {}) {
  const { expect } = await import("@playwright/test");
  const { publisher = f.owner, recipient = f.alex, file = f.file } = options;
  const { page } = publisher;
  await openArtifactFiles(page);
  const checkout = page.getByTestId("files-panel");
  await checkout.getByRole("searchbox", { name: "Search files" }).fill(file, timeout);
  await checkout.getByRole("button", { name: file, exact: true }).press("Enter", timeout);
  await expect(checkout.getByRole("status").filter({ hasText: "Selected file" })).toBeVisible(timeout);
  await checkout.getByRole("button", { name: "Share file", exact: true }).press("Enter", timeout);
  const group = checkout.getByRole("group", { name: "Choose recipients" });
  const choice = group.getByRole("checkbox", { name: new RegExp(recipient.userId, "u") });
  await expect(group.getByRole("checkbox", { checked: true })).toHaveCount(0);
  const confirm = checkout.getByRole("button", { name: "Confirm share", exact: true });
  await expect(confirm).toBeDisabled();
  await choice.press("Space", timeout);
  await expect(choice).toBeChecked();
  await expect(group.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await expect(confirm).toBeEnabled();
  return confirm;
}

export async function publishArtifact(
  f: ArtifactBrowser,
  options: ShareOptions = {},
): Promise<SessionArtifactItem> {
  const { expect } = await import("@playwright/test");
  const { publisher = f.owner, file = f.file } = options;
  const confirm = await selectArtifact(f, options);
  const prior = await artifactList(f, publisher);
  await confirm.press("Enter", timeout);
  const files = publisher.page.getByRole("region", { name: "Session files", exact: true });
  // A rights refresh can show the newly shared row while its transfer is still pending.
  // Wait for the publisher's receipt before using controls on the final list.
  await expect(files.getByText("File published in Session files.", { exact: true })).toBeVisible(timeout);
  await expect(files.getByRole("heading", { name: file, exact: true })).toBeVisible(timeout);
  const items = (await artifactList(f, publisher)).items.filter(
    (i) => !prior.items.some((p) => p.artifactId === i.artifactId),
  );
  const item = items[0];
  check(items.length === 1 && item && item.filename === file && item.sizeBytes === f.sizeBytes);
  // The manager projection also requires FULL_CONTROL on the actual publication.
  if (publisher.userId === f.owner.userId) check(item.canShare);
  return item;
}

export async function checkOriginalDownload(actor: BrowserActor, expected: Original) {
  const files = await openArtifactFiles(actor.page);
  const download = actor.page.waitForEvent("download", timeout);
  await files.getByRole("button", { name: "Download", exact: true }).press("Enter", timeout);
  const file = await download;
  try {
    await assertOriginal(await file.createReadStream(), expected);
    check((await file.failure()) === null);
  } finally {
    await file.delete();
  }
}

type Delivery = { status: number; bytes: number; interrupted: boolean };
export function assertHeldRead(nth: 1 | 2, before: number, after: Delivery) {
  check(
    before === (nth === 1 ? 0 : 256 * 1024) &&
      after.bytes === before &&
      (nth === 1 ? after.status === 404 && !after.interrupted : after.status === 200 && after.interrupted),
  );
}

// Keep the issued URL in this closure. Browser code reports only a status and
// a byte count. Reading the response independently keeps the live stream open
// when a realtime invalidation unmounts the corresponding preview control.
export async function artifactRead(
  f: ArtifactBrowser,
  actor: BrowserActor,
  item: SessionArtifactItem,
  action: "preview" | "download",
) {
  assertArtifactProof("web");
  const origin = process.env.OCW_E2E_API_URL;
  const web = process.env.OCW_E2E_BASE_URL;
  check(origin && web);
  const issued = await actor.context.request.post(`${origin}${artifactPath(f)}/${item.artifactId}/links`, {
    headers: { origin: web },
    maxRedirects: 0,
    data: { action, version: item.version },
  });
  const link = await (async () => {
    try {
      const result = SessionArtifactLink.safeParse(await ok(issued));
      check(result.success);
      return result.data;
    } finally {
      await issued.dispose();
    }
  })();
  const expiresAt = Date.parse(link.expiresAt);
  check(expiresAt > Date.now() && expiresAt < Date.now() + 61_000);
  async function start(reader: BrowserActor) {
    check(new URL(reader.page.url()).origin === web);
    const state = await reader.page.evaluateHandle(
      ({ url, origin }) => {
        const status = { status: 0, bytes: 0, interrupted: false, done: false, private: false };
        const controller = new AbortController();
        void (async () => {
          try {
            const response = await fetch(origin + url, {
              credentials: "include",
              cache: "no-store",
              redirect: "error",
              referrerPolicy: "no-referrer",
              signal: controller.signal,
            });
            status.status = response.status;
            if (!response.ok) {
              await response.body?.cancel();
              return;
            }
            status.private = response.headers.get("cache-control")?.includes("no-store") === true;
            const stream = response.body?.getReader();
            if (!stream) throw Error();
            for (;;) {
              const next = await stream.read();
              if (next.done) break;
              status.bytes += next.value.byteLength;
              next.value.fill(0);
            }
          } catch {
            status.interrupted = true;
          } finally {
            status.done = true;
          }
        })();
        return { status, cancel: () => controller.abort() };
      },
      { url: link.url, origin },
    );
    const snapshot = () => state.evaluate((s) => s.status);
    async function close() {
      try {
        await state.evaluate((s) => s.cancel());
      } finally {
        await state.dispose();
      }
    }
    const finish = async () => {
      const { expect } = await import("@playwright/test");
      try {
        await expect.poll(async () => (await snapshot()).done, timeout).toBe(true);
        const delivery = await snapshot();
        check(delivery.status !== 200 || delivery.private);
        return delivery;
      } finally {
        await close();
      }
    };
    return { snapshot, finish, close };
  }
  async function refused(reader: BrowserActor) {
    const result = await (await start(reader)).finish();
    assertHeldRead(1, 0, result);
  }
  async function permitted() {
    const result = await (await start(actor)).finish();
    check(
      result.status === 200 &&
        !result.interrupted &&
        (action === "preview" ? result.bytes > 0 && result.bytes <= 4096 : result.bytes === item.sizeBytes),
    );
  }
  return { expiresAt, start, refused, permitted };
}

// Same blocking threshold as the shared accessibility helper. The private
// reporter needs a fixed category only, never an element or its description.
export function artifactAxeCode(violations: readonly { id: string; impact?: string | null }[]) {
  const failure = violations.find((v) => v.impact === "critical" || v.impact === "serious");
  if (!failure) return 0;
  const { id } = failure;
  if (id === "color-contrast") return 1;
  if (id === "scrollable-region-focusable") return 2;
  if (id === "aria-hidden-focus" || id === "focus-order-semantics") return 3;
  if (id.endsWith("-name") || id === "label") return 4;
  if (id.startsWith("aria-")) return 5;
  return 6;
}
