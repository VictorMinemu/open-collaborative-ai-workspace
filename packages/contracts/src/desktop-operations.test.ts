import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Ok } from "./common";
import { WorkspaceOperationRequest, workspaceOperation } from "./desktop-operations";
import { WorkProjectCreation, WorkProjectCreationTargets, WorkProjectDetail } from "./work-projects";
import {
  AssignPreview,
  AssignWorkSessionResult,
  AudiencePeople,
  UpdateWorkSessionVisibilityRequest,
  UpdateWorkSessionVisibilityResult,
  WorkApproval,
  WorkSession,
} from "./work-session";

it("allows only the frozen checkpoint cursor on the member session read", () => {
  const detail = "/api/v1/work-sessions/01a11635-d6e7-7c87-9f17-0000000000c1";
  const query = "?checkpointCursor=page_1-2";
  expect(workspaceOperation("GET", detail)?.scope).toBe("member");
  expect(workspaceOperation("GET", detail + query)?.scope).toBe("member");
  for (const path of [
    `${detail}?checkpointCursor=`,
    `${detail}?checkpointCursor=${"A".repeat(129)}`,
    `${detail}?checkpointCursor=..`,
    `${detail}${query}&checkpointCursor=page`,
    `${detail}${query}&limit=999`,
    `${detail}/diff${query}`,
  ])
    expect(workspaceOperation("GET", path)).toBeNull();
  expect(workspaceOperation("POST", detail + query)).toBeNull();
});

const workspaceUser = { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() };
const work = "/api/v1/work-sessions";
const messageId = randomUUID();
const ref = { messageId, version: 1, generation: randomUUID(), revision: "a".repeat(64) };
const write = (method: string, path: string, body: unknown) => ({
  method,
  path,
  viewer: workspaceUser,
  contentType: "application/json",
  body,
});
const permits = (call: unknown) => WorkspaceOperationRequest.safeParse(call).success;

it("sends Work Zone decisions to the primary workspace for exactly one session and approval", () => {
  const path = `${work}/${randomUUID()}/approvals/${randomUUID()}`;
  const call = write("POST", path, { decision: "deny", comment: "Leave the file as it is" });
  expect(workspaceOperation("POST", path)).toMatchObject({ primary: true, scope: "member" });
  expect(workspaceOperation("POST", path)?.reply).toBe(WorkApproval);
  expect(permits(call)).toBe(true);
  for (const decision of ["once", "session"]) expect(permits(write("POST", path, { decision }))).toBe(true);
  for (const invalid of [
    { ...call, viewer: undefined },
    { ...call, path: path.slice(0, path.lastIndexOf("/")) },
    { ...call, path: `${path}?decision=deny` },
    { ...call, method: "PATCH" },
    { ...call, body: { decision: "approve" } },
    { ...call, body: { decision: "deny", approvalId: randomUUID() } },
  ])
    expect(permits(invalid)).toBe(false);
});

it("checks the exact session menu methods, bodies and response schemas", () => {
  const path = `${work}/${randomUUID()}`;
  const preview = { method: "GET", path: `${path}/assign`, viewer: workspaceUser };
  expect(permits(preview)).toBe(true);
  expect(workspaceOperation("GET", preview.path)?.reply).toBe(AssignPreview);
  expect(workspaceOperation("GET", preview.path)?.primary).toBe(true);
  expect(permits({ ...preview, body: {} })).toBe(false);
  expect(permits(write("PATCH", path, { title: "" }))).toBe(false);
  for (const [call, reply] of [
    [write("PATCH", path, { title: "Review notes" }), WorkSession],
    [write("POST", `${path}/archive`, {}), Ok],
    [write("POST", `${path}/assign`, {}), AssignWorkSessionResult],
    [write("POST", `${path}/settle`, {}), WorkSession],
    [write("POST", `${path}/unsettle`, {}), WorkSession],
  ] as const) {
    expect(permits(call), call.path).toBe(true);
    expect(workspaceOperation(call.method, call.path)?.primary).toBe(true);
    expect(workspaceOperation(call.method, call.path)?.reply).toBe(reply);
    expect(permits({ ...call, viewer: undefined })).toBe(false);
    expect(permits({ ...call, path: `${call.path}?extra=1` })).toBe(false);
    expect(permits({ ...call, body: { ...(call.body as object), userId: randomUUID() } })).toBe(false);
  }
});

it("binds the New project dialog to the viewer and the typed creation endpoints", () => {
  const projects = "/api/v1/work-projects";
  const targets = `${projects}/creation-targets`;
  const creations = `${projects}/creations`;
  const status = `${creations}/${randomUUID()}`;
  const team = { name: "Notes", parentId: randomUUID() };
  const folder = { ...team, deviceId: randomUUID(), source: { kind: "empty" } };
  for (const [call, reply] of [
    [{ method: "GET", path: targets, viewer: workspaceUser }, WorkProjectCreationTargets],
    [write("POST", creations, folder), WorkProjectCreation],
    [{ method: "GET", path: status, viewer: workspaceUser }, WorkProjectCreation],
    [write("POST", projects, team), WorkProjectDetail],
  ] as const) {
    expect(permits(call), call.path).toBe(true);
    expect(workspaceOperation(call.method, call.path)?.primary).toBe(true);
    expect(workspaceOperation(call.method, call.path)?.reply).toBe(reply);
    expect(permits({ ...call, viewer: undefined })).toBe(false);
    expect(permits({ ...call, path: `${call.path}?extra=1` })).toBe(false);
  }
  expect(permits(write("POST", projects, folder))).toBe(false);
  expect(permits(write("POST", creations, team))).toBe(false);
  expect(permits(write("POST", creations, { ...folder, folder: "another" }))).toBe(false);
  expect(permits(write("POST", status, folder))).toBe(false);
});

it("admits a minimal direct launch receipt only on the primary member's exact operation read", () => {
  const operationId = randomUUID();
  const path = `/api/v1/work-admissions/by-operation/${operationId}`;
  const call = { method: "GET", path, viewer: workspaceUser };
  const receipt = { operationId, state: "activated", activeSessionId: randomUUID() };
  expect(permits(call)).toBe(true);
  const op = workspaceOperation("GET", path);
  expect(op?.primary).toBe(true);
  expect(op?.reply.safeParse(receipt).success).toBe(true);
  for (const bad of [
    { ...call, viewer: undefined },
    { ...call, method: "POST" },
    { ...call, body: {} },
    { ...call, path: `${path}?actor=another` },
    { ...call, path: `${path}/more` },
    { ...call, path: path.replace(operationId, "not-an-id") },
  ])
    expect(permits(bad)).toBe(false);
  for (const change of [
    { state: "pending" },
    { activeSessionId: undefined },
    { task: "private" },
    { requestId: randomUUID() },
  ])
    expect(op?.reply.safeParse({ ...receipt, ...change }).success).toBe(false);
  const byId = workspaceOperation("GET", `/api/v1/work-admissions/${operationId}`);
  expect(byId?.reply.safeParse(receipt).success).toBe(false);
});

it("admits a strict confirmation without widening ordinary desktop session creation", () => {
  const operationId = randomUUID();
  const origin = {
    operationId,
    revision: 1,
    reviewId: randomUUID(),
    fingerprint: "b".repeat(64),
    confirmed: true,
  };
  const create = write("POST", work, { operationId, origin });
  expect(permits(create)).toBe(true);
  expect(permits(write("POST", work, { projectId: randomUUID() }))).toBe(true);
  expect(permits(write("POST", work, { scratch: { deviceId: randomUUID() } }))).toBe(false);
  for (const change of [
    { projectId: randomUUID() },
    { prompt: "Second task" },
    { visibility: { kind: "owner" } },
    { runtime: "codex" },
    { operationId: randomUUID() },
    { origin: { ...origin, confirmed: false } },
  ])
    expect(permits({ ...create, body: { operationId, origin, ...change } })).toBe(false);
});

it("binds a card Open to its message and permits only the two complete Follow forms", () => {
  const path = `${work}/origins/${messageId}`;
  const read = { method: "GET", viewer: workspaceUser, path };
  const open = write("POST", path + "/open", { origin: ref });
  expect(permits(read)).toBe(true);
  expect(permits(open)).toBe(true);
  for (const bad of [
    { ...open, path: `${work}/origins/${randomUUID()}/open` },
    { ...open, body: { ...open, target: "/work-zone" } },
    { ...read, path: path + "?session=other" },
    { ...read, path: path.replace(messageId, messageId.toUpperCase()) },
    { ...open, viewer: undefined },
    { ...read, path: path + "/open" },
    { ...open, path: open.path + "/.." },
  ])
    expect(permits(bad)).toBe(false);
  for (const method of ["PUT", "DELETE"]) {
    const direct = { method, viewer: workspaceUser, path: `${work}/${randomUUID()}/follow` };
    const source = write(method, direct.path, { origin: ref });
    expect(permits(direct)).toBe(true);
    expect(permits(source)).toBe(true);
    for (const bad of [
      { ...direct, body: source.body },
      { ...direct, contentType: source.contentType },
      { ...source, body: {} },
      { ...source, body: { origin: { ...ref, revision: 1 } } },
      { ...source, body: { origin: ref, readerId: randomUUID() } },
    ])
      expect(permits(bad)).toBe(false);
  }
});

it("binds installed Share to the current session, viewer and exact visibility contracts", () => {
  const path = `${work}/${randomUUID()}/visibility`;
  const people = `${path}/people`;
  const read = { method: "GET", path: people, viewer: workspaceUser };
  const userId = randomUUID();
  const body = { kind: "people", userIds: [userId] };
  const save = write("PUT", path, body);
  expect.soft(workspaceOperation("GET", people)).toMatchObject({ scope: "member", primary: true });
  expect(workspaceOperation("PUT", path)).toMatchObject({ scope: "member", primary: true });
  expect(workspaceOperation("GET", people)?.reply).toBe(AudiencePeople);
  expect(workspaceOperation("PUT", path)?.body).toBe(UpdateWorkSessionVisibilityRequest);
  expect(workspaceOperation("PUT", path)?.reply).toBe(UpdateWorkSessionVisibilityResult);
  expect(permits(read)).toBe(true);
  expect(permits({ ...read, path: `${people}?q=Pia%20G%C3%B3mez` })).toBe(true);
  for (const audience of [body, { kind: "owner" }, { kind: "project" }, { kind: "teams", teamIds: [userId] }])
    expect(permits(write("PUT", path, audience))).toBe(true);
  for (const invalid of [
    { ...read, viewer: undefined },
    { ...read, body: {} },
    { ...read, path: `${people}?q=A&q=B` },
    { ...read, path: `${people}?q=${"X".repeat(101)}` },
    { ...read, path: `${people}?projectId=${userId}` },
    { ...save, viewer: undefined },
    { ...save, contentType: undefined },
    { ...save, path: people },
    { ...save, path: `${path}?q=Pia` },
    { ...save, method: "POST" },
    { ...save, body: { ...body, viewerId: userId } },
    { ...save, body: { ...body, kind: "owner" } },
    { ...save, body: { ...body, userIds: [] } },
    { ...save, body: { ...body, userIds: [userId, userId] } },
  ])
    expect(permits(invalid)).toBe(false);
});

it("admits only the primary member's read-only runtime account preview for one exact device", () => {
  const deviceId = randomUUID();
  const base = "/api/v1/account-pool/preview";
  const path = `${base}?deviceId=${deviceId}`;
  const read = { method: "GET", viewer: workspaceUser, path };
  expect(permits(read)).toBe(true);
  const operation = workspaceOperation("GET", path);
  expect(operation?.primary).toBe(true);
  const preview = {
    "claude-code": { source: "pool", strategy: "failover", ready: 1 },
    codex: { source: "none", resetsAt: null },
  };
  expect(
    operation?.reply.parse({
      ...preview,
      "claude-code": { ...preview["claude-code"], accountId: randomUUID(), label: "private" },
    }),
  ).toEqual(preview);
  for (const bad of [
    { ...read, viewer: undefined },
    { ...read, method: "POST" },
    { ...read, path: base },
    { ...read, path: `${base}?deviceId=other` },
    { ...read, path: `${path}&deviceId=${randomUUID()}` },
    { ...read, path: `${path}&includeAccounts=1` },
  ])
    expect(permits(bad)).toBe(false);
});

it("limits destination member search to the current installed user's exact search query", () => {
  const path = `/api/v1/projects/${randomUUID()}/audience/people`;
  const read = { method: "GET", viewer: workspaceUser, path };
  expect(permits(read)).toBe(true);
  expect(permits({ ...read, path: path + "?q=Sam%20Lee" })).toBe(true);
  for (const suffix of ["?group=other", "?q=Sam&q=Lee", "?q=" + "X".repeat(1000)]) {
    expect(permits({ ...read, path: path + suffix })).toBe(false);
  }
});

it("enumerates file publications, shares, result posts and the private redemption method", () => {
  const path = `${work}/${randomUUID()}/artifacts`;
  const file = path + "/" + randomUUID();
  const read = (path: string) => ({ method: "GET", viewer: workspaceUser, path });
  for (const target of [
    path,
    path + "?sharing=true",
    path + "/transfers/" + randomUUID(),
    path.replace("/artifacts", "/visibility"),
  ]) {
    expect(permits(read(target))).toBe(true);
    expect(permits({ ...read(target), viewer: undefined })).toBe(false);
    expect(permits(read(target + "?viewer=other"))).toBe(false);
  }
  const share = { version: 1, shareId: randomUUID(), expectedGeneration: 2 };
  const grant = write("POST", file + "/shares", { ...share, recipientId: randomUUID() });
  const revoke = write("DELETE", file + "/shares", share);
  const deliver = write("POST", file + "/result", {
    operationId: randomUUID(),
    expectedArtifactVersion: 1,
    destination: { kind: "ai_origin" },
  });
  const issue = write("POST", file + "/links", { version: 1, action: "preview" });
  for (const call of [grant, revoke, deliver, issue]) {
    expect(permits(call)).toBe(true);
    expect(permits({ ...call, body: { ...(call.body as object), userId: randomUUID() } })).toBe(false);
    expect(permits({ ...call, path: call.path + "?override=true" })).toBe(false);
  }
  const redeem = "/api/v1/work-artifacts/redeem?token=" + "x".repeat(64);
  expect(workspaceOperation("POST", issue.path)?.transfer).toBe("artifact");
  expect(workspaceOperation("GET", redeem)?.transfer).toBe("artifact");
  const validation = redeem.replace("/redeem?", "/validate?");
  expect(workspaceOperation("GET", validation)).toMatchObject({ primary: true, transfer: "artifact" });
  expect(workspaceOperation("HEAD", validation)).toBeNull();
  expect(workspaceOperation("POST", validation)).toBeNull();
  for (const target of [
    redeem + "x",
    redeem + "&offset=1",
    redeem + "#",
    redeem.replace("token", "next"),
    `${validation}&offset=1`,
    validation.replace("token", "next"),
    `${validation}x`,
    "/api/v1/runtime/artifacts/" + randomUUID(),
  ]) {
    expect(workspaceOperation("GET", target)).toBeNull();
  }
  expect(workspaceOperation("HEAD", redeem)).toBeNull();
});

// OCW-002 and OCW-012: the installed client must reach the same card decision, question answer and
// clock routes as the web client. The owning modules still decide every call for the cookie owner.
it("admits card reads, decisions and answers with their exact bodies", () => {
  const card = `/api/v1/cards/${randomUUID()}`;
  expect(workspaceOperation("GET", card)).toMatchObject({ scope: "member" });
  expect(workspaceOperation("GET", `${card}?view=full`)).toBeNull();
  expect(workspaceOperation("DELETE", card)).toBeNull();
  const actionHash = "a".repeat(64);
  for (const body of [
    { outcome: "approved" },
    { outcome: "denied" },
    { outcome: "approved", actionHash, note: "Fine", scope: "once" },
  ])
    expect(permits(write("POST", `${card}/decision`, body))).toBe(true);
  for (const call of [
    write("POST", `${card}/decision`, { outcome: "maybe" }),
    write("POST", `${card}/decision`, { outcome: "denied", scope: "always" }),
    { ...write("POST", `${card}/decision`, { outcome: "approved" }), viewer: undefined },
    write("POST", `${card}/decision?force=1`, { outcome: "approved" }),
    write("PATCH", `${card}/decision`, { outcome: "approved" }),
  ])
    expect(permits(call)).toBe(false);
  expect(permits(write("POST", `${card}/answer`, { option: 0 }))).toBe(true);
  expect(permits(write("POST", `${card}/answer`, { other: "Next week" }))).toBe(true);
  expect(permits(write("POST", `${card}/answer`, { option: 0, other: "both" }))).toBe(false);
  expect(workspaceOperation("POST", "/api/v1/cards/not-an-id/decision")).toBeNull();
});

it("admits one clock tap with the strict clock body", () => {
  const tap = {
    action: "clock_in",
    clientKey: randomUUID(),
    clientAt: new Date().toISOString(),
    source: "sidebar",
  };
  expect(permits(write("POST", "/api/v1/hr/clock", tap))).toBe(true);
  expect(permits(write("POST", "/api/v1/hr/clock", { ...tap, personId: randomUUID() }))).toBe(false);
  expect(permits(write("POST", "/api/v1/hr/clock", { ...tap, breakType: "lunch" }))).toBe(false);
  expect(permits({ ...write("POST", "/api/v1/hr/clock", tap), viewer: undefined })).toBe(false);
  expect(workspaceOperation("POST", "/api/v1/hr/clock?at=now")).toBeNull();
});

// OCW-013 and OCW-014: main redeems a member attachment link only through this exact byte read.
it("admits the member attachment download only as a byte transfer with content=1", () => {
  const download = `/api/v1/attachments/${randomUUID()}/download`;
  expect(workspaceOperation("GET", `${download}?content=1`)).toMatchObject({
    scope: "member",
    transfer: "file",
  });
  for (const target of [download, `${download}?content=0`, `${download}?content=1&x=1`])
    expect(workspaceOperation("GET", target)).toBeNull();
  expect(workspaceOperation("POST", `${download}?content=1`)).toBeNull();
});
