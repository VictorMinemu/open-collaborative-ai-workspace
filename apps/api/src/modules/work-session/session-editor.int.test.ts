import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  type SessionFileSelection,
  SessionFilesQueryFrame,
  WorkSessionEditorChallenge,
  WorkSessionEditorRequest,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
  WorkspaceRequest,
  workspaceViewerKey,
} from "@ocw/contracts";
import {
  DeviceToServerFrame,
  ServerToDeviceFrame,
  SessionEditorClaimFrame,
  SessionEditorReceiptFrame,
} from "@ocw/protocol";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, pairTestDevice } from "../../testing-device";
import { deviceBarrier, grantSessionActions, workSessionCore } from "../../testing-work-session-core";
import { invite, settled } from "../../testing-workzone";
import { consumeSessionEditorIntent, type VerifiedDeviceSocket } from "../device";
import { createPermissionService } from "../organization";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let owner: TestClient;
let workspace: Awaited<ReturnType<typeof workSessionCore>>;
let peer: FakeDevice;
let socket: VerifiedDeviceSocket;
let negotiated = false;
let sessionId: string;
let viewRule: string;
const email = "desk-owner@example.test";
const checkoutGeneration = randomUUID();
const path = "docs/Design 文.md";
const endpoint = () => `/api/v1/work-sessions/${sessionId}/files/lookup`;

async function installed(client: TestClient) {
  const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  const viewer = { userId: me.user.id, organizationId: me.organization.id, sessionId: me.sessionId };
  return {
    viewer,
    headers: {
      origin: INSTALLED_WORKSPACE_ORIGIN,
      "x-ocw-client": "desktop",
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": workspaceViewerKey(viewer),
    },
  };
}

async function signedDevice(
  token: string,
  host: "desktop" | "service",
  running: boolean,
  offer = true,
  beforeResume?: SessionEditorClaimFrame,
) {
  const capture = vi.spyOn(stack.built.deviceHub, "resume");
  const device = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    device.send({
      type: "hello",
      protocolVersion: 1,
      checkout: 1,
      resume: 1,
      eventReceipts: 1,
      sessionFiles: 1,
      ...(offer ? { sessionEditor: 1 } : {}),
      promptOrigin: 1,
      device: { name: "Editor fixture", platform: "darwin", host },
      runtimes: [{ id: "claude-code", installed: true, loggedIn: true, version: "2.1.287" }],
    });
    const welcome = await device.next((f) => f.type === "welcome");
    expect(welcome.sessionFiles).toBe(1);
    expect(welcome.promptFileRefs).toBeUndefined();
    if (beforeResume) {
      device.send(beforeResume);
      expect(await device.next((f) => f.type === "error")).toMatchObject({ code: "resume_required" });
    }
    device.send({
      type: "resume",
      sessions: running ? [sessionId] : [],
      ...(running ? { checkouts: [{ sessionId, checkoutGeneration }] } : {}),
    });
    await device.next((f) => f.type === "resume.ack");
    await deviceBarrier(device);
    const verified = capture.mock.calls.at(-1)?.[0];
    if (!verified) throw new Error("Missing signed admission");
    return { device, verified, selected: welcome.sessionEditor === 1 };
  } catch (error) {
    await device.close();
    throw error;
  } finally {
    capture.mockRestore();
  }
}

async function connect(host: "desktop" | "service", running: boolean, offer = true) {
  const replacement = await signedDevice(workspace.token, host, running, offer);
  negotiated = replacement.selected;
  await peer?.close();
  peer = replacement.device;
  socket = replacement.verified;
  await settled(stack, workspace.organizationId);
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_SEARCH_RATE_LIMIT_PER_MINUTE: "100" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  expect(
    (
      await admin.request("POST", "/api/v1/setup", {
        token: TEST_SETUP_TOKEN,
        name: "Admin",
        email: "desk-admin@example.test",
        password: "disposable-editor-fixture",
        orgName: "Editor fixture",
      })
    ).status,
  ).toBe(200);
  owner = (await invite(stack, admin, email, "Desktop owner", "developer")).client;
  workspace = await workSessionCore(stack, admin, su, owner);
  peer = workspace.device;
  await connect("desktop", false);
  viewRule = (await grantSessionActions(admin, workspace.host.userId, [G.FILES_VIEW], workspace.unitId)).get(
    G.FILES_VIEW,
  )!;
  await grantSessionActions(admin, workspace.teammate.userId, [G.FILES_VIEW], workspace.unitId);
  const created = await owner.request("POST", "/api/v1/work-sessions", {
    projectId: workspace.projectId,
    runtime: "claude-code",
    visibility: { kind: "project" },
  });
  expect(created.status).toBe(200);
  sessionId = String(created.body!.id);
  const start = await peer.command("session.start", sessionId);
  expect(start.payload).toMatchObject({ checkout: 1 });
  peer.ack(start.id);
  peer.event(
    sessionId,
    {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: randomUUID(),
      checkout: { kind: "commit", baseSha: "a".repeat(40) },
      startCommandId: start.id,
      checkoutGeneration,
    },
    1,
  );
  peer.event(sessionId, { type: "session.state", status: "idle" }, 2);
  await deviceBarrier(peer);
  await settled(stack, workspace.organizationId);
}, 180_000);

afterAll(async () => {
  try {
    await peer?.close();
  } finally {
    try {
      await su?.end();
    } finally {
      await stack?.stop();
    }
  }
});

async function next() {
  return SessionFilesQueryFrame.parse(await peer.next((f) => f.type === "session.files.query"));
}
function respond(request: SessionFilesQueryFrame, file: SessionFileSelection | null) {
  const { requestId, sessionId, checkoutGeneration, deadline } = request;
  peer.send({
    type: "session.files.result",
    requestId,
    sessionId,
    checkoutGeneration,
    deadline,
    result: file ? { ok: true, files: [file], truncated: false } : { ok: false, reason: "unavailable" },
  });
}
async function select(client = owner, lifetime = 60_000) {
  const pending = client.request("POST", endpoint(), { kind: "search", checkoutGeneration, prefix: "docs/" });
  const file: SessionFileSelection = {
    path,
    identity: "d".repeat(43),
    expiresAt: new Date(Date.now() + lifetime).toISOString(),
  };
  const request = await next();
  expect(request.query).toEqual({ kind: "search", prefix: "docs/" });
  respond(request, file);
  const result = await pending;
  expect(result.status).toBe(200);
  const handle = (result.body!.files as { handle: string }[])[0]!.handle;
  return { file, handle };
}
function input(
  handle: string,
  kind: WorkSessionEditorRequest["kind"] = "editorOpen",
  editor: WorkSessionEditorRequest["editor"] = "vscode",
): WorkSessionEditorRequest {
  return { handle, operationId: randomUUID(), kind, editor, checkoutGeneration };
}

async function issue(
  kind: WorkSessionEditorRequest["kind"] = "editorOpen",
  editor: WorkSessionEditorRequest["editor"] = "vscode",
  client = owner,
  lifetime = 60_000,
) {
  const { headers } = await installed(client);
  const { file, handle } = await select(client, lifetime);
  const body = input(handle, kind, editor);
  const pending = client.request("POST", endpoint(), body, { headers });
  let returned = false;
  void pending.then(() => {
    returned = true;
  });
  await eventually(async () => returned || peer.frames.some((f) => f.type === "session.files.query"));
  if (returned) throw new Error(`Editor request refused before validation (${(await pending).status})`);
  const query = await next();
  expect(query.query).toEqual({ kind: "validate", selection: file });
  respond(query, file);
  const result = await pending;
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  const challenge = WorkSessionEditorChallenge.parse(result.body);
  expect(result.body).toEqual({
    challengeId: challenge.challengeId,
    operationId: body.operationId,
    expiresAt: expect.any(Number),
  });
  expect(challenge.expiresAt).toBeGreaterThan(Date.now());
  expect(challenge.expiresAt).toBeLessThanOrEqual(Math.min(Date.now() + 30_000, Date.parse(file.expiresAt)));
  const claim = editorClaim(headers["x-ocw-viewer"], body, file, challenge.challengeId);
  return { claim, file, challenge, handle };
}

function editorClaim(
  viewerKey: string,
  body: WorkSessionEditorRequest,
  file: SessionFileSelection,
  challengeId: string,
) {
  return {
    challengeId,
    operationId: body.operationId,
    kind: body.kind,
    editor: body.editor,
    sessionId,
    checkoutGeneration,
    viewerDigest: sha256Hex(JSON.stringify(["ocw.session.editor.viewer.v1", body.operationId, viewerKey])),
    selectionDigest: sha256Hex(
      JSON.stringify([
        "ocw.session.editor.file.v1",
        body.operationId,
        sessionId,
        checkoutGeneration,
        file.path,
        file.identity,
        file.expiresAt,
      ]),
    ),
  };
}

function consume(claim: unknown, device = socket) {
  const { core, deviceHub } = stack.built;
  return consumeSessionEditorIntent(
    { core, hub: deviceHub, perms: createPermissionService(core) },
    device,
    claim,
  );
}
function noLaunch(device = peer) {
  expect(
    device.frames.filter(
      (f) =>
        f.type === "session.editor.receipt" || f.type === "command" || String(f.type).startsWith("editor."),
    ),
  ).toEqual([]);
}

it("issues only a short-lived editor intent after exact validation, with no launch or proof", async () => {
  const { file, claim } = await issue();
  noLaunch();
  expect(JSON.stringify(claim)).not.toContain(file.path);
  const attempt = consume(claim);
  const request = await next();
  expect(request.query).toEqual({ kind: "validate", selection: file });
  respond(request, file);
  expect(await attempt).toBe(true);
  expect(await consume(claim)).toBe(false);
  noLaunch();
});

it("keeps editor bodies out of renderer operations, wrong origins and server-selected login fields", async () => {
  const { headers, viewer } = await installed(owner);
  const { handle } = await select();
  const body = input(handle);
  const req = { method: "POST", contentType: "application/json", path: endpoint(), viewer };
  for (const kind of ["editorAvailability", "editorOpen"] as const) {
    const data = { ...body, kind };
    expect(WorkSessionEditorRequest.safeParse(data).success).toBe(true);
    expect(WorkSessionFileLookupRequest.safeParse(data).success).toBe(false);
    expect(WorkspaceRequest.safeParse({ ...req, body: data }).success).toBe(false);
  }
  expect(
    WorkspaceRequest.safeParse({ ...req, body: { kind: "validate", checkoutGeneration, handle } }).success,
  ).toBe(true);
  for (const extra of [
    { path },
    { deviceId: workspace.deviceId },
    { login: viewer.sessionId },
    { proof: "private" },
    { editor: "custom" },
    { operationId: undefined },
    { kind: "search" },
  ]) {
    const malformed = { ...body, ...extra };
    expect(WorkSessionEditorRequest.safeParse(malformed).success).toBe(false);
    const result = await owner.request("POST", endpoint(), malformed, { headers });
    expect(result.status).toBe(403);
    expect(JSON.stringify(result.body)).not.toContain(handle);
  }
  const invalidHeaders: Record<string, string>[] = [
    { "x-ocw-viewer": randomUUID() },
    { "x-ocw-workspace": "foreign" },
    { "content-type": "application/json; charset=utf-8" },
    { "x-ocw-prompt-origin": randomUUID() },
  ];
  for (const change of invalidHeaders) {
    const result = await owner.request("POST", endpoint(), body, { headers: { ...headers, ...change } });
    expect(result.status).toBe(403);
  }
  expect((await owner.request("POST", endpoint(), body)).status).toBe(403);
  expect((await owner.request("POST", endpoint(), body, { headers, noCookies: true })).status).toBe(401);
  expect((await owner.request("POST", `${endpoint()}?extra=x`, body, { headers })).status).toBe(403);
  expect((await owner.request("POST", "/api/v1/work-prompt-origins", body, { headers })).status).toBe(400);
  expect(
    (await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, body, { headers })).status,
  ).toBe(403);
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
  noLaunch();
});

it("binds editor, purpose, owner, operation, selected identity, connection and login without spending an unrelated challenge", async () => {
  const { claim, file, handle } = await issue("editorAvailability", "cursor");
  const pairing = await pairTestDevice(stack, owner, "Other desktop");
  const other = await signedDevice(pairing.token, "desktop", false);
  try {
    expect(await consume(claim, other.verified)).toBe(false);
    expect(await consume(claim, { ...socket })).toBe(false);
    noLaunch(other.device);
  } finally {
    await other.device.close();
  }
  const another = new TestClient(stack.baseUrl);
  expect(
    (
      await another.request("POST", "/api/auth/sign-in/email", {
        email,
        password: "yet-another-long-password",
      })
    ).status,
  ).toBe(200);
  const login = await installed(another);
  const wrongLogin = sha256Hex(
    JSON.stringify(["ocw.session.editor.viewer.v1", claim.operationId, login.headers["x-ocw-viewer"]]),
  );
  expect(wrongLogin).not.toBe(claim.viewerDigest);
  for (const change of [
    { kind: "editorOpen" },
    { editor: "vscode" },
    { operationId: randomUUID() },
    { challengeId: randomUUID() },
    { checkoutGeneration: randomUUID() },
    { sessionId: randomUUID() },
    { viewerDigest: wrongLogin },
    { selectionDigest: "b".repeat(64) },
    { handle },
  ])
    expect(await consume({ ...claim, ...change })).toBe(false);
  for (const client of [workspace.teammate.client, workspace.outsider.client]) {
    const { headers } = await installed(client);
    const rejected = await client.request("POST", endpoint(), input(handle), { headers });
    expect(rejected.status).toBe(404);
    expect(JSON.stringify(rejected.body)).not.toContain(handle);
  }
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
  // A real reader with an independently authorized handle still does not own this desktop.
  const reader = workspace.teammate.client;
  const ownSelection = await select(reader);
  const readerRequest = reader.request("POST", endpoint(), input(ownSelection.handle), {
    headers: (await installed(reader)).headers,
  });
  respond(await next(), ownSelection.file);
  expect((await readerRequest).status).toBe(404);
  peer.send({
    type: "prompt.origin.confirm",
    challengeId: claim.challengeId,
    operationId: claim.operationId,
  });
  expect(await peer.next((f) => f.type === "prompt.origin.receipt")).toMatchObject({ accepted: false });
  const valid = consume(claim);
  respond(await next(), file);
  expect(await valid).toBe(true);
  noLaunch();
}, 30_000);

it("admits exactly one simultaneous claim and never accepts a prompt-origin nonce", async () => {
  const { claim, file } = await issue();
  const { headers } = await installed(owner);
  const challenge = await owner.request(
    "POST",
    "/api/v1/work-prompt-origins",
    {
      method: "POST",
      target: `/api/v1/work-sessions/${sessionId}/prompts`,
      operationId: claim.operationId,
      deviceId: workspace.deviceId,
      generation: socket.binding!.generation,
      digest: "c".repeat(64),
    },
    { headers },
  );
  expect(challenge.status).toBe(200);
  expect(await consume({ ...claim, challengeId: challenge.body?.challengeId })).toBe(false);
  const attempts = Promise.all([consume(claim), consume(claim)]);
  const first = await next(),
    second = await next();
  expect(first.requestId).not.toBe(second.requestId);
  for (const request of [first, second]) {
    expect(request.query).toEqual({ kind: "validate", selection: file });
    respond(request, file);
  }
  expect((await attempts).sort()).toEqual([false, true]);
  expect(await consume(claim)).toBe(false);
  noLaunch();
});

it("spends no authority after a rename, an expired file or a closed login", async () => {
  const renamed = await issue("editorOpen", "cursor");
  const stale = consume(renamed.claim);
  respond(await next(), null);
  expect(await stale).toBe(false);
  expect(await consume(renamed.claim)).toBe(false);
  const expiring = await issue("editorOpen", "vscode", owner, 2500);
  await eventually(async () => Date.now() >= expiring.challenge.expiresAt);
  expect(await consume(expiring.claim)).toBe(false);
  const another = new TestClient(stack.baseUrl);
  expect(
    (
      await another.request("POST", "/api/auth/sign-in/email", {
        email,
        password: "yet-another-long-password",
      })
    ).status,
  ).toBe(200);
  const active = await issue("editorOpen", "vscode", another);
  const pending = consume(active.claim);
  const request = await next();
  expect((await another.request("POST", "/api/auth/sign-out", {})).status).toBe(200);
  respond(request, active.file);
  expect(await pending).toBe(false);
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
  noLaunch();
}, 30_000);

it("refuses an in-flight claim when file access is withdrawn and audits IDs only", async () => {
  const { claim, file, handle } = await issue();
  const attempt = consume(claim);
  const request = await next();
  expect((await admin.request("DELETE", `/api/v1/permission-rules/${viewRule}`)).status).toBe(200);
  respond(request, file);
  expect(await attempt).toBe(false);
  viewRule = (await grantSessionActions(admin, workspace.host.userId, [G.FILES_VIEW], workspace.unitId)).get(
    G.FILES_VIEW,
  )!;
  expect(await consume(claim)).toBe(false);
  const audit = (
    await su.query(
      "select actor_id,device_id,session_id,result,metadata from app.audit_events where organization_id=$1 and action='work_session.editor_claim' and session_id=$2",
      [workspace.organizationId, sessionId],
    )
  ).rows;
  expect(audit).toContainEqual({
    actor_id: workspace.deviceId,
    device_id: workspace.deviceId,
    session_id: sessionId,
    result: "denied",
    metadata: {},
  });
  for (const hidden of [
    file.path,
    file.identity,
    handle,
    claim.selectionDigest,
    claim.viewerDigest,
    checkoutGeneration,
  ])
    expect(JSON.stringify(audit)).not.toContain(hidden);
  noLaunch();
}, 30_000);

type Intent = Awaited<ReturnType<typeof issue>>["claim"];
function claimFrame(claim: Intent) {
  return { type: "session.editor.claim" as const, ...claim };
}
async function receipt(claim: Intent, device = peer) {
  const frame = await device.next((f) => f.type === "session.editor.receipt" || f.type === "error");
  expect(frame).toEqual({ ...claim, type: "session.editor.receipt", accepted: expect.any(Boolean) });
  expect(JSON.stringify(frame)).not.toContain(path);
  return SessionEditorReceiptFrame.parse(frame).accepted;
}

it("keeps primary exact lookup, signed availability and a subsequent open independent", async () => {
  const { headers, viewer } = await installed(owner);
  const { file, handle } = await select();
  const exact = { kind: "validate", checkoutGeneration, handle };
  const call = { method: "POST", path: endpoint(), contentType: "application/json", viewer };
  expect(WorkspaceRequest.safeParse({ ...call, body: exact }).success).toBe(true);
  const checked = owner.request("POST", endpoint(), exact, { headers });
  const check = await next();
  expect(check.query).toEqual({ kind: "validate", selection: file });
  respond(check, file);
  const row = await checked;
  expect(row.status).toBe(200);
  expect(WorkSessionFileLookupResult.parse(row.body)).toEqual({
    files: [{ path: file.path, expiresAt: file.expiresAt, handle }],
    truncated: false,
  });
  const intent = input(handle, "editorAvailability", "cursor");
  expect(WorkspaceRequest.safeParse({ ...call, body: intent }).success).toBe(false);
  const stale = await owner.request(
    "POST",
    endpoint(),
    { ...intent, checkoutGeneration: randomUUID() },
    { headers },
  );
  expect(stale.status).toBe(404);
  expect(JSON.stringify(stale.body)).not.toContain(handle);
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);

  const pending = owner.request("POST", endpoint(), intent, { headers });
  const validation = await next();
  expect(validation.query).toEqual({ kind: "validate", selection: file });
  respond(validation, file);
  const response = await pending;
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const challenge = WorkSessionEditorChallenge.parse(response.body);
  expect(challenge.operationId).toBe(intent.operationId);
  expect(WorkSessionFileLookupResult.safeParse(response.body).success).toBe(false);
  noLaunch();

  const claim = editorClaim(headers["x-ocw-viewer"], intent, file, challenge.challengeId);
  const changed = { ...claim, kind: "editorOpen" as const };
  peer.send(claimFrame(changed));
  expect(await receipt(changed)).toBe(false);
  peer.send(claimFrame(claim));
  const confirm = await next();
  expect(confirm.query).toEqual({ kind: "validate", selection: file });
  respond(confirm, file);
  expect(await receipt(claim)).toBe(true);
  peer.send(claimFrame(changed));
  expect(await receipt(changed)).toBe(false);
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
  noLaunch();
});

it("delivers a one-use editor receipt over the exact signed desktop connection", async () => {
  const { claim, file } = await issue();
  const frame = claimFrame(claim);
  peer.send(frame);
  const query = await peer.next((f) => f.type === "session.files.query" || f.type === "error");
  expect(query.type).toBe("session.files.query");
  expect(negotiated).toBe(true);
  expect(query.query).toEqual({ kind: "validate", selection: file });
  // A pending file check cannot hold up ordered frames on this same link.
  await deviceBarrier(peer);
  respond(SessionFilesQueryFrame.parse(query), file);
  expect(await receipt(claim)).toBe(true);
  peer.send(frame);
  expect(await receipt(claim)).toBe(false);
  noLaunch();
});

it("confines the directional editor frames and refuses mismatched purposes on a real desktop", async () => {
  const { claim, file } = await issue("editorAvailability", "cursor");
  const frame = claimFrame(claim);
  const answer = { ...claim, type: "session.editor.receipt", accepted: true };
  expect(SessionEditorClaimFrame.parse(frame)).toEqual(frame);
  expect(DeviceToServerFrame.parse(frame)).toEqual(frame);
  expect(ServerToDeviceFrame.parse(answer)).toEqual(answer);
  for (const invalid of [
    answer,
    { ...frame, path },
    { ...frame, editor: "other" },
    { ...frame, kind: "prompt" },
    { ...frame, viewerDigest: undefined },
  ]) {
    expect(DeviceToServerFrame.safeParse(invalid).success).toBe(false);
    peer.send(invalid);
    expect(await peer.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
  }
  expect(ServerToDeviceFrame.safeParse(frame).success).toBe(false);
  expect(ServerToDeviceFrame.safeParse({ ...answer, path }).success).toBe(false);
  const paired = await pairTestDevice(stack, owner, "Non-executing desktop");
  const other = await signedDevice(paired.token, "desktop", false, true, frame);
  try {
    other.device.send(frame);
    expect(await receipt(claim, other.device)).toBe(false);
    noLaunch(other.device);
  } finally {
    await other.device.close();
  }
  for (const modification of [
    { kind: "editorOpen" as const },
    { editor: "vscode" as const },
    { sessionId: randomUUID() },
    { checkoutGeneration: randomUUID() },
    { operationId: randomUUID() },
    { selectionDigest: "e".repeat(64) },
    { viewerDigest: "e".repeat(64) },
  ]) {
    const changed = { ...claim, ...modification };
    peer.send(claimFrame(changed));
    expect(await receipt(changed)).toBe(false);
  }
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
  peer.send(frame);
  respond(await next(), file);
  expect(await receipt(claim)).toBe(true);
  noLaunch();
}, 30_000);

it("grants at most one simultaneous receipt and denies a revoke while awaiting the signed answer", async () => {
  const { claim, file } = await issue();
  peer.send(claimFrame(claim));
  peer.send(claimFrame(claim));
  const first = await next(),
    second = await next();
  expect(first.requestId).not.toBe(second.requestId);
  respond(first, file);
  respond(second, file);
  expect([await receipt(claim), await receipt(claim)].sort()).toEqual([false, true]);

  const revoked = await issue();
  peer.send(claimFrame(revoked.claim));
  const pending = await next();
  expect((await admin.request("DELETE", `/api/v1/permission-rules/${viewRule}`)).status).toBe(200);
  respond(pending, revoked.file);
  expect(await receipt(revoked.claim)).toBe(false);
  viewRule = (await grantSessionActions(admin, workspace.host.userId, [G.FILES_VIEW], workspace.unitId)).get(
    G.FILES_VIEW,
  )!;
  peer.send(claimFrame(revoked.claim));
  expect(await receipt(revoked.claim)).toBe(false);
  noLaunch();
}, 30_000);

it("never delivers a pending result on a replacement socket or accepts an unnegotiated editor claim", async () => {
  const { claim } = await issue();
  const frame = claimFrame(claim);
  peer.send(frame);
  await next();
  await connect("desktop", true, false);
  expect(negotiated).toBe(false);
  peer.send(frame);
  expect(await peer.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
  noLaunch();
  await connect("desktop", true);
  expect(negotiated).toBe(true);
  peer.send(frame);
  expect(await receipt(claim)).toBe(false);
  await deviceBarrier(peer);
  noLaunch();
}, 30_000);

it("refuses a remapped connection and an interactive intent on a service host", async () => {
  const { claim } = await issue();
  const previous = socket;
  await connect("service", true);
  expect(negotiated).toBe(false);
  expect(await consume(claim, previous)).toBe(false);
  expect(await consume(claim)).toBe(false);
  const { headers } = await installed(owner);
  const { handle, file } = await select();
  const pending = owner.request("POST", endpoint(), input(handle), { headers });
  const request = await next();
  expect(request.query).toEqual({ kind: "validate", selection: file });
  respond(request, file);
  expect((await pending).status).toBe(404);
  noLaunch();
}, 30_000);
