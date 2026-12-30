import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Ok } from "./common";
import {
  typedWorkspaceRoute,
  WORKSPACE_GENERIC_DENYLIST,
  WorkspaceOperationRequest,
  workspaceOperation,
} from "./desktop-operations";
import { WorkspaceAuthRequest } from "./desktop-workspace";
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
    { ...call, path: `${path}?decision=deny` },
    { ...call, method: "PATCH" },
    { ...call, body: { decision: "approve" } },
    { ...call, body: { decision: "deny", approvalId: randomUUID() } },
  ])
    expect(permits(invalid)).toBe(false);
  // ADR-0116: a shorter path is at most an ordinary member request, never the primary decision.
  const shorter = workspaceOperation("POST", path.slice(0, path.lastIndexOf("/")));
  expect(shorter).toMatchObject({ generic: true });
  expect(shorter?.primary).toBeUndefined();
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
    { ...call, path: path.replace(operationId, "not-an-id") },
  ])
    expect(permits(bad)).toBe(false);
  // ADR-0116: a longer path is at most an ordinary member request without the admission checks.
  expect(workspaceOperation("GET", `${path}/more`)).toMatchObject({ generic: true });
  expect(workspaceOperation("GET", `${path}/more`)?.admission).toBeUndefined();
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
  for (const audience of [
    body,
    { ...body, shareProjectWith: [userId] },
    { kind: "owner" },
    { kind: "project" },
    { kind: "teams", teamIds: [userId] },
  ])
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
    { ...save, body: { kind: "project", shareProjectWith: [userId] } },
    { ...save, body: { ...body, shareProjectWith: [randomUUID()] } },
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

// ---------------------------------------------------------------- generic member pass-through (ADR-0116)

const v1 = "/api/v1";
const uuid = () => randomUUID();

it("keeps every typed operation exactly as it was, with all of its flags", () => {
  const session = `${work}/${uuid()}`;
  for (const [method, path, flags] of [
    ["GET", `${v1}/connectors`, {}],
    ["PATCH", session, { primary: true }],
    ["POST", work, { primary: true, admission: "start" }],
    ["POST", `${v1}/conversations/${uuid()}/export`, { transfer: "export" }],
    ["GET", `${v1}/memory/scopes/${uuid()}/file?path=MEMORY.md`, { textDownload: "memory" }],
    ["GET", `${v1}/invitations/${uuid()}`, { scope: "public" }],
    ["POST", `${v1}/setup`, { scope: "join" }],
  ] as const) {
    const op = workspaceOperation(method, path);
    expect(op, path).toMatchObject(flags);
    expect(op && "generic" in op, path).toBe(false);
    expect(workspaceOperation(method, path), path).toBe(op);
  }
  const alert = workspaceOperation("GET", `${v1}/me/notices/${uuid()}?workAlert=1`);
  expect(alert?.scope).toBe("member");
  expect(alert && "generic" in alert).toBe(false);
});

it("reads a transcript page of the web's two sizes: 50, and 1 for the newest message", () => {
  const page = `${v1}/conversations/${uuid()}/messages`;
  for (const limit of ["1", "50"]) {
    const op = workspaceOperation("GET", `${page}?limit=${limit}`);
    expect(op?.scope, limit).toBe("member");
    expect(op && "generic" in op, limit).toBe(false);
  }
  expect(workspaceOperation("GET", `${page}?before=9&limit=1`)).not.toBeNull();
  for (const limit of ["0", "2", "51", "200", "01"])
    expect(workspaceOperation("GET", `${page}?limit=${limit}`)).toBeNull();
});

it("falls back to one generic member operation for untyped member routes", () => {
  for (const [method, path] of [
    ["POST", `${v1}/mcp-servers`],
    ["PATCH", `${v1}/mcp-servers/${uuid()}`],
    ["DELETE", `${v1}/channels/${uuid()}/members/${uuid()}`],
    ["GET", `${v1}/me/sessions?limit=20&cursor=abc`],
    ["PUT", `${v1}/hr/months/2026-12/inputs`],
    ["POST", `${v1}/connectors/oauth/complete`],
    ["GET", `${v1}/memory/files/${uuid()}/history?scope=a%20b`],
    ["PUT", `${v1}/skills/${uuid()}/working/files/docs%2Fguide.md`.replace("%2F", "/")],
    ["DELETE", `${v1}/skills/${uuid()}/working/files/SKILL.md`],
  ] as const) {
    const op = workspaceOperation(method, path);
    expect(op, `${method} ${path}`).toMatchObject({ scope: "member", generic: true });
    for (const flag of ["primary", "admission", "transfer", "textDownload", "body", "query", "raw"])
      expect(op && flag in op, flag).toBe(false);
    expect(op?.reply.safeParse([1, "two", { three: null }]).success).toBe(true);
  }
  expect(workspaceOperation("POST", `${v1}/mcp-servers`)).toBe(
    workspaceOperation("GET", `${v1}/me/sessions`),
  );
});

it("never falls back when a typed entry exists for the same method and template", () => {
  const id = uuid();
  for (const [method, path] of [
    ["GET", `${v1}/connectors?unlisted=1`],
    ["GET", `${v1}/work-sessions/${id}/transcript?limit=999`],
    ["GET", `${v1}/work-sessions/${id.toUpperCase()}/transcript`],
    ["GET", `${v1}/work-sessions/%${id.charCodeAt(0).toString(16)}${id.slice(1)}/transcript`],
    ["PUT", `${work}/${id.toUpperCase()}/follow`],
    ["POST", `${work}/${id}/files/LOOKUP`.replace("LOOKUP", "%6Cookup")],
    ["GET", `${v1}/work-sessions/${id}/%74ranscript`],
    ["GET", `${v1}/hr/months/2026-13`.replace("13", "12") + "?x=1"],
  ] as const)
    expect(workspaceOperation(method, path), `${method} ${path}`).toBeNull();
});

it("never falls back into a typed-only family, by any method or spelling", () => {
  const id = uuid();
  for (const [method, path] of [
    ["POST", `${work}/${id}`],
    ["GET", `${work}/${id}/approvals/${uuid()}`],
    ["POST", `${work}/history`],
    ["DELETE", `${work}/${id}/archive`],
    ["PATCH", `${work}/${id.toUpperCase()}`],
    ["PATCH", `${work}/not-an-id`],
    ["DELETE", `${v1}/work-admissions/${id}/decision`],
    ["GET", `${v1}/devices/${id}/work-host-grants/${id}`],
    ["PATCH", `${v1}/devices/${id}/work-host-grants`],
    ["GET", `${v1}/me/exports/${id}/anything`],
    ["DELETE", `${v1}/me/exports`],
    ["GET", `${v1}/me/incognito/history`],
    ["GET", `${v1}/work-artifacts/other`],
    ["POST", `${v1}/conversations/${id}/export`.replace("export", "%65xport")],
    ["GET", `${v1}/skills/${id}/versions/1/files/a%2Fb`],
    ["GET", `${v1}/skills/${id}/versions/working/files/..`],
    ["DELETE", `${v1}/memory/scopes/${id}/file?path=MEMORY.md`],
    ["POST", `${v1}/agents/${id}/sandbox/files/download?path=a`],
  ] as const)
    expect(workspaceOperation(method, path), `${method} ${path}`).toBeNull();
});

it("refuses every denylisted family for every method", () => {
  expect(WORKSPACE_GENERIC_DENYLIST.length).toBeGreaterThan(10);
  for (const entry of WORKSPACE_GENERIC_DENYLIST) {
    expect(entry.reason.length, entry.path).toBeGreaterThan(10);
    const samples = [`${v1}/${entry.path}`];
    if (entry.match === "prefix") samples.push(`${v1}/${entry.path}/${uuid()}`, `${v1}/${entry.path}/x/y`);
    for (const path of samples)
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        const op = workspaceOperation(method, path);
        expect(op === null || op.scope !== "member", `${method} ${path}`).toBe(true);
      }
  }
  for (const path of [
    "runtime/version",
    "model-proxy/openai/v1/responses",
    "devices/enroll",
    "devices/enrollments",
    "devices/pairings/approve",
    "devices/challenge",
    "devices/token",
    "connectors/oauth/callback",
    "connectors/advanced/callback",
    "me/external-mcp/callback?code=x&state=y",
    "ocw-mcp",
    "mini-apps/viewer/abi-1",
    "files/preview",
    "hooks/abc",
    "native-notices/retire",
    "me",
    "setup/status",
    "auth/capabilities",
    "password-reset/request",
    "work-prompt-origins",
  ])
    expect(workspaceOperation("POST", `${v1}/${path}`), path).toBeNull();
  // An exact entry never swallows its siblings.
  expect(workspaceOperation("POST", `${v1}/files/preview-token`)?.generic).toBeUndefined();
  expect(workspaceOperation("GET", `${v1}/me/sessions`)?.generic).toBe(true);
  expect(workspaceOperation("GET", `${v1}/me/external-mcp`)?.generic).toBe(true);
  // The skill working-copy upload is typed (its signed URL stays in main); no other spelling is generic.
  const upload = workspaceOperation("POST", `${v1}/skills/${uuid()}/working/upload`);
  expect(upload?.generic).toBeUndefined();
  expect(upload?.scope).toBe("member");
  expect(
    workspaceOperation("POST", `${v1}/skills/${uuid().toUpperCase()}/working/upload`)?.generic,
  ).toBeUndefined();
  for (const odd of [`${v1}/skills/x/working/upload`, `${v1}/skills/x/Working/Upload`])
    expect(workspaceOperation("POST", odd), odd).toBeNull();
  expect(workspaceOperation("GET", `${v1}/ocw-mcp-settings`)?.generic).toBe(true);
  expect(workspaceOperation("GET", `${v1}/devices/${uuid()}/bot-consents`)?.generic).toBe(true);
});

it("refuses malformed generic paths and methods", () => {
  const ok = `${v1}/mcp-servers`;
  expect(workspaceOperation("POST", ok)?.generic).toBe(true);
  for (const [method, path] of [
    ["POST", `${ok}/${"a".repeat(2048)}`],
    ["POST", `${ok}#x`],
    ["GET", `${ok}?a=1?b=2`],
    ["GET", `${ok}?`],
    ["GET", `${ok}?a=1&a=2`],
    ["GET", `${ok}?a=%7e`],
    ["GET", `${ok}?a=b c`],
    ["GET", `${ok}?${Array.from({ length: 33 }, (_, i) => `k${i}=1`).join("&")}`],
    ["POST", `${v1}/mcp-servers//x`],
    ["POST", `${ok}/`],
    ["POST", `${ok}/./x`],
    ["POST", `${ok}/../me`],
    ["POST", `${ok}/%2e/x`],
    ["POST", `${ok}/%2E%2e/me`],
    ["POST", `${ok}/a%2fb`],
    ["POST", `${ok}/a\\b`],
    ["POST", `${ok}/a%5cb`],
    ["POST", `${ok}/a%00b`],
    ["POST", `${ok}/a%1Fb`],
    ["POST", `${ok}/a\u0001b`],
    ["POST", `${ok}/a%zzb`],
    ["POST", `${ok}/a b`],
    ["POST", `${ok}/a"b`],
    ["POST", `${ok}/<x>`],
    ["POST", "/api/v2/mcp-servers"],
    ["POST", "/api/auth/sign-up/email"],
    ["POST", "https://example.test/api/v1/mcp-servers"],
    ["HEAD", ok],
    ["OPTIONS", ok],
    ["TRACE", ok],
    ["post", ok],
  ] as const)
    expect(workspaceOperation(method, path), `${method} ${path}`).toBeNull();
  expect(
    workspaceOperation(
      "GET",
      `${v1}/me/sessions?${Array.from({ length: 32 }, (_, i) => `k${i}=1`).join("&")}`,
    ),
  ).not.toBeNull();
  expect(workspaceOperation("GET", `${v1}/members/me%40example.test:x~y`)?.generic).toBe(true);
});

it("validates generic bodies, viewers and confirmations", () => {
  const path = `${v1}/mcp-servers`;
  const base = { method: "POST", path, viewer: workspaceUser };
  expect(permits(base)).toBe(true);
  for (const body of [{ a: 1 }, [1, 2], "text", 3, true, null])
    expect(permits({ ...base, contentType: "application/json", body }), JSON.stringify(body)).toBe(true);
  expect(permits({ ...base, contentType: "application/octet-stream", body: new Uint8Array(4) })).toBe(false);
  expect(permits({ ...base, contentType: "text/plain", body: "x" })).toBe(false);
  expect(permits({ ...base, body: { a: 1 } })).toBe(false);
  expect(permits({ ...base, viewer: undefined })).toBe(false);
  const proof = "A".repeat(43);
  expect(permits({ ...base, confirmation: proof })).toBe(true);
  expect(permits({ ...base, confirmation: "short" })).toBe(false);
  expect(permits({ ...base, confirmation: `${proof}=` })).toBe(false);
  // Typed member operations without a transfer may carry one too.
  expect(
    permits({ method: "GET", path: `${v1}/connectors`, viewer: workspaceUser, confirmation: proof }),
  ).toBe(true);
  expect(permits({ method: "GET", path: `${v1}/invitations/${uuid()}`, confirmation: proof })).toBe(false);
  expect(permits({ ...write("POST", `${v1}/setup`, {}), viewer: undefined, confirmation: proof })).toBe(
    false,
  );
  expect(
    permits({
      ...write("POST", `${v1}/conversations/${uuid()}/export`, { format: "md" }),
      confirmation: proof,
    }),
  ).toBe(false);
});

it("admits only the fixed raw uploads, with their own types, sizes, queries and headers", () => {
  const audio = new Uint8Array(16);
  const raw = (path: string, contentType: string, body: unknown = audio) => ({
    method: "POST",
    path,
    viewer: workspaceUser,
    contentType,
    body,
  });
  const dictation = `${v1}/me/dictation?durationMs=1200`;
  const segment = `${v1}/me/meetings/audio/${uuid()}/segments/3/${uuid()}`;
  const preview = `${v1}/keychain/import/preview`;
  const confirm = `${v1}/keychain/import/confirm`;
  for (const [path, type] of [
    [dictation, "audio/webm"],
    [dictation, "audio/wav"],
    [segment, "audio/wav"],
    [`${segment}?replace=${uuid()}`, "audio/wav"],
    [preview, "application/octet-stream"],
    [confirm, "application/octet-stream"],
    [`${v1}/apps/${uuid()}/files?name=foto%201.jpg`, "application/octet-stream"],
  ] as const) {
    const op = workspaceOperation("POST", path);
    expect(op?.raw, path).toBeDefined();
    expect(op?.generic).toBe(true);
    expect(permits(raw(path, type)), `${path} ${type}`).toBe(true);
    expect(permits(raw(path, "application/json", { a: 1 }))).toBe(false);
    expect(permits({ ...raw(path, type), viewer: undefined })).toBe(false);
    expect(permits(raw(path, type, new Uint8Array(0)))).toBe(false);
    expect(permits(raw(path, type, "bytes"))).toBe(false);
  }
  expect(permits(raw(dictation, "audio/webm;codecs=opus"))).toBe(false);
  expect(permits(raw(dictation, "video/webm"))).toBe(false);
  expect(permits(raw(segment, "audio/webm"))).toBe(false);
  expect(permits(raw(preview, "audio/wav"))).toBe(false);
  expect(permits({ ...raw(confirm, "application/octet-stream"), confirmation: "A".repeat(43) })).toBe(true);
  expect(permits({ ...raw(preview, "application/octet-stream"), confirmation: "A".repeat(43) })).toBe(false);
  const dictationOp = workspaceOperation("POST", dictation)?.raw;
  expect(dictationOp && permits(raw(dictation, "audio/wav", new Uint8Array(dictationOp.maxBytes + 1)))).toBe(
    false,
  );
  for (const path of [
    `${v1}/me/dictation`,
    `${v1}/me/dictation?durationMs=0`,
    `${v1}/me/dictation?durationMs=1&x=1`,
    `${v1}/me/meetings/audio/${uuid()}/segments/24/${uuid()}`,
    `${v1}/me/meetings/audio/${uuid()}/segments/01/${uuid()}`,
    `${v1}/me/meetings/audio/${uuid()}/segments/1/${uuid()}?replace=x`,
  ])
    expect(permits(raw(path, path.includes("dictation") ? "audio/webm" : "audio/wav")), path).toBe(false);
  // A raw route is never a JSON route.
  expect(permits({ method: "POST", path: preview, viewer: workspaceUser })).toBe(false);
  expect(workspaceOperation("GET", `${v1}/me/dictation`)?.raw).toBeUndefined();
});

it("keeps every installation request off the generic path", () => {
  for (const { shape } of WorkspaceAuthRequest.options)
    if (shape.path.value.startsWith("/api/v1/"))
      expect(workspaceOperation(shape.method.value, shape.path.value), shape.path.value).toBeNull();
  expect(workspaceOperation("POST", "/api/v1/work-prompt-origins")).toBeNull();
});

it("names typed route shapes whatever their query, for the coverage guards", () => {
  expect(typedWorkspaceRoute("GET", `${v1}/hr/raise-rules`)).toBe(true);
  expect(typedWorkspaceRoute("GET", `${v1}/work-artifacts/redeem`)).toBe(true);
  expect(typedWorkspaceRoute("GET", `${v1}/skills/${uuid()}/versions/3/files/SKILL.md`)).toBe(true);
  expect(typedWorkspaceRoute("GET", `${v1}/connectors?x=1`)).toBe(true);
  expect(typedWorkspaceRoute("POST", `${v1}/hr/raise-rules`)).toBe(false);
  expect(typedWorkspaceRoute("POST", `${v1}/mcp-servers`)).toBe(false);
  expect(typedWorkspaceRoute("GET", "/api/v2/connectors")).toBe(false);
});

// OCW-002 and OCW-012: the installed client must reach the same card decision, question answer and
// clock routes as the web client. The owning modules still decide every call for the cookie owner.
it("admits card reads, decisions and answers with their exact bodies", () => {
  const card = `/api/v1/cards/${randomUUID()}`;
  expect(workspaceOperation("GET", card)).toMatchObject({ scope: "member" });
  expect(workspaceOperation("GET", `${card}?view=full`)).toBeNull();
  // ADR-0116: an untyped method falls back to the generic member pass-through; the API decides it.
  expect(workspaceOperation("DELETE", card)).toMatchObject({ scope: "member", generic: true });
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
  ])
    expect(permits(call)).toBe(false);
  // ADR-0116: another method on the route is no longer refused here; the API answers it (404).
  expect(workspaceOperation("PATCH", `${card}/decision`)).toMatchObject({ generic: true });
  expect(permits(write("POST", `${card}/answer`, { option: 0 }))).toBe(true);
  expect(permits(write("POST", `${card}/answer`, { other: "Next week" }))).toBe(true);
  expect(permits(write("POST", `${card}/answer`, { option: 0, other: "both" }))).toBe(false);
  // ADR-0116: a non-id path is not the typed route; it passes generically and the API refuses it.
  expect(workspaceOperation("POST", "/api/v1/cards/not-an-id/decision")).toMatchObject({ generic: true });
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

// ADR-0177: without it the installed app would keep a person's order on that computer only.
it("admits the person's own order of the sidebar, with ids only", () => {
  const path = "/api/v1/me/sidebar/orders";
  expect(permits(write("PATCH", path, { orders: { "wz:sections": ["personal", randomUUID()] } }))).toBe(true);
  expect(permits(write("PATCH", path, { orders: { "wz:sections": ["Finance"] } }))).toBe(false);
  expect(permits(write("PATCH", path, { orders: { "wz:personal": [] }, userId: randomUUID() }))).toBe(false);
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
