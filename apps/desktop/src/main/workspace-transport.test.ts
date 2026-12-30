import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalPromptBody,
  MiniAppMount,
  miniAppSample,
  type PromptOriginChallenge,
  WorkSessionEditorRequest,
  WorkspaceRequest,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
  workspaceOperation,
  workspaceViewerKey,
} from "@ocw/contracts";
import type { IpcMainInvokeEvent, Session, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { Channels } from "../shared/channels";
import { requestDesktopEditor } from "./control-client";
import { LOCAL_RUNTIME_SENTENCES, LocalRuntimeUnavailable } from "./runtime-unavailable";
import type { StoredWorkspaceSession, WorkspaceSessionPersistence } from "./workspace-session-store";
import {
  createWorkspaceTransport,
  GENERIC_TIMEOUT_MS,
  type WorkspaceEditorSource,
  type WorkspacePromptSource,
} from "./workspace-transport";

vi.mock("./control-client", () => ({ requestDesktopEditor: vi.fn() }));

/** ADR-0116: an untyped member shape is at most a generic member request, never one with the typed checks. */
function unavailable<T extends { method: string; path: string }>(calls: T[]): T[] {
  return calls.filter((call) => {
    const op = workspaceOperation(call.method, call.path);
    if (!op?.generic) return true;
    expect(op.primary ?? op.admission ?? op.transfer ?? op.textDownload ?? op.raw, call.path).toBeUndefined();
    return false;
  });
}

const recordSocket = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  net: {
    WebSocket: class {
      close() {}
      constructor(url: string, options: unknown) {
        recordSocket(url, options);
      }
    },
  },
}));
const origin = "ocw-app://workspace";
const login = `${origin}/login`;
const base = "http://127.0.0.1:4000";
const signIn = {
  method: "POST",
  path: "/api/auth/sign-in/email",
  contentType: "application/json",
  body: { email: "user@example.test", password: randomUUID() },
};
const signOut = { method: "POST", path: "/api/auth/sign-out", contentType: "application/json", body: {} };
const me = { method: "GET", path: "/api/v1/me" };
const profile = {
  sessionId: randomUUID(),
  user: { id: randomUUID(), email: "user@example.test", name: "User", image: null },
  organization: { id: randomUUID(), name: "Group", slug: "group", role: "developer" },
};
function frame() {
  return { url: login, origin, parent: null, detached: false };
}
function cookie(changes: Partial<Electron.Cookie> = {}): Electron.Cookie {
  return {
    name: "ocw.session_token",
    value: randomUUID(),
    httpOnly: true,
    hostOnly: true,
    path: "/",
    domain: "127.0.0.1",
    secure: false,
    sameSite: "lax",
    ...changes,
  };
}
function session() {
  return {
    isPersistent: () => false,
    cookies: Object.assign(new EventEmitter(), {
      get: vi.fn(async (_filter: Electron.CookiesGetFilter) => [cookie()]),
      set: vi.fn(async (_details: Electron.CookiesSetDetails) => {}),
      remove: vi.fn(async (_url: string, _name: string) => {}),
    }),
    fetch: vi.fn(async (_url: string, _init: RequestInit) => Response.json({})),
    closeAllConnections: vi.fn(async () => {}),
    clearStorageData: vi.fn(async () => {}),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: {
      onBeforeRequest: vi.fn(),
      onBeforeSendHeaders: vi.fn(),
      onHeadersReceived: vi.fn(),
    },
  };
}
function fixture(
  chooseSave?: (name: string) => Promise<string | undefined>,
  promptOrigin?: WorkspacePromptSource,
  extra: { persist?: WorkspaceSessionPersistence } = {},
) {
  const renderer = session(),
    ordinary = session();
  const contents = {
    session: renderer,
    mainFrame: frame(),
    getURL: () => login,
    isDestroyed: () => false,
    send: vi.fn(),
  };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const jars: ReturnType<typeof session>[] = [];
  const send = vi.fn();
  const connect = vi.fn();
  const readCookie = session().cookies.get;
  const setup = {
    promptOrigin,
    chooseSave,
    server: "http://127.0.0.1:3000",
    contents: contents as unknown as WebContents,
    renderer: renderer as unknown as Session,
    defaultSession: ordinary as unknown as Session,
    network: () => {
      const jar = session();
      jar.fetch = send;
      jar.cookies.get = readCookie;
      jars.push(jar);
      return jar as unknown as Session;
    },
    connect,
    ...(extra.persist ? { persist: extra.persist } : {}),
  };
  const transport = createWorkspaceTransport(setup);
  const request = (data: unknown, source: unknown = event) =>
    transport.request(source as IpcMainInvokeEvent, data);
  return { renderer, ordinary, contents, event, setup, send, connect, readCookie, jars, transport, request };
}

it("packaged history and transcript accept only bounded GETs from the current workspace", async () => {
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const id = "acbb52ca-2de6-4d52-b832-efa3fed0c4f8";
  const history = "/api/v1/work-sessions/history";
  const transcript = `/api/v1/work-sessions/${id}/transcript`;
  const cursor = "a".repeat(96);
  const probe = "privatequeryprobe";
  const query = `?q=${probe}&limit=10&cursor=${cursor}`;
  const data = { sessionId: id, lastSeq: 3, items: [], matchSeq: null, before: null, after: null };
  const hit = { sessionId: id, cursor, snippet: "privateanswerprobe" };
  const matches = { items: [hit], nextCursor: null };
  for (const [path, response] of [
    [history + query, matches],
    [`${transcript}?before=${cursor}&limit=1`, data],
    [`${transcript}?after=${cursor}`, data],
  ] as const) {
    const { request, send, event, transport, contents, ordinary, renderer } = fixture();
    const call = { method: "GET", path, viewer };
    expect(workspaceOperation("GET", path)?.scope).toBe("member");
    expect((await request(call)).status).toBe(403);
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    send.mockClear();
    for (const bad of unavailable([
      { ...call, body: {} },
      { ...call, headers: { Cookie: "invalid" } },
      { ...call, viewer: undefined },
      ...["POST", "PATCH", "PUT", "DELETE"].map((method) => ({ ...call, method })),
      ...[
        history,
        `${history}?q=`,
        `${history}?q=${"q".repeat(161)}`,
        `${history}?q=a&q=b`,
        `${history}?q=a&limit=51`,
        `${history}?q=a&cursor=!`,
        `${history}?q=a&after=${cursor}`,
        `${path}&unlisted=1`,
        `${transcript}?before=${cursor}&after=${cursor}`,
        `${transcript}?before=short`,
        `${transcript}?limit=0`,
        transcript.replace(id, id.toUpperCase()),
        transcript.replace(id, `${id}%2f`),
        transcript.replace(id, "bad"),
        transcript.replace("transcript", "%74ranscript"),
        `https://unrelated.invalid${path}`,
      ].map((path) => ({ ...call, path })),
    ]))
      expect((await request(bad)).status).toBe(400);
    expect((await request({ ...call, viewer: { ...viewer, sessionId: randomUUID() } })).status).toBe(403);
    expect((await request(call, { ...event, senderFrame: frame() })).status).toBe(403);
    contents.session = ordinary;
    expect((await request(call)).status).toBe(403);
    contents.session = renderer;
    contents.getURL = () => "ocw-app://other/login";
    expect((await request(call)).status).toBe(403);
    contents.getURL = () => login;
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(Response.json(response));
    expect(await request(call)).toEqual({ status: 200, data: response });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      base + path,
      expect.objectContaining({
        method: "GET",
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      }),
    );
    for (const bad of [
      Response.json(response, { status: 202 }),
      Response.json({ ...response, extra: probe }),
      Response.json(
        path.startsWith(history)
          ? { ...matches, items: [{ ...hit, snippet: "q".repeat(241) }] }
          : { ...data, sessionId: randomUUID() },
      ),
    ]) {
      send.mockResolvedValueOnce(bad);
      expect(await request(call)).toEqual({ status: 502, data: null });
    }
    send.mockRejectedValueOnce(new Error(`${path} ${hit.snippet}`));
    const refused = await request(call);
    expect(refused.data).toBeNull();
    expect([probe, hit.snippet].some((value) => JSON.stringify(refused).includes(value))).toBe(false);
    const pending = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(pending.promise);
    const late = request(call);
    transport.navigate();
    pending.resolve(Response.json(response));
    expect(await late).toEqual({ status: 403, data: null });
    send.mockClear();
    expect((await request(call)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  }
});

it("packaged Follow and Unfollow are bound to one session", async () => {
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const sessionId = "acbb52ca-2de6-4d52-b832-efa3fed0c4f8";
  const path = `/api/v1/work-sessions/${sessionId}/follow`;
  for (const method of ["PUT", "DELETE"]) {
    const { request, send, event, transport, contents, ordinary, renderer } = fixture();
    const call = { method, path, viewer };
    const data = { sessionId, following: method === "PUT" };
    expect(workspaceOperation(method, path)?.scope).toBe("member");
    expect((await request(call)).status).toBe(403);
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    send.mockClear();
    for (const wrong of unavailable([
      { ...call, viewer: undefined },
      { ...call, body: {} },
      { ...call, contentType: "application/json", body: { userId: viewer.userId } },
      { ...call, headers: { cookie: "invalid" } },
      ...["GET", "POST", "PATCH"].map((method) => ({ ...call, method })),
      ...[
        `${path}?id=${sessionId}`,
        `https://other.invalid${path}`,
        path.replace(sessionId, sessionId.toUpperCase()),
        path.replace(sessionId, "not-an-id"),
        path.replace(sessionId, `${sessionId}%2f${randomUUID()}`),
        path.replace(sessionId, `${sessionId}/${randomUUID()}`),
        path.replace("follow", "%66ollow"),
      ].map((path) => ({ ...call, path })),
    ]))
      expect((await request(wrong)).status).toBe(400);
    expect((await request({ ...call, viewer: { ...viewer, organizationId: randomUUID() } })).status).toBe(
      403,
    );
    expect((await request(call, { ...event, senderFrame: frame() })).status).toBe(403);
    contents.session = ordinary;
    expect((await request(call)).status).toBe(403);
    contents.session = renderer;
    contents.getURL = () => "ocw-app://other/login";
    expect((await request(call)).status).toBe(403);
    contents.getURL = () => login;
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(Response.json(data));
    expect(await request(call)).toEqual({ status: 200, data });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      base + path,
      expect.objectContaining({ method, credentials: "include", redirect: "error" }),
    );
    expect(send.mock.calls[0]![1].body).toBeUndefined();
    for (const bad of [
      { ...data, sessionId: randomUUID() },
      { ...data, following: !data.following },
      { ...data, userId: viewer.userId },
    ]) {
      send.mockResolvedValueOnce(Response.json(bad));
      expect(await request(call)).toEqual({ status: 502, data: null });
    }
    send.mockResolvedValueOnce(Response.json(data, { status: 202 }));
    expect((await request(call)).status).toBe(502);
    const pending = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(pending.promise);
    const late = request(call);
    transport.navigate();
    pending.resolve(Response.json(data));
    expect(await late).toEqual({ status: 403, data: null });
    send.mockClear();
    expect((await request(call)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  }
});

const workViewer = {
  userId: profile.user.id,
  organizationId: profile.organization.id,
  sessionId: profile.sessionId,
};
const launches = "/api/v1/work-sessions";
function reviewedLaunch(task = "Draft release notes") {
  const operationId = randomUUID();
  const host = randomUUID();
  const request = {
    operationId,
    projectId: randomUUID(),
    deviceId: randomUUID(),
    source: { kind: "thread", conversationId: randomUUID(), threadRootId: randomUUID() },
    runtime: "codex",
    task,
    settings: { model: "gpt", permissionMode: "default" },
    readerIds: [workViewer.userId, host],
  };
  const reference = { operationId, reviewId: randomUUID(), revision: 1, fingerprint: "e".repeat(64) };
  const { readerIds, ...rest } = request;
  const preview = {
    ...rest,
    ...reference,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    settings: { ...rest.settings, effort: null, contextWindow: null, fastMode: false },
    readers: readerIds.map((userId, index) => ({
      userId,
      displayName: index ? "Owner" : "Reader",
      creator: index === 0,
      host: index === 1,
      administrator: false,
      reason: index ? "device_owner" : "owner",
      template: index ? "collaborator" : "owner",
      sourceAccess: null,
      permissions: ["work_session.read"],
    })),
    adminAccess: true,
    requiresHostConsent: true,
    summary: null,
    attribution: [],
    omitted: [],
    tainted: false,
  };
  const create = { operationId, origin: { ...reference, confirmed: true } };
  const json = { viewer: workViewer, method: "POST", contentType: "application/json" };
  const pending = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    state: "pending",
    revision: 1,
    expiresAt: preview.expiresAt,
  };
  return {
    preview,
    pending,
    review: { ...json, path: launches + "/launch-review", body: request },
    start: { ...json, path: launches, body: create },
  };
}

describe("installed prompt origin", () => {
  const route = `${base}/api/v1/work-prompt-origins`;
  const header = "x-ocw-prompt-origin";
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const sessionId = randomUUID();
  const prompt = {
    method: "POST",
    path: `/api/v1/work-sessions/${sessionId}/prompts`,
    contentType: "application/json",
    viewer,
    body: { body: "Review the example" },
  };
  const answer = {
    id: randomUUID(),
    workSessionId: sessionId,
    authorUserId: viewer.userId,
    authorName: null,
    originDeviceId: null,
    body: prompt.body.body,
    status: "queued",
    position: 1,
    createdAt: new Date().toISOString(),
    dispatchedAt: null,
    completedAt: null,
    attachments: [],
    proposedBy: null,
  };
  const receipt = ({ challengeId, operationId }: PromptOriginChallenge) => ({
    type: "prompt.origin.receipt" as const,
    challengeId,
    operationId,
    accepted: true,
  });
  async function paired() {
    const current = vi.fn(() => true);
    const confirm = vi.fn(async (challenge: PromptOriginChallenge, _signal: AbortSignal) =>
      receipt(challenge),
    );
    const deviceId = randomUUID();
    const source = vi.fn(() => ({ deviceId, generation: 3, current, confirm }));
    const peer = fixture(undefined, source);
    const activeCookie = cookie();
    peer.readCookie.mockResolvedValue([activeCookie]);
    const issued: PromptOriginChallenge[] = [];
    const submit = vi.fn(async () => Response.json(answer));
    peer.send
      .mockResolvedValueOnce(Response.json(profile))
      .mockImplementation(async (url: string, init: RequestInit) => {
        if (url !== route) return submit();
        const challenge = {
          challengeId: randomUUID(),
          operationId: JSON.parse(String(init.body)).operationId,
          expiresAt: Date.now() + 55_000,
        };
        issued.push(challenge);
        return Response.json(challenge);
      });
    expect((await peer.request(me)).status).toBe(200);
    return { ...peer, deviceId, current, confirm, source, submit, issued, activeCookie };
  }

  it("proves review and exact confirmation independently, including a bounded multi-byte task and retry", async () => {
    const peer = await paired();
    const { preview, review, start, pending } = reviewedLaunch("界".repeat(48_000));
    peer.submit.mockResolvedValueOnce(Response.json(preview));
    expect((await peer.request(review)).status).toBe(200);
    peer.submit.mockRejectedValueOnce(new Error("Reply lost"));
    expect((await peer.request(start)).status).toBe(502);
    peer.submit.mockResolvedValueOnce(Response.json(pending, { status: 202 }));
    expect(await peer.request(start)).toEqual({ status: 200, data: pending });
    expect(peer.issued.map((c) => c.operationId)).toEqual(Array(3).fill(preview.operationId));
    expect(new Set(peer.issued.map((c) => c.challengeId)).size).toBe(3);
    for (const [index, input] of [review, start, start].entries()) {
      const calls = peer.send.mock.calls;
      const check = JSON.parse(calls[1 + index * 2]![1].body);
      const [url, outgoing] = calls[2 + index * 2]!;
      expect(check.target).toBe(input.path);
      expect(check.digest).toBe(createHash("sha256").update(canonicalPromptBody(input.body)).digest("hex"));
      expect(url).toBe(base + input.path);
      expect(new Headers(outgoing.headers).get(header)).toBe(peer.issued[index]?.challengeId);
      expect(new Headers(outgoing.headers).get("x-ocw-viewer")).toBe(workspaceViewerKey(viewer));
      expect(JSON.parse(outgoing.body)).toEqual(input.body);
    }
    const huge = reviewedLaunch("\u0001".repeat(50_000));
    expect((await peer.request(huge.review)).status).toBe(400);
    expect(peer.issued).toHaveLength(3);
  });

  it("does not reuse a review across device generations or after a rejected proof", async () => {
    const peer = await paired();
    const { review, preview, start } = reviewedLaunch();
    peer.submit.mockResolvedValueOnce(Response.json(preview));
    expect((await peer.request(review)).status).toBe(200);
    peer.confirm.mockRejectedValueOnce(new Error("Unavailable"));
    expect((await peer.request(start)).status).toBe(502);
    peer.source.mockReturnValue({
      deviceId: peer.deviceId,
      generation: 4,
      current: peer.current,
      confirm: peer.confirm,
    });
    expect((await peer.request(start)).status).toBe(403);
    expect(peer.submit).toHaveBeenCalledOnce();
  });

  it("sends only the versioned queue actions and checks the exact returned row", async () => {
    const peer = await paired();
    const path = `${prompt.path}/${answer.id}`;
    const steerPath = `${path}/steer`;
    const key = { operationId: randomUUID(), expectedVersion: 2, expectedQueueRevision: 6 };
    for (const [method, url, body, result] of [
      ["PATCH", path, { ...key, body: "Edit" }, { ok: true }],
      ["PATCH", path, { ...key, index: 0 }, { ok: true }],
      ["PATCH", path, { ...key, status: "cancelled" }, { ok: true }],
      ["DELETE", path, key, { ok: true }],
      ["POST", steerPath, key, answer],
      [
        "POST",
        `/api/v1/work-sessions/${sessionId}/interrupt`,
        { expectedActivePromptId: randomUUID(), expectedAttemptId: randomUUID() },
        { ok: true },
      ],
    ] as const) {
      peer.submit.mockResolvedValueOnce(Response.json(result));
      expect(await peer.request({ ...prompt, method, path: url, body })).toEqual({
        status: 200,
        data: result,
      });
      const [endpoint, init] = peer.send.mock.calls.at(-1)!;
      expect(endpoint).toBe(base + url);
      expect(JSON.parse(String(init.body))).toEqual(body);
      expect(new Headers(init.headers).has(header)).toBe(false);
    }
    for (const wrong of [
      { ...answer, id: randomUUID() },
      { ...answer, workSessionId: randomUUID() },
    ]) {
      peer.submit.mockResolvedValueOnce(Response.json(wrong));
      expect((await peer.request({ ...prompt, path: steerPath, body: key })).status).toBe(502);
    }
    peer.submit.mockResolvedValueOnce(
      Response.json(
        { error: { code: "steer_unsupported", message: "Private message", details: { sensitive: true } } },
        { status: 409 },
      ),
    );
    const refused = await peer.request({ ...prompt, path: steerPath, body: key });
    expect(refused).toMatchObject({ status: 409, data: { error: { code: "steer_unsupported" } } });
    expect(JSON.stringify(refused)).not.toContain("Private");
    expect(JSON.stringify(refused)).not.toContain("sensitive");
    const before = peer.send.mock.calls.length;
    for (const change of [
      { method: "PATCH", path, body: { body: "No version" } },
      { method: "PATCH", path, body: { ...key, index: 1, status: "cancelled" } },
      { method: "DELETE", path, body: { operationId: key.operationId } },
      { path: steerPath, body: {} },
      { path: steerPath, body: { ...key, originDeviceId: peer.deviceId } },
      { path: steerPath, body: { ...key, expectedVersion: 0 } },
      { path: `${path}/steer?access=all`, body: key },
      { path: steerPath, body: key, viewer: { ...viewer, userId: randomUUID() } },
    ])
      expect((await peer.request({ ...prompt, ...change })).status).toBeGreaterThanOrEqual(400);
    expect(peer.send).toHaveBeenCalledTimes(before);
    expect(peer.confirm).not.toHaveBeenCalled();
  });
  it("keeps the explicit prompt operation and target across a lost response", async () => {
    const peer = await paired();
    const body = {
      ...prompt.body,
      operationId: randomUUID(),
      requestedMode: "steer",
      expectedActivePromptId: randomUUID(),
      expectedAttemptId: randomUUID(),
      expectedQueueRevision: 4,
    };
    peer.submit
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce(Response.json({ ...answer, operationId: body.operationId }));
    expect((await peer.request({ ...prompt, body })).status).toBe(502);
    expect((await peer.request({ ...prompt, body })).status).toBe(200);
    expect(peer.issued.map((c) => c.operationId)).toEqual([body.operationId, body.operationId]);
    expect(new Set(peer.issued.map((c) => c.challengeId)).size).toBe(2);
    const writes = peer.send.mock.calls.filter(([url]) => url === base + prompt.path);
    expect(writes.map(([, init]) => JSON.parse(String(init.body)))).toEqual([body, body]);
    peer.submit.mockResolvedValueOnce(Response.json({ ...answer, operationId: randomUUID() }));
    expect((await peer.request({ ...prompt, body })).status).toBe(502);
  });
  it("a renderer cannot select its origin or reuse another window’s challenge", async () => {
    const peer = await paired();
    expect(await peer.request(prompt)).toEqual({ status: 200, data: answer });
    expect(peer.send.mock.calls.map(([url]) => url)).toEqual([base + me.path, route, base + prompt.path]);
    expect(peer.source).toHaveBeenCalledWith(base, viewer);
    expect(peer.confirm).toHaveBeenCalledWith(peer.issued[0], expect.any(AbortSignal));
    const begin = peer.send.mock.calls[1]![1] as RequestInit;
    const sent = peer.send.mock.calls[2]![1] as RequestInit;
    for (const init of [begin, sent]) {
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        credentials: "include",
        cache: "no-store",
      });
      const headers = new Headers(init.headers);
      expect(headers.get("x-ocw-viewer")).toBe(
        [viewer.sessionId, viewer.userId, viewer.organizationId].join("."),
      );
      expect(headers.has("authorization")).toBe(false);
    }
    const challenge = peer.issued[0]!;
    expect(JSON.parse(String(sent.body))).toEqual({ ...prompt.body, operationId: challenge.operationId });
    expect(JSON.parse(String(begin.body))).toEqual({
      deviceId: peer.deviceId,
      generation: 3,
      method: "POST",
      target: prompt.path,
      operationId: challenge.operationId,
      digest: createHash("sha256").update(String(sent.body)).digest("hex"),
    });
    expect(new Headers(begin.headers).has(header)).toBe(false);
    expect(new Headers(sent.headers).get(header)).toBe(challenge.challengeId);
    const second = await paired();
    for (const changed of [
      { path: "/api/v1/work-prompt-origins" },
      { headers: { [header]: challenge.challengeId } },
      { body: { ...prompt.body, originDeviceId: peer.deviceId } },
      { body: { ...prompt.body, challengeId: challenge.challengeId } },
    ])
      expect((await second.request({ ...prompt, ...changed })).status).toBe(400);
    expect((await second.request(prompt, peer.event)).status).toBe(403);
    expect(second.source).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(second.confirm).not.toHaveBeenCalled();
    second.send.mockResolvedValueOnce(Response.json({ ok: true }));
    await second.request({ ...prompt, path: `/api/v1/work-sessions/${sessionId}/interrupt`, body: {} });
    expect(second.confirm).not.toHaveBeenCalled();
    expect(new Headers(second.send.mock.calls.at(-1)![1].headers).has(header)).toBe(false);
  });

  it("pins a registered-project start, and a retry gets a new nonce for the same operation", async () => {
    const peer = await paired();
    const start = {
      ...prompt,
      path: "/api/v1/work-sessions",
      body: { projectId: randomUUID(), operationId: randomUUID(), prompt: "Start here" },
    };
    const draft = {
      requestId: randomUUID(),
      sessionId,
      state: "pending",
      revision: 1,
      expiresAt: new Date().toISOString(),
    };
    peer.submit.mockResolvedValueOnce(Response.json(draft, { status: 202 }));
    expect(await peer.request(start)).toEqual({ status: 200, data: draft });
    expect(peer.issued[0]?.operationId).toBe(start.body.operationId);
    peer.confirm.mockRejectedValueOnce(new Error("Disconnected"));
    expect((await peer.request(prompt)).status).toBe(502);
    expect(peer.submit).toHaveBeenCalledTimes(1);
    peer.submit.mockRejectedValueOnce(new Error("Lost response"));
    expect((await peer.request(prompt)).status).toBe(502);
    expect((await peer.request(prompt)).status).toBe(200);
    const retried = peer.issued.slice(1);
    expect(new Set(retried.map((c) => c.challengeId)).size).toBe(3);
    expect(new Set(retried.map((c) => c.operationId)).size).toBe(1);
    expect((await peer.request(prompt)).status).toBe(200);
    expect(peer.issued.at(-1)?.operationId).not.toBe(retried[0]?.operationId);
  });

  it("retires pending work if the account, partition, cookie, device, or frame changes", async () => {
    for (const change of ["account", "partition", "cookie", "device", "frame"] as const) {
      const peer = await paired();
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      peer.confirm.mockImplementationOnce(async (challenge) => {
        paused.resolve();
        await resume.promise;
        return receipt(challenge);
      });
      const pending = peer.request(prompt);
      await paused.promise;
      if (change === "account") {
        peer.send.mockResolvedValueOnce(Response.json({ ...profile, sessionId: randomUUID() }));
        await peer.request(me);
      } else if (change === "partition") peer.transport.navigate();
      else if (change === "cookie") peer.readCookie.mockResolvedValue([cookie()]);
      else if (change === "device") peer.current.mockReturnValue(false);
      else peer.contents.mainFrame = frame();
      resume.resolve();
      expect((await pending).status).toBe(403);
      expect(peer.submit).not.toHaveBeenCalled();
    }
  });

  it("refuses unexpected challenge replies, unusable receipts and protected storage failure", async () => {
    for (const reply of [
      Response.redirect("https://example.invalid"),
      Response.json({}),
      Response.json({
        challengeId: randomUUID(),
        operationId: randomUUID(),
        expiresAt: Date.now() + 50_000,
      }),
    ]) {
      const peer = await paired();
      peer.send.mockResolvedValueOnce(reply);
      expect((await peer.request(prompt)).status).toBe(502);
      expect(peer.confirm).not.toHaveBeenCalled();
      expect(peer.submit).not.toHaveBeenCalled();
    }
    for (const change of [
      { accepted: false },
      { operationId: randomUUID() },
      { challengeId: randomUUID() },
    ]) {
      const peer = await paired();
      peer.confirm.mockImplementationOnce(async (c) => ({ ...receipt(c), ...change }));
      expect((await peer.request(prompt)).status).toBe(502);
      expect(peer.submit).not.toHaveBeenCalled();
    }
    const peer = await paired();
    peer.source.mockImplementationOnce(() => {
      throw new Error("Locked");
    });
    expect((await peer.request(prompt)).status).toBe(403);
    expect(peer.submit).not.toHaveBeenCalled();
    expect(peer.confirm).not.toHaveBeenCalled();
  });

  it("says why when this computer's runtime cannot give the local proof, in a fixed sentence", async () => {
    for (const reason of ["restarting", "stopped", "unavailable"] as const) {
      const peer = await paired();
      peer.source.mockImplementationOnce(() => {
        throw new LocalRuntimeUnavailable(reason);
      });
      expect(await peer.request(prompt)).toEqual({
        status: 503,
        data: { error: { code: "local_runtime_unavailable", message: LOCAL_RUNTIME_SENTENCES[reason] } },
      });
      expect(peer.submit).not.toHaveBeenCalled();
      expect(peer.confirm).not.toHaveBeenCalled();
    }
    expect(LOCAL_RUNTIME_SENTENCES.restarting).toBe(
      "This computer's runtime is restarting. Try again in a moment.",
    );
  });

  it("an unpaired desktop can submit as an ordinary unverified member", async () => {
    const peer = fixture(undefined, () => null);
    peer.send.mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(Response.json(answer));
    await peer.request(me);
    expect((await peer.request(prompt)).status).toBe(200);
    expect(peer.send).toHaveBeenCalledTimes(2);
    expect(new Headers(peer.send.mock.calls[1]![1].headers).has(header)).toBe(false);
    expect(JSON.parse(String(peer.send.mock.calls[1]![1].body)).operationId).toEqual(expect.any(String));
  });
});

describe("installed workspace operations", () => {
  it("uses the configured API and strips cookies, tokens and unknown fields from sign-in and /me", async () => {
    const { send, request, renderer, ordinary } = fixture();
    send
      .mockResolvedValueOnce(
        Response.json({ token: randomUUID() }, { headers: { "Set-Cookie": "private=hidden; HttpOnly" } }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...profile, token: randomUUID(), user: { ...profile.user, cookie: randomUUID() } }),
      );
    expect(await request(signIn)).toEqual({ status: 200, data: { ok: true } });
    expect(await request(me)).toEqual({ status: 200, data: profile });
    expect(send.mock.calls.map(([url]) => url)).toEqual([base + signIn.path, base + me.path]);
    const init: RequestInit = send.mock.calls[0]?.[1];
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      credentials: "include",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    expect(new Headers(init.headers).get("x-ocw-workspace")).toBe("installed");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual(signIn.body);
    expect(renderer.fetch).not.toHaveBeenCalled();
    expect(ordinary.fetch).not.toHaveBeenCalled();
  });
  it("pins the wire origin without registering a foreign fetch initiator or authorizing preflight", async () => {
    const { jars, send, request } = fixture();
    send.mockImplementation(async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      const hooks = jars.at(-1)!.webRequest;
      const before = hooks.onBeforeRequest.mock.calls[0]?.[0];
      const headers = hooks.onBeforeSendHeaders.mock.calls[0]?.[0];
      const done = vi.fn();
      before({ method: "OPTIONS", url }, done);
      expect(done).toHaveBeenLastCalledWith({ cancel: true });
      // Electron 44 derives its network initiator from Request.headers. A custom
      // initiator and non-simple headers trigger a different, unauthorized request.
      if (req.mode === "cors" && req.headers.has("origin")) throw new Error("Unexpected preflight");
      headers({ method: req.method, url, requestHeaders: Object.fromEntries(req.headers) }, done);
      expect(done).toHaveBeenLastCalledWith({
        requestHeaders: expect.objectContaining({ Origin: origin, "x-ocw-workspace": "installed" }),
      });
      return Response.json({ setupComplete: true });
    });
    expect((await request({ ...me, path: "/api/v1/setup/status" })).status).toBe(200);
    expect((await request(signIn)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("accepts only the typed setup and capability replies", async () => {
    const { send, request } = fixture();
    send
      .mockResolvedValueOnce(Response.json({ setupComplete: true, token: randomUUID() }))
      .mockResolvedValueOnce(Response.json({ passwordResetEmail: false }))
      .mockResolvedValueOnce(Response.json({}));
    expect(await request({ ...me, path: "/api/v1/setup/status" })).toEqual({
      status: 200,
      data: { setupComplete: true },
    });
    expect(await request({ ...me, path: "/api/v1/auth/capabilities" })).toEqual({
      status: 200,
      data: { passwordResetEmail: false },
    });
    expect((await request(me)).status).toBe(502);
  });
  it("blocks foreign, detached, nested and replaced frames even at the same URL", async () => {
    const { request, event, contents, send, renderer, ordinary } = fixture();
    for (const source of [
      null,
      { ...event, senderFrame: null },
      { ...event, senderFrame: frame() },
      { ...event, sender: { ...contents } },
    ])
      expect((await request(signIn, source)).status).toBe(403);
    for (const patch of [
      { origin: "null" },
      { origin: `${origin}.invalid` },
      { parent: frame() },
      { url: `${login}#late` },
      { detached: true },
    ]) {
      Object.assign(contents.mainFrame, frame(), patch);
      expect((await request(signIn)).status).toBe(403);
    }
    Object.assign(contents.mainFrame, frame());
    contents.getURL = () => `${login}?redirect`;
    expect((await request(signIn)).status).toBe(403);
    contents.getURL = () => login;
    contents.session = ordinary;
    expect((await request(signIn)).status).toBe(403);
    contents.session = renderer;
    contents.isDestroyed = () => true;
    expect((await request(signIn)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects alternate methods, destinations, headers, query strings, encodings, callbacks and excess fields before sending", async () => {
    const { send, request } = fixture();
    for (const input of [
      null,
      {},
      { ...signIn, method: "PUT" },
      { ...signIn, headers: { Authorization: "other" } },
      { ...signIn, contentType: "text/plain" },
      { ...signIn, body: { ...signIn.body, callbackURL: "https://other.invalid" } },
      { ...signIn, body: { ...signIn.body, password: "x".repeat(257) } },
      { ...me, body: {} },
      { ...signOut, body: { unknown: true } },
      ...[
        "https://other.invalid",
        "//other.invalid",
        "/api/v1/../me",
        "/api/v1/%6de",
        "/api/v1/me?x",
        "/api/v1/me#x",
        "/api/auth/token",
        "/api/auth/get-session",
      ].map((path) => ({ ...me, path })),
    ])
      expect((await request(input)).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
  it("refuses noncanonical servers, persistent sessions and the default session", () => {
    const { setup } = fixture();
    for (const server of [
      "http://public.example",
      "https://user@example.test",
      "https://example.test/path",
      "file:///tmp",
    ])
      expect(() => createWorkspaceTransport({ ...setup, server })).toThrow();
    expect(() => createWorkspaceTransport({ ...setup, defaultSession: setup.renderer })).toThrow();
    setup.renderer.isPersistent = () => true;
    expect(() => createWorkspaceTransport(setup)).toThrow();
  });
  it("filters scoped project replies and rejects unbound, cross-account and stale reads", async () => {
    const { request, send, transport, jars } = fixture();
    const viewer = {
      sessionId: profile.sessionId,
      userId: profile.user.id,
      organizationId: profile.organization.id,
    };
    const call = { method: "GET", path: "/api/v1/work-sessions", viewer };
    expect((await request(call)).status).toBe(403);
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    for (const patch of [
      { userId: randomUUID() },
      { organizationId: randomUUID() },
      { sessionId: randomUUID() },
    ])
      expect((await request({ ...call, viewer: { ...viewer, ...patch } })).status).toBe(403);
    for (const input of unavailable([
      { ...call, viewer: undefined },
      { ...call, method: "DELETE" },
      { ...call, path: `${call.path}?redirect=x` },
      { ...call, path: "/api/v1/work-sessions/:id" },
      { ...call, path: `${call.path}//controls` },
      { ...call, path: "/api/v1/devices/pairings/lookup" },
      { ...call, path: `${call.path}/%2e%2e` },
      { ...call, path: `/api/v1/work-projects/${randomUUID()}/other` },
      { ...call, headers: { cookie: "x" } },
      { ...call, path: "/api/v1/setup/status" },
    ]))
      expect((await request(input)).status).toBe(400);
    expect(send).toHaveBeenCalledOnce();
    send.mockResolvedValueOnce(Response.json({ sessions: [], token: randomUUID() }));
    expect(await request(call)).toEqual({ status: 200, data: { sessions: [] } });
    expect(new Headers(send.mock.calls[1]![1].headers).get("x-ocw-viewer")).toBe(
      [viewer.sessionId, viewer.userId, viewer.organizationId].join("."),
    );
    const pending = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(pending.promise);
    const read = request(call);
    transport.navigate();
    pending.resolve(Response.json({ sessions: [] }));
    expect((await read).status).toBe(403);
    // A reload aborts stale reads but keeps a previously established jar.
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    expect((await request({ ...call, path: "/api/v1/work-projects?url=x" })).status).toBe(400);
    expect(jars).toHaveLength(1);
  });
  it("isolates public invitations and registration from authenticated operations", async () => {
    const { request, send, jars } = fixture();
    const id = randomUUID();
    const invite = { method: "GET", path: `/api/v1/invitations/${id}` };
    send.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await request(invite)).status).toBe(404);
    const join = {
      method: "POST",
      path: `${invite.path}/accept`,
      contentType: "application/json",
      body: { name: "Workspace member", password: randomUUID() },
    };
    send.mockResolvedValueOnce(Response.json({ ...profile, token: randomUUID() }));
    expect(await request(join)).toEqual({ status: 200, data: profile });
    expect(jars).toHaveLength(2);
    expect((await request(invite)).status).toBe(403);
    expect((await request(join)).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("drops errors, credentials and cross-host redirects without following them", async () => {
    const { send, request } = fixture();
    send
      .mockResolvedValueOnce(Response.redirect("https://other.invalid/retry", 307))
      .mockResolvedValueOnce(Response.json({ token: randomUUID() }, { status: 401 }))
      .mockRejectedValueOnce(new Error(randomUUID()));
    expect((await request(signIn)).status).toBe(502);
    expect(await request(signIn)).toEqual({ status: 401, data: null });
    expect(await request(signIn)).toEqual({ status: 502, data: null });
    expect(send.mock.calls.map(([u, i]) => [u, i.redirect])).toEqual(
      Array.from({ length: 3 }, () => [base + signIn.path, "error"]),
    );
  });
  it("rejects HTML, redirected JSON, oversized bodies and malformed JSON", async () => {
    const { send, request } = fixture();
    const wrong = Response.json(profile);
    Object.defineProperty(wrong, "redirected", { value: true });
    for (const res of [
      new Response("<title>remote</title>"),
      wrong,
      Response.json({ ...profile, extra: "x".repeat(65536) }),
      new Response("{", { headers: { "content-type": "application/json" } }),
    ]) {
      send.mockResolvedValueOnce(res);
      expect(await request(me)).toEqual({ status: 502, data: null });
    }
  });
  it("revalidates a principal after the fetch and after each asynchronous body read", async () => {
    for (const stage of ["fetch", "body"]) {
      const { send, request, contents } = fixture();
      const replace = () => {
        contents.mainFrame = frame();
      };
      send.mockImplementationOnce(async () => {
        if (stage === "fetch") replace();
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (stage === "body") replace();
              controller.enqueue(new TextEncoder().encode(JSON.stringify(profile)));
              controller.close();
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      });
      expect(await request(me)).toEqual({ status: 403, data: null });
    }
  });
  it("aborts outstanding work on retirement and ignores late responses", async () => {
    const { send, request, transport } = fixture();
    const pending = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(pending.promise);
    const call = request(me);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    transport.close();
    expect(send.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
    pending.resolve(Response.json(profile));
    expect(await call).toEqual({ status: 403, data: null });
    expect((await request(signIn)).status).toBe(403);
    expect(send).toHaveBeenCalledOnce();
  });
  it("isolates an earlier account's late sign-in and discards its session on sign-out", async () => {
    const { request, send, jars } = fixture();
    const pending = Promise.withResolvers<Response>();
    send
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ success: true }));
    const old = request(signIn);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const oldJar = jars.at(-1);
    expect(
      (await request({ ...signIn, body: { ...signIn.body, email: "second@example.test" } })).status,
    ).toBe(200);
    const active = jars.at(-1);
    expect(active).not.toBe(oldJar);
    pending.resolve(Response.json({ token: randomUUID() }));
    expect((await old).status).toBe(403);
    expect((await request(signOut)).status).toBe(200);
    expect(oldJar?.clearStorageData).toHaveBeenCalled();
    expect(active?.clearStorageData).toHaveBeenCalled();
  });
  it("binds the password reset request to one email with no caller-supplied destination", async () => {
    const { request, send } = fixture();
    const input = {
      method: "POST",
      path: "/api/v1/password-reset/request",
      contentType: "application/json",
      body: { email: signIn.body.email },
    };
    send.mockResolvedValueOnce(Response.json({ ok: true, token: randomUUID() }));
    expect(
      (await request({ ...input, body: { ...input.body, redirectTo: "https://other.invalid" } })).status,
    ).toBe(400);
    expect(await request(input)).toEqual({ status: 200, data: { ok: true } });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toBe(base + input.path);
  });
  it("blocks ordinary, renderer and persistent network sessions and never reuses a retired jar", async () => {
    for (const kind of ["ordinary", "renderer", "persistent", "reused"]) {
      const { setup, ordinary, renderer, event } = fixture();
      const jar = kind === "ordinary" ? ordinary : kind === "renderer" ? renderer : session();
      jar.isPersistent = () => kind === "persistent";
      const transport = createWorkspaceTransport({ ...setup, network: () => jar as unknown as Session });
      if (kind === "reused") {
        expect((await transport.request(event as unknown as IpcMainInvokeEvent, signIn)).status).toBe(200);
        jar.fetch.mockClear();
      }
      expect((await transport.request(event as unknown as IpcMainInvokeEvent, signIn)).status).toBe(403);
      expect(jar.fetch).not.toHaveBeenCalled();
    }
  });
  it("cancels redirects before the cookie jar sees them and pins the origin on each live send", async () => {
    const { request, jars, send, transport } = fixture();
    const pending = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(pending.promise);
    const active = request(me);
    const hooks = jars[0]!.webRequest;
    const permit = hooks.onBeforeRequest.mock.calls[0]?.[0];
    const headers = hooks.onBeforeSendHeaders.mock.calls[0]?.[0];
    const response = hooks.onHeadersReceived.mock.calls[0]?.[0];
    const req = { method: "GET", url: base + me.path };
    const done = vi.fn();
    permit(req, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: false });
    for (const url of [`${base + me.path}?other`, `${base}/api/auth/token`, "https://foreign.invalid"]) {
      permit({ ...req, url }, done);
      expect(done).toHaveBeenLastCalledWith({ cancel: true });
    }
    headers({ ...req, requestHeaders: { origin: "other", Referer: "other", authorization: "other" } }, done);
    expect(done).toHaveBeenLastCalledWith({ requestHeaders: { Origin: origin } });
    response({ ...req, statusCode: 307 }, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: true });
    transport.navigate();
    permit(req, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: true });
    pending.resolve(Response.json(profile));
    expect((await active).status).toBe(403);
  });
});

describe("installed realtime transport", () => {
  const viewer = {
    sessionId: profile.sessionId,
    userId: profile.user.id,
    organizationId: profile.organization.id,
  };
  const op = () => ({ op: "open", id: randomUUID(), viewer });
  function ticket(patch: Record<string, unknown> = {}) {
    const claims = {
      iss: base,
      aud: base,
      ck: "desktop",
      iat: Math.floor(Date.now() / 1000),
      sub: viewer.userId,
      sid: viewer.sessionId,
      org: viewer.organizationId,
      exp: Math.floor(Date.now() / 1000) + 600,
      ...patch,
    };
    return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
  }
  function peer() {
    const f = fixture();
    const native = {
      protocol: "ocw.v1",
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      onopen: vi.fn(),
      onmessage: vi.fn(),
      onclose: vi.fn(),
      onerror: vi.fn(),
    };
    f.connect.mockReturnValue(native);
    const socket = (command: unknown, event: unknown = f.event) =>
      f.transport.socket(event as IpcMainInvokeEvent, command);
    return { ...f, native, socket };
  }
  it.each([8, 30])(
    "opens one revalidated connection when a second viewer starts %i shell reads",
    async (count) => {
      const { socket, request, send, native, connect, transport } = peer();
      const previous = { ...profile, sessionId: randomUUID(), user: { ...profile.user, id: randomUUID() } };
      send
        .mockResolvedValueOnce(Response.json(previous))
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json(profile));
      expect((await request(me)).status).toBe(200);
      expect((await request(me)).status).toBe(401);
      expect((await request(signIn)).status).toBe(200);
      expect((await request(me)).status).toBe(200);
      const pending = Promise.withResolvers<void>();
      const read = { method: "GET", path: "/api/v1/work-sessions", viewer };
      send.mockImplementation(async (url: string) => {
        if (url === base + read.path) {
          await pending.promise;
          return Response.json({ sessions: [] });
        }
        if (url === base + me.path) return Response.json(profile);
        if (url === `${base}/api/auth/token`) return Response.json({ token: ticket() });
        throw new Error("Unexpected request");
      });
      const requests = Array.from({ length: count }, () => request(read));
      try {
        expect(send).toHaveBeenCalledTimes(4 + count);
        const oldViewer = {
          sessionId: previous.sessionId,
          userId: previous.user.id,
          organizationId: viewer.organizationId,
        };
        expect(await socket({ ...op(), viewer: oldViewer })).toBe(false);
        expect(await socket(op())).toBe(true);
        expect(send.mock.calls.slice(-2).map(([url]) => url)).toEqual([
          base + me.path,
          `${base}/api/auth/token`,
        ]);
        expect(await socket(op())).toBe(false);
        native.protocol = WS_PROTOCOL;
        native.onopen();
        expect(connect).toHaveBeenCalledOnce();
        // Revocation still reaches the live identity check with shell reads in flight.
        send.mockResolvedValueOnce(new Response(null, { status: 401 }));
        expect((await request(me)).status).toBe(401);
        expect(native.close).toHaveBeenCalledOnce();
        expect((await request(read)).status).toBe(403);
      } finally {
        pending.resolve();
        await Promise.all(requests);
        transport.close();
      }
    },
  );
  it("keeps guest admission bounded and reserves the last two member slots for auth and realtime", async () => {
    const { socket, request, send, transport } = peer();
    const pending = Promise.withResolvers<void>();
    send.mockImplementation(async () => {
      await pending.promise;
      return Response.json(profile);
    });
    const guest = Array.from({ length: 8 }, () => request(me));
    try {
      expect((await request(me)).status).toBe(429);
      expect(await socket(op())).toBe(false);
      expect(send).toHaveBeenCalledTimes(8);
    } finally {
      pending.resolve();
      await Promise.all(guest);
    }
    const busy = Promise.withResolvers<void>();
    const read = { method: "GET", path: "/api/v1/work-sessions", viewer };
    send.mockImplementation(async (url: string) => {
      await busy.promise;
      return Response.json(url === base + me.path ? profile : { sessions: [] });
    });
    const requests = Array.from({ length: 30 }, () => request(read));
    const refresh = request(me);
    try {
      expect(send).toHaveBeenCalledTimes(8 + 31);
      expect((await request(read)).status).toBe(429);
      expect((await request(me)).status).toBe(429);
      send
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({ token: ticket() }));
      expect(await socket(op())).toBe(true);
      expect((await request(read)).status).toBe(429);
    } finally {
      transport.close();
      busy.resolve();
      await Promise.all([...requests, refresh]);
    }
  });
  it("opens through the Electron net module with the installed origin even without a webRequest event", async () => {
    const { setup, send, event, jars } = peer();
    const { connect: _unused, ...main } = setup;
    const transport = createWorkspaceTransport(main);
    send
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.json({ token: ticket() }));
    try {
      expect(await transport.socket(event as unknown as IpcMainInvokeEvent, op())).toBe(true);
      expect(recordSocket).toHaveBeenCalledOnce();
      const [url, options] = recordSocket.mock.calls[0]!;
      expect(url).toBe("ws://127.0.0.1:4000/ws");
      expect(options.origin).toBe(origin);
      expect(options.session === jars[0]).toBe(true);
      expect(options.useSessionCookies).toBe(false);
    } finally {
      transport.close();
    }
  });
  it("limits map subscriptions and calls to the current owner's live mount and version", async () => {
    const { request, send, socket, native, transport } = peer();
    const open = op();
    send
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.json({ token: ticket() }));
    expect((await request(me)).status).toBe(200);
    expect(await socket(open)).toBe(true);
    native.onopen();
    const snapshot = miniAppSample(0);
    const { scope } = snapshot;
    const mountId = randomUUID();
    const handle = "M".repeat(43);
    const expiresAt = new Date(Date.now() + 60000).toISOString();
    const route = (verb: string, body: unknown, who = viewer) =>
      request({
        method: "POST",
        path: `/api/v1/mini-apps/${scope.appId}/${verb}`,
        body,
        contentType: "application/json",
        viewer: who,
      });
    const sub = (id: string) =>
      socket({ op: "send", id: open.id, data: JSON.stringify({ op: "sub", topic: `map:${id}` }) });
    expect(await sub(mountId)).toBe(false);
    send.mockResolvedValueOnce(Response.json({ mountId, scope, handle, expiresAt, lastSeq: 0, snapshot }));
    const started = await route("mounts", { scope });
    expect(started.status).toBe(200);
    const mount = MiniAppMount.parse(started.data);
    expect(mount.handle).not.toBe(handle);
    const ref = { mountId, scope, handle: mount.handle };
    expect(await sub(mountId)).toBe(true);
    expect(await sub(randomUUID())).toBe(false);
    const seen = send.mock.calls.length;
    expect(
      (await route("renew", { ...ref, scope: { ...scope, generation: scope.generation + 1 } })).status,
    ).toBe(403);
    expect((await route("close", ref, { ...viewer, userId: randomUUID() })).status).toBe(403);
    expect((await route("renew", { ...ref, handle })).status).toBe(403);
    expect(
      (
        await route("rpc", {
          ...ref,
          seq: 1,
          call: { op: "ocw.db.create", alias: "visits", values: { site: "North" } },
        })
      ).status,
    ).toBe(400);
    expect(send).toHaveBeenCalledTimes(seen);
    send.mockResolvedValueOnce(Response.json({ expiresAt, lastSeq: 0, lastCall: 0 }));
    expect((await route("renew", ref)).status).toBe(200);
    expect(JSON.parse(send.mock.lastCall?.[1].body).handle === handle).toBe(true);
    send.mockResolvedValueOnce(
      Response.json({
        scope,
        mountId,
        seq: 1,
        alias: "visits",
        op: "ocw.db.query",
        result: { kind: "page", rows: [] },
      }),
    );
    expect(
      (await route("rpc", { ...ref, seq: 1, call: { op: "ocw.db.query", alias: "visits", query: {} } }))
        .status,
    ).toBe(200);
    send.mockResolvedValueOnce(Response.json({ ok: true }));
    expect((await route("close", ref)).status).toBe(200);
    expect(await sub(mountId)).toBe(false);
    expect((await route("renew", ref)).status).toBe(403);
    transport.close();
  });

  it("checks fresh /me and token claims before opening only the configured socket, never sending a proof to the document", async () => {
    const { socket, native, connect, send, jars, contents, transport, readCookie } = peer();
    const current = cookie();
    readCookie.mockResolvedValueOnce([current]);
    const open = op();
    const token = ticket();
    send.mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(Response.json({ token }));
    expect(await socket(open)).toBe(true);
    expect(send.mock.calls.map(([url]) => url)).toEqual([base + me.path, `${base}/api/auth/token`]);
    expect(connect).toHaveBeenCalledOnce();
    const [url, options] = connect.mock.calls[0]!;
    expect(url).toBe("ws://127.0.0.1:4000/ws");
    expect(options.session === jars[0]).toBe(true);
    expect(options.useSessionCookies).toBe(false);
    expect(options.origin).toBe(origin);
    expect(options.headers.Cookie === `${current.name}=${current.value}`).toBe(true);
    expect(readCookie).toHaveBeenCalledExactlyOnceWith({
      url: `${base}/ws`,
      name: current.name,
      httpOnly: true,
    });
    expect(options.protocols[0]).toBe(WS_PROTOCOL);
    expect(options.protocols[1] === WS_AUTH_PROTOCOL_PREFIX + token).toBe(true);
    native.protocol = WS_PROTOCOL;
    native.onopen();
    const wire = (data: string) => socket({ op: "send", id: open.id, data });
    expect(await wire(JSON.stringify({ op: "sub", topic: `user:${viewer.userId}` }))).toBe(true);
    expect(await wire(JSON.stringify({ op: "sub", topic: `user:${randomUUID()}` }))).toBe(false);
    expect(
      await wire(JSON.stringify({ op: "eph", topic: `user:${viewer.userId}`, type: "hidden", data: {} })),
    ).toBe(false);
    expect(await wire("!")).toBe(false);
    expect(native.send).toHaveBeenCalledOnce();
    expect(await wire(JSON.stringify({ op: "sub", topic: `org:${viewer.organizationId}` }))).toBe(true);
    expect(await wire(JSON.stringify({ op: "sub", topic: `org:${randomUUID()}` }))).toBe(false);
    expect(await wire(JSON.stringify({ op: "sub", topic: `cell:${randomUUID()}` }))).toBe(false);
    const conv = `conv:${randomUUID()}`;
    const typing = (data: unknown) =>
      wire(JSON.stringify({ op: "eph", topic: conv, type: "user.typing", data }));
    expect(await typing({ threadRootId: null })).toBe(false);
    expect(await wire(JSON.stringify({ op: "sub", topic: conv, afterSeq: 1 }))).toBe(true);
    expect(await typing({ threadRootId: null, viewer: randomUUID() })).toBe(false);
    expect(await typing({ threadRootId: null })).toBe(true);
    expect(await wire(JSON.stringify({ op: "unsub", topic: conv }))).toBe(true);
    expect(await typing({ threadRootId: null })).toBe(false);
    native.onmessage({ data: JSON.stringify({ op: "ev", topic: conv, seq: 2, type: "event", data: {} }) });
    const room = `ws:${randomUUID()}`;
    expect(await wire(JSON.stringify({ op: "sub", topic: room, afterSeq: 1 }))).toBe(true);
    expect(await wire(JSON.stringify({ op: "unsub", topic: room }))).toBe(true);
    native.onmessage({ data: JSON.stringify({ op: "ev", topic: room, seq: 2, type: "event", data: {} }) });
    native.onmessage({ data: '{"op":"pong"}' });
    expect(contents.send.mock.calls.map(([, event]) => event)).toEqual([
      { id: open.id, op: "open" },
      { id: open.id, op: "message", data: '{"op":"pong"}' },
    ]);
    expect(JSON.stringify(contents.send.mock.calls).includes(token)).toBe(false);
    expect(JSON.stringify(contents.send.mock.calls).includes(current.value)).toBe(false);
    transport.close();
    expect(native.close).toHaveBeenCalledOnce();
  });
  it("keeps a foreground Work Zone session connected for strictly scoped activity", async () => {
    const { socket, native, send, transport } = peer();
    const open = op();
    send
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.json({ token: ticket() }));
    expect(await socket(open)).toBe(true);
    native.onopen();
    const topic = `ws:${randomUUID()}`;
    const wire = (frame: object) => socket({ op: "send", id: open.id, data: JSON.stringify(frame) });
    const activity = { op: "eph", topic, type: "work_session.activity", data: { state: "passive" } };
    const join = { op: "sub", topic, presence: true };
    const confirm = () => native.onmessage({ data: JSON.stringify({ op: "subscribed", topic, lastSeq: 0 }) });
    try {
      expect(await wire(activity)).toBe(false);
      expect(await wire(join)).toBe(true);
      expect(await wire(activity)).toBe(false);
      confirm();
      // The foreground view reports its state on focus. Refusing a valid send
      // closes the installed socket and withdraws the live Files panel.
      for (const state of ["passive", "viewing_diff", "typing", "away"]) {
        const frame = { ...activity, data: { state } };
        expect(await wire(frame)).toBe(true);
        expect(native.send).toHaveBeenLastCalledWith(JSON.stringify(frame));
      }
      native.send.mockClear();
      for (const frame of [
        { ...activity, topic: `ws:${randomUUID()}` },
        { ...activity, userId: viewer.userId },
        { ...activity, data: { state: "typing", text: "unexpected" } },
        { ...activity, data: { state: "controlling" } },
        { ...activity, type: "work_session.terminal" },
        { ...activity, type: "user.typing", data: { threadRootId: null } },
      ])
        expect(await wire(frame)).toBe(false);
      expect(native.send).not.toHaveBeenCalled();
      expect(await wire({ ...join, presence: false })).toBe(true);
      confirm();
      expect(await wire(activity)).toBe(false);
      expect(await wire(join)).toBe(true);
      confirm();
      native.onmessage({ data: JSON.stringify({ op: "revoked", topic, reason: "forbidden" }) });
      expect(await wire(activity)).toBe(false);
      expect(await wire(join)).toBe(true);
      confirm();
      expect(await wire({ op: "unsub", topic })).toBe(true);
      expect(await wire(activity)).toBe(false);
      expect(await wire({ op: "ping" })).toBe(true);
    } finally {
      transport.close();
    }
  });
  it("rejects forged viewers, unrecognized destinations, expired credentials and a stale session before upgrade", async () => {
    const { socket, connect, send, event, transport, readCookie } = peer();
    const open = op();
    expect(await socket({ ...open, url: "wss://other.invalid" })).toBe(false);
    expect(await socket(open, { ...event, senderFrame: frame() })).toBe(false);
    expect(send).not.toHaveBeenCalled();
    for (const patch of [
      { sessionId: randomUUID() },
      { organizationId: randomUUID() },
      { userId: randomUUID() },
    ]) {
      send.mockResolvedValueOnce(Response.json(profile));
      expect(await socket({ ...op(), viewer: { ...viewer, ...patch } })).toBe(false);
    }
    for (const patch of [{ sub: randomUUID() }, { org: randomUUID() }, { sid: randomUUID() }, { exp: 1 }]) {
      send
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({ token: ticket(patch) }));
      expect(await socket(op())).toBe(false);
    }
    expect(connect).not.toHaveBeenCalled();
    expect(readCookie).not.toHaveBeenCalled();
    transport.close();
  });
  it("says the session ended only when the API says so, never while a proxy answers for it", async () => {
    const page = (status: number) =>
      new Response("404 page not found", {
        status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    for (const [answer, code] of [
      [page(404), 1006],
      [page(502), 1006],
      [Response.json({ error: { code: "rate_limited", message: "Slow down" } }, { status: 429 }), 1006],
      [Response.json({ error: { code: "unauthorized", message: "Sign in" } }, { status: 401 }), 4401],
    ] as const) {
      for (const step of ["me", "token"]) {
        const { socket, send, contents, connect, transport } = peer();
        const open = op();
        if (step === "token") send.mockResolvedValueOnce(Response.json(profile));
        send.mockResolvedValueOnce(answer.clone());
        expect(await socket(open)).toBe(false);
        expect(contents.send.mock.calls.at(-1)?.[1]).toEqual({ op: "close", code, id: open.id });
        expect(connect).not.toHaveBeenCalled();
        transport.close();
      }
    }
  });
  it("refuses missing, ambiguous, foreign, expired and unsafe session cookies before connecting", async () => {
    const { socket, connect, send, transport, readCookie } = peer();
    for (const list of [
      [],
      [cookie(), cookie()],
      [cookie({ name: "other" })],
      [cookie({ hostOnly: false })],
      [cookie({ httpOnly: false })],
      [cookie({ secure: true })],
      [cookie({ path: "/api" })],
      [cookie({ domain: "other.invalid" })],
      [cookie({ expirationDate: 1 })],
      [cookie({ value: "a;b" })],
      [cookie({ value: "a\r\n" })],
      [cookie({ value: "" })],
      [cookie({ value: "x".repeat(4097) })],
    ]) {
      readCookie.mockResolvedValueOnce(list);
      send
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({ token: ticket() }));
      expect(await socket(op())).toBe(false);
    }
    expect(connect).not.toHaveBeenCalled();
    transport.close();
  });
  it("rechecks the lease after reading HttpOnly cookies and before sending any proof", async () => {
    for (const action of ["replace", "expire", "retire"]) {
      const { socket, connect, send, contents, transport, readCookie } = peer();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        readCookie.mockImplementationOnce(async () => {
          if (action === "replace") contents.mainFrame = frame();
          if (action === "expire") clock.mockReturnValue(now + 601000);
          if (action === "retire") transport.close();
          return [cookie()];
        });
        send
          .mockResolvedValueOnce(Response.json(profile))
          .mockResolvedValueOnce(Response.json({ token: ticket() }));
        expect(await socket(op())).toBe(false);
        expect(readCookie).toHaveBeenCalledOnce();
        expect(connect).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
        transport.close();
      }
    }
  });
  it("uses only the Secure host cookie on a configured HTTPS server", async () => {
    const { setup, readCookie, event, send, connect } = peer();
    const server = "https://example.test";
    const secure = cookie({ domain: "example.test", name: "__Secure-ocw.session_token", secure: true });
    const transport = createWorkspaceTransport({ ...setup, server });
    for (const selected of [cookie({ domain: "example.test" }), secure]) {
      readCookie.mockResolvedValueOnce([selected]);
      send
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({ token: ticket({ iss: server, aud: server }) }));
      expect(await transport.socket(event as unknown as IpcMainInvokeEvent, op())).toBe(selected === secure);
    }
    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0]?.[0]).toBe("wss://example.test/ws");
    expect(connect.mock.calls[0]?.[1].headers.Cookie === `${secure.name}=${secure.value}`).toBe(true);
    transport.close();
  });
  it("suppresses a token completion for a retired window or an already cancelled socket", async () => {
    for (const action of ["release", "replace", "close"]) {
      const { socket, connect, send, contents, transport } = peer();
      const pending = Promise.withResolvers<Response>();
      const open = op();
      send.mockResolvedValueOnce(Response.json(profile)).mockReturnValueOnce(pending.promise);
      const call = socket(open);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      if (action === "replace") contents.mainFrame = frame();
      else if (action === "release") await socket({ id: open.id, op: "close" });
      else transport.close();
      pending.resolve(Response.json({ token: ticket() }));
      expect(await call).toBe(false);
      expect(connect).not.toHaveBeenCalled();
      transport.close();
    }
  });
  it("does not forward old frames, foreign subscriptions or a server-selected token protocol", async () => {
    for (const action of ["navigate", "sign-out", "replace", "protocol", "wrong-topic"]) {
      const { socket, send, native, transport, request, contents } = peer();
      const open = op();
      send
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({ token: ticket() }));
      expect(await socket(open)).toBe(true);
      native.protocol = action === "protocol" ? "other" : WS_PROTOCOL;
      native.onopen();
      if (action === "navigate") transport.navigate();
      if (action === "replace") contents.mainFrame = frame();
      if (action === "sign-out") {
        send.mockResolvedValueOnce(Response.json({ success: true }));
        await request(signOut);
      }
      native.onmessage({
        data: JSON.stringify({ op: "ev", topic: `user:${randomUUID()}`, type: "event", seq: 1, data: {} }),
      });
      native.onmessage({ data: '{"op":"pong"}' });
      expect(contents.send.mock.calls.some(([, e]) => e.op === "message")).toBe(false);
      expect(native.close).toHaveBeenCalled();
      expect(await socket({ op: "send", id: open.id, data: '{"op":"ping"}' })).toBe(false);
      transport.close();
    }
  });
  it.each(["opening", "receiving", "sending"])(
    "reconnects without %s on an expired proof before a delayed wake timer can run",
    async (stage) => {
      const { socket, send, native, transport, contents } = peer();
      const open = op();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        send
          .mockResolvedValueOnce(Response.json(profile))
          .mockResolvedValueOnce(Response.json({ token: ticket() }));
        expect(await socket(open)).toBe(true);
        native.protocol = WS_PROTOCOL;
        if (stage !== "opening") native.onopen();
        contents.send.mockClear();
        // Only the wall clock advances. On wake, a queued frame can arrive before the renewal timer.
        clock.mockReturnValue(now + 601000);
        if (stage === "opening") native.onopen();
        else if (stage === "receiving") native.onmessage({ data: '{"op":"pong"}' });
        else expect(await socket({ op: "send", id: open.id, data: '{"op":"ping"}' })).toBe(false);
        expect(native.send).not.toHaveBeenCalled();
        expect(native.close).toHaveBeenCalledOnce();
        expect(contents.send.mock.calls.map(([, event]) => event)).toEqual([
          { id: open.id, op: "close", code: 1006 },
        ]);
        const fresh = op();
        send
          .mockResolvedValueOnce(Response.json(profile))
          .mockResolvedValueOnce(Response.json({ token: ticket() }));
        expect(await socket(fresh)).toBe(true);
        native.onopen();
        expect(contents.send.mock.calls.at(-1)?.[1]).toEqual({ id: fresh.id, op: "open" });
      } finally {
        clock.mockRestore();
        transport.close();
      }
    },
  );
  it("retires the previous binding on reconnect and requests a fresh token without using the browser cache", async () => {
    const { socket, send, native, transport, contents } = peer();
    for (let i = 0; i < 2; i++) {
      const open = op();
      send
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(Response.json({ token: ticket() }));
      expect(await socket(open)).toBe(true);
      native.protocol = WS_PROTOCOL;
      native.onopen();
      native.onclose({ code: 1006 });
      expect(contents.send.mock.calls.at(-1)?.[1]).toEqual({ op: "close", code: 1006, id: open.id });
    }
    expect(
      send.mock.calls.filter(([url, init]) => url === `${base}/api/auth/token` && init.cache === "no-store"),
    ).toHaveLength(2);
    transport.close();
  });

  describe("live views (ADR-0153)", () => {
    const state = {
      type: "state",
      state: "live",
      pausedFor: null,
      activity: null,
      host: "panel.example",
      secure: true,
      controller: null,
    };
    /** One peer whose every connection is its own native socket. */
    function views() {
      const p = peer();
      const natives: (ReturnType<typeof peer>["native"] & { binaryType: string })[] = [];
      p.connect.mockImplementation(() => {
        const native = { ...p.native, send: vi.fn(), close: vi.fn(), binaryType: "" };
        natives.push(native);
        return native;
      });
      p.send.mockImplementation(async (url: string) =>
        Response.json(url === base + me.path ? profile : { token: ticket() }),
      );
      const live = (kind: "browser" | "work_browser" | "work_terminal" = "browser") => ({
        ...op(),
        live: { kind, id: randomUUID() },
      });
      const events = () => p.contents.send.mock.calls.map(([, event]) => event);
      const opened = async (command: ReturnType<typeof live>) => {
        expect(await p.socket(command)).toBe(true);
        const native = natives.at(-1)!;
        native.onopen();
        return native;
      };
      const wire = (id: string, frame: unknown) => p.socket({ op: "send", id, data: JSON.stringify(frame) });
      return { ...p, natives, live, events, opened, wire };
    }

    it("builds the address, the origin and the proof itself, one path per kind", async () => {
      const { live, opened, connect, readCookie, jars, events, transport } = views();
      for (const [kind, path] of [
        ["browser", "browser"],
        ["work_browser", "work-browser"],
        ["work_terminal", "work-terminal"],
      ] as const) {
        const command = live(kind);
        await opened(command);
        const [url, options] = connect.mock.calls.at(-1)!;
        expect(url).toBe(`ws://127.0.0.1:4000/api/v1/live/${path}/${command.live.id}`);
        expect(options.origin).toBe(origin);
        expect(options.session === jars[0]).toBe(true);
        expect(options.useSessionCookies).toBe(false);
        expect(options.protocols).toHaveLength(2);
        expect(readCookie.mock.lastCall?.[0].url).toBe(`${base}/api/v1/live/${path}/${command.live.id}`);
        expect(events().at(-1)).toEqual({ op: "open", id: command.id });
        const token = options.protocols[1].slice(WS_AUTH_PROTOCOL_PREFIX.length);
        expect(JSON.stringify(events()).includes(token)).toBe(false);
      }
      transport.close();
    });

    it("refuses anything but a kind and an id, before any request", async () => {
      const { live, socket, send, transport } = views();
      for (const target of [
        { kind: "browser", id: "../../ws" },
        { kind: "terminal", id: randomUUID() },
        { kind: "browser", id: randomUUID(), url: "wss://elsewhere.example" },
        "wss://elsewhere.example",
      ])
        expect(await socket({ ...live(), live: target })).toBe(false);
      expect(send).not.toHaveBeenCalled();
      transport.close();
    });

    it("hands on frames as exact bytes and only control messages of the contract", async () => {
      const { live, opened, events, transport } = views();
      const command = live();
      const native = await opened(command);
      expect(native.binaryType).toBe("nodebuffer");
      const pool = Buffer.from([1, 2, 0xff, 0xd8, 3]);
      native.onmessage({ data: pool.subarray(2, 4) });
      native.onmessage({ data: JSON.stringify(state) });
      const before = events().length;
      for (const data of [
        "not json",
        '{"type":"eval"}',
        JSON.stringify({ ...state, extra: 1 }),
        Buffer.alloc(0),
        Buffer.alloc(4 * 1024 * 1024 + 1),
      ])
        native.onmessage({ data });
      expect(events()).toHaveLength(before);
      const frame = events().at(-2);
      expect(frame).toEqual({ op: "frame", id: command.id, data: new Uint8Array([0xff, 0xd8]) });
      expect(frame.data.buffer.byteLength).toBe(2);
      expect(events().at(-1)).toEqual({ op: "message", id: command.id, data: JSON.stringify(state) });
      transport.close();
    });

    it("carries a terminal's bytes and state, and only what a person can do in it (ADR-0203)", async () => {
      const { live, opened, events, wire, transport } = views();
      const command = live("work_terminal");
      const native = await opened(command);
      const running = { type: "state", state: "running", exitCode: null, busy: true, online: true };
      native.onmessage({ data: JSON.stringify(running) });
      expect(events().at(-1)).toEqual({ op: "message", id: command.id, data: JSON.stringify(running) });
      const before = events().length;
      native.onmessage({ data: JSON.stringify(state) });
      expect(events()).toHaveLength(before);
      native.onmessage({ data: Buffer.from([2, 1, 0]) });
      expect(events().at(-1)).toEqual({ op: "frame", id: command.id, data: new Uint8Array([2, 1, 0]) });
      expect(await wire(command.id, { type: "input", data: "ls\r" })).toBe(true);
      expect(await wire(command.id, { type: "resize", cols: 80, rows: 24 })).toBe(true);
      expect(await wire(command.id, { type: "take", resume: null })).toBe(false);
      expect(await wire(command.id, { type: "input", data: "x", path: "/etc" })).toBe(false);
      native.onclose({ code: 1000 });
      expect(events().at(-1)).toEqual({ op: "ended", id: command.id, code: 1000 });
      transport.close();
    });

    it("sends only what each view accepts", async () => {
      const { live, opened, wire, transport } = views();
      const bot = live();
      const work = live("work_browser");
      const botNative = await opened(bot);
      const workNative = await opened(work);
      expect(await wire(bot.id, { type: "take", resume: null })).toBe(true);
      expect(await wire(bot.id, { type: "text", text: "x" })).toBe(true);
      expect(await wire(work.id, { type: "release", save: true })).toBe(true);
      // The sign-in choice belongs to a session's page, the page size to a bot's.
      expect(await wire(work.id, { type: "resize", mode: "small" })).toBe(false);
      for (const frame of [{ op: "sub", topic: "x" }, { type: "take", url: "x" }, null, "x"])
        expect(await wire(bot.id, frame)).toBe(false);
      expect(botNative.send).toHaveBeenCalledTimes(2);
      expect(workNative.send).toHaveBeenCalledTimes(1);
      transport.close();
    });

    it("runs beside the realtime connection, eight at most, and frees the place of a closed one", async () => {
      const { live, opened, socket, natives, transport } = views();
      expect(await socket(op())).toBe(true);
      const open = Array.from({ length: 8 }, () => live());
      for (const command of open) await opened(command);
      expect(await socket(live())).toBe(false);
      expect(await socket(open[0])).toBe(false);
      expect(await socket({ op: "close", id: open[0]!.id })).toBe(true);
      expect(natives[1]!.close).toHaveBeenCalledExactlyOnceWith(1000);
      expect(natives[0]!.close).not.toHaveBeenCalled();
      expect(await socket({ op: "close", id: open[1]!.id, lost: true })).toBe(true);
      expect(natives[2]!.close).toHaveBeenCalledExactlyOnceWith(4000);
      await opened(live());
      transport.close();
      for (const native of natives) expect(native.close).toHaveBeenCalledOnce();
    });

    it("tells a final end from a drop, and says nothing about a view the window closed", async () => {
      const { live, opened, socket, events, transport } = views();
      for (const [code, event] of [
        [1000, { op: "ended", code: 1000 }],
        [4403, { op: "ended", code: 4403 }],
        [4401, { op: "close", code: 4401 }],
        [1008, { op: "close", code: 4401 }],
        [1001, { op: "close", code: 1006 }],
        [1006, { op: "close", code: 1006 }],
      ] as const) {
        const command = live();
        const native = await opened(command);
        native.onclose({ code });
        expect(events().at(-1)).toEqual({ ...event, id: command.id });
        const before = events().length;
        native.onclose({ code: 1006 });
        native.onmessage({ data: JSON.stringify(state) });
        expect(events()).toHaveLength(before);
      }
      const command = live();
      const native = await opened(command);
      await socket({ op: "close", id: command.id });
      const before = events().length;
      native.onclose({ code: 1000 });
      expect(events()).toHaveLength(before);
      transport.close();
    });

    it.each(["navigate", "replace", "sign-out", "another member"])(
      "ends with the window's page, its frame or its account: %s",
      async (action) => {
        const { live, opened, send, request, wire, events, contents, transport } = views();
        const command = live();
        const native = await opened(command);
        if (action === "navigate") transport.navigate();
        if (action === "replace") contents.mainFrame = frame();
        if (action === "sign-out") {
          send.mockImplementation(async () => Response.json({ success: true }));
          await request(signOut);
        }
        if (action === "another member") {
          send.mockImplementation(async () =>
            Response.json({
              ...profile,
              sessionId: randomUUID(),
              user: { ...profile.user, id: randomUUID() },
            }),
          );
          await request(me);
        }
        native.onmessage({ data: Buffer.from([0xff, 0xd8]) });
        expect(events().some((event) => event.op === "frame")).toBe(false);
        expect(await wire(command.id, { type: "text", text: "x" })).toBe(false);
        expect(native.send).not.toHaveBeenCalled();
        expect(native.close).toHaveBeenCalledOnce();
        transport.close();
      },
    );

    it("opens nothing for another member, a stale session or an expired token", async () => {
      const { live, socket, send, connect, events, transport } = views();
      expect(await socket({ ...live(), viewer: { ...viewer, userId: randomUUID() } })).toBe(true);
      expect(events().at(-1)).toMatchObject({ op: "close", code: 4401 });
      send.mockImplementation(async (url: string) =>
        url === base + me.path ? Response.json(profile) : Response.json({ token: ticket({ exp: 1 }) }),
      );
      expect(await socket(live())).toBe(true);
      expect(events().at(-1)).toMatchObject({ op: "close", code: 4401 });
      send.mockImplementation(async () => new Response(null, { status: 503 }));
      expect(await socket(live())).toBe(true);
      expect(events().at(-1)).toMatchObject({ op: "close", code: 1006 });
      expect(connect).not.toHaveBeenCalled();
      transport.close();
    });
  });
});

describe("installed resource transfers", () => {
  const viewer = {
    sessionId: profile.sessionId,
    userId: profile.user.id,
    organizationId: profile.organization.id,
  };
  const owner = async () => {
    const peer = fixture();
    peer.send.mockResolvedValueOnce(Response.json(profile));
    expect((await peer.request(me)).status).toBe(200);
    peer.send.mockClear();
    return peer;
  };
  const cmd = (id: string, step: Record<string, unknown>) => ({
    method: "POST",
    path: "/workspace/transfer",
    viewer,
    body: { id, ...step },
  });
  const expiresAt = () => new Date(Date.now() + 60_000).toISOString();
  const signed =
    "https://objects.example.test/bucket/data?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=60&X-Amz-Signature=" +
    "a".repeat(64);
  const open = (path: string) => ({ op: "open", path, method: "GET" });
  const downloaded = async (peer: Awaited<ReturnType<typeof owner>>) => {
    const link = { method: "GET", path: `/api/v1/attachments/${randomUUID()}/link`, viewer };
    peer.send.mockResolvedValueOnce(Response.json({ url: signed, expiresAt: expiresAt() }));
    const issued = await peer.request(link);
    expect(issued.status).toBe(200);
    expect(JSON.stringify(issued)).not.toContain("objects.example.test");
    return (issued.data as { url: string }).url;
  };
  it("binds an authorized GET to one private credential-free session, without exposing the signed destination", async () => {
    const peer = await owner(),
      id = randomUUID();
    const path = await downloaded(peer);
    expect(path).toMatch(/^ocw-transfer:\/\/object\/[0-9a-f-]+$/);
    peer.send.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "application/octet-stream", "set-cookie": "dummy=redacted" },
      }),
    );
    const result = await peer.request(cmd(id, open(path)));
    expect(result.status).toBe(200);
    expect(result.data).toEqual({ type: "application/octet-stream", noStore: false });
    const [url, init] = peer.send.mock.calls[1]!;
    expect(url).toBe(signed);
    expect(init).toMatchObject({
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    for (const key of ["authorization", "cookie", "x-ocw-workspace", "x-ocw-viewer", "origin", "referer"])
      expect(new Headers(init.headers).get(key)).toBeNull();
    expect(peer.jars).toHaveLength(2);
    const hook = peer.jars[1]!.webRequest.onBeforeSendHeaders.mock.calls[0]![0];
    const reply = vi.fn();
    hook(
      {
        method: "GET",
        url,
        requestHeaders: { Cookie: "removed", Authorization: "removed", "X-OCW-Viewer": "removed" },
      },
      reply,
    );
    expect(reply).toHaveBeenCalledWith({ requestHeaders: {} });
    expect((await peer.request(cmd(id, { op: "read" }))).data).toEqual({ bytes: "AQID", done: false });
    expect((await peer.request(cmd(id, { op: "read" }))).data).toEqual({ done: true });
    expect((await peer.request(cmd(randomUUID(), open(path)))).status).toBe(403);
    expect(peer.send).toHaveBeenCalledTimes(2);
  });
  it("uploads only the signed attachment size, type and exact bytes and accepts completion only through the API", async () => {
    const peer = await owner(),
      conversationId = randomUUID(),
      id = randomUUID();
    const body = { filename: "sample.pdf", contentType: "application/pdf", size: 3 };
    const attachment = {
      ...body,
      id: randomUUID(),
      conversationId,
      messageId: null,
      status: "pending",
      isImage: false,
      width: null,
      height: null,
      previewUrl: null,
      largeUrl: null,
      downloadUrl: "/api/v1/unused",
      createdAt: new Date().toISOString(),
    };
    peer.send.mockResolvedValueOnce(
      Response.json({
        attachment,
        upload: {
          url: signed,
          method: "PUT",
          headers: { "content-type": "application/pdf" },
          expiresAt: expiresAt(),
        },
      }),
    );
    const issued = await peer.request({
      method: "POST",
      path: `/api/v1/conversations/${conversationId}/attachments`,
      viewer,
      contentType: "application/json",
      body,
    });
    expect(issued.status).toBe(200);
    const path = (issued.data as { upload: { url: string } }).upload.url;
    expect(path).toMatch(/^ocw-transfer:/);
    const start = { op: "open", method: "PUT", path, size: 3 };
    expect((await peer.request(cmd(randomUUID(), { ...start, size: 4 }))).status).toBe(403);
    expect((await peer.request(cmd(id, start))).status).toBe(200);
    expect((await peer.request(cmd(id, { op: "write", bytes: "AQID" }))).status).toBe(200);
    peer.send.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await peer.request(cmd(id, { op: "finish" }))).status).toBe(200);
    const [url, init] = peer.send.mock.calls[1]!;
    expect(url).toBe(signed);
    expect(init).toMatchObject({ method: "PUT", credentials: "omit", redirect: "error" });
    expect(new Headers(init.headers).get("content-type")).toBe("application/pdf");
    expect(Array.from(new Uint8Array(await new Response(init.body).arrayBuffer()))).toEqual([1, 2, 3]);
    expect((await peer.request(cmd(id, { op: "finish" }))).status).not.toBe(200);
  });
  it("keeps a skill working-copy upload URL in main and sends only the declared size, type and bytes", async () => {
    const peer = await owner(),
      skillId = randomUUID(),
      id = randomUUID();
    const path = `/api/v1/skills/${skillId}/working/upload`;
    const body = {
      path: "assets/logo.bin",
      bytes: 3,
      contentType: "application/octet-stream",
      sha256: "a".repeat(64),
    };
    const call = { method: "POST", path, viewer, contentType: "application/json", body };
    peer.send.mockResolvedValueOnce(
      Response.json({
        uploadUrl: signed,
        headers: { "content-type": "application/octet-stream" },
        expiresAt: expiresAt(),
      }),
    );
    const issued = await peer.request(call);
    expect(issued.status).toBe(200);
    const ticket = (issued.data as { uploadUrl: string }).uploadUrl;
    expect(ticket).toMatch(/^https:\/\/object\.invalid\/[a-f0-9-]+$/);
    expect(JSON.stringify(issued.data)).not.toContain(signed);
    const start = { op: "open", method: "PUT", path: ticket, size: 3 };
    expect((await peer.request(cmd(randomUUID(), { ...start, size: 4 }))).status).toBe(403);
    expect((await peer.request(cmd(id, start))).status).toBe(200);
    expect((await peer.request(cmd(id, { op: "write", bytes: "AQID" }))).status).toBe(200);
    peer.send.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect((await peer.request(cmd(id, { op: "finish" }))).status).toBe(200);
    const [url, init] = peer.send.mock.calls[1]!;
    expect(url).toBe(signed);
    expect(init).toMatchObject({ method: "PUT", credentials: "omit", redirect: "error" });
    expect(new Headers(init.headers).get("content-type")).toBe("application/octet-stream");
    // Bytes already stored: nothing to send, the answer passes through unchanged.
    const stored = { uploadUrl: null, headers: {}, expiresAt: null };
    peer.send.mockResolvedValueOnce(Response.json(stored));
    expect(await peer.request(call)).toEqual({ status: 200, data: stored });
    // A signature for other headers is refused rather than handed over.
    peer.send.mockResolvedValueOnce(
      Response.json({ uploadUrl: signed, headers: { "x-amz-acl": "public-read" }, expiresAt: expiresAt() }),
    );
    expect((await peer.request(call)).status).not.toBe(200);
  });

  // OCW-004, OCW-013, OCW-014: the `proxy` profile serves the bucket on the workspace's own origin
  // (OCW_S3_PUBLIC_URL = OCW_PUBLIC_API_URL), so a presigned object URL shares the API's origin.
  const sameOrigin = (path: string) =>
    `${base}${path}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=60&X-Amz-Signature=${"b".repeat(64)}`;
  it("redeems a presigned object on the workspace origin through the credential-free object partition", async () => {
    const peer = await owner(),
      id = randomUUID();
    const signedHere = sameOrigin(`/ocw-attachments/attachments/${randomUUID()}/original`);
    peer.send.mockResolvedValueOnce(Response.json({ url: signedHere, expiresAt: expiresAt() }));
    const issued = await peer.request({
      method: "GET",
      path: `/api/v1/attachments/${randomUUID()}/link`,
      viewer,
    });
    expect(issued.status).toBe(200);
    expect(JSON.stringify(issued)).not.toContain("X-Amz-Signature");
    const handle = (issued.data as { url: string }).url;
    expect(handle).toMatch(/^ocw-transfer:\/\/object\/[0-9a-f-]+$/);
    peer.send.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "text/markdown" } }),
    );
    expect((await peer.request(cmd(id, open(handle)))).status).toBe(200);
    const [url, init] = peer.send.mock.calls[1]!;
    expect(url).toBe(signedHere);
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    for (const key of ["cookie", "x-ocw-workspace", "x-ocw-viewer", "origin"])
      expect(new Headers(init.headers).get(key)).toBeNull();
    // The object request runs in the separate partition, never the workspace jar.
    expect(peer.jars).toHaveLength(2);
    expect((await peer.request(cmd(id, { op: "read" }))).data).toEqual({ bytes: "AQID", done: false });
  });
  it("uploads to a presigned object on the workspace origin", async () => {
    const peer = await owner(),
      conversationId = randomUUID();
    const body = { filename: "photo.png", contentType: "image/png", size: 3 };
    const signedHere = sameOrigin(`/ocw-attachments/attachments/${randomUUID()}/original`);
    peer.send.mockResolvedValueOnce(
      Response.json({
        attachment: {
          ...body,
          id: randomUUID(),
          conversationId,
          messageId: null,
          status: "pending",
          isImage: false,
          width: null,
          height: null,
          previewUrl: null,
          largeUrl: null,
          downloadUrl: "/api/v1/unused",
          createdAt: new Date().toISOString(),
        },
        upload: {
          url: signedHere,
          method: "PUT",
          headers: { "content-type": "image/png" },
          expiresAt: expiresAt(),
        },
      }),
    );
    const issued = await peer.request({
      method: "POST",
      path: `/api/v1/conversations/${conversationId}/attachments`,
      viewer,
      contentType: "application/json",
      body,
    });
    expect(issued.status).toBe(200);
    const handle = (issued.data as { upload: { url: string } }).upload.url;
    expect(handle).toMatch(/^ocw-transfer:/);
    const id = randomUUID();
    expect((await peer.request(cmd(id, { op: "open", method: "PUT", path: handle, size: 3 }))).status).toBe(
      200,
    );
    expect((await peer.request(cmd(id, { op: "write", bytes: "AQID" }))).status).toBe(200);
    peer.send.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect((await peer.request(cmd(id, { op: "finish" }))).status).toBe(200);
    const [url, init] = peer.send.mock.calls[1]!;
    expect(url).toBe(signedHere);
    expect(init).toMatchObject({ method: "PUT", credentials: "omit" });
  });
  it("never turns a signed-looking workspace route into an object handle", async () => {
    const peer = await owner();
    for (const target of [
      `/api/v1/attachments/${randomUUID()}/download`,
      "/api/auth/sign-out",
      "/ws",
      "/runtime/ws",
      "/health",
      "/docs/json",
      "/.well-known/oauth-protected-resource/api/v1/ocw-mcp",
      "/agent-channel/cards",
      "/",
      "/ocw-attachments",
      "/%61pi/v1/attachments/x/download",
      "/%E0%A4%A/key",
    ]) {
      peer.send.mockResolvedValueOnce(Response.json({ url: sameOrigin(target), expiresAt: expiresAt() }));
      const issued = await peer.request({
        method: "GET",
        path: `/api/v1/attachments/${randomUUID()}/link`,
        viewer,
      });
      expect(issued.status, target).toBe(502);
    }
  });
  it("limits streaming chunks, binds the viewer, and cancels an unfinished export on sign-out", async () => {
    const peer = await owner(),
      id = randomUUID(),
      path = `/api/v1/conversations/${randomUUID()}/export`;
    const start = cmd(id, {
      op: "open",
      method: "POST",
      path,
      body: { format: "markdown", destination: "download" },
    });
    peer.send.mockResolvedValueOnce(
      new Response(new Uint8Array(100_000), { headers: { "content-type": "text/markdown" } }),
    );
    expect((await peer.request(start)).status).toBe(200);
    const init = peer.send.mock.calls[0]![1];
    expect(new Headers(init.headers).get("x-ocw-viewer")).toBe(
      [viewer.sessionId, viewer.userId, viewer.organizationId].join("."),
    );
    const read = cmd(id, { op: "read" });
    expect((await peer.request({ ...read, viewer: { ...viewer, userId: randomUUID() } })).status).toBe(403);
    const part = await peer.request(read);
    expect((part.data as { bytes: string }).bytes.length).toBe(65536);
    peer.send.mockResolvedValueOnce(Response.json({}));
    expect((await peer.request(signOut)).status).toBe(200);
    expect(init.signal.aborted).toBe(true);
    expect((await peer.request(read)).status).toBe(403);
  });
  it("aborts the underlying API stream and drops every handle when the frame changes", async () => {
    const peer = await owner(),
      id = randomUUID();
    const path = `/api/v1/agents/${randomUUID()}/sandbox/files/download?path=notes.txt`;
    peer.send.mockResolvedValueOnce(new Response("sample"));
    expect((await peer.request(cmd(id, open(path)))).status).toBe(200);
    expect((await peer.request(cmd(id, { op: "cancel" }))).status).toBe(200);
    expect(peer.send.mock.calls[0]![1].signal.aborted).toBe(true);
    expect((await peer.request(cmd(id, { op: "read" }))).status).not.toBe(200);
    const issued = await downloaded(peer);
    peer.transport.navigate();
    expect((await peer.request(cmd(randomUUID(), open(issued)))).status).toBe(403);
    expect(peer.send).toHaveBeenCalledTimes(2);
  });
  it("refuses redirects, expired or foreign links, oversized replies and invalid requests", async () => {
    const peer = await owner();
    const link = { method: "GET", path: `/api/v1/attachments/${randomUUID()}/link`, viewer };
    for (const value of [
      { url: signed, expiresAt: new Date(0).toISOString() },
      { url: `${base}/api/auth/token`, expiresAt: expiresAt() },
      { url: "https://wrong.invalid/file", expiresAt: expiresAt() },
    ]) {
      peer.send.mockResolvedValueOnce(Response.json(value));
      expect((await peer.request(link)).status).toBe(502);
    }
    const path = await downloaded(peer);
    peer.send.mockResolvedValueOnce(Response.redirect("https://other.invalid/"));
    expect((await peer.request(cmd(randomUUID(), open(path)))).status).toBe(502);
    const large = await downloaded(peer);
    peer.send.mockResolvedValueOnce(new Response("x", { headers: { "content-length": "99999999999" } }));
    expect((await peer.request(cmd(randomUUID(), open(large)))).status).toBe(413);
    peer.send.mockClear();
    for (const step of [
      open(signed),
      open("/api/auth/token"),
      open("/api/v1/unknown"),
      { ...open(path), headers: { Cookie: "denied" } },
      { op: "write", bytes: "a".repeat(65540) },
      { op: "write", bytes: "?!=" },
    ]) {
      expect((await peer.request(cmd(randomUUID(), step))).status).toBeGreaterThanOrEqual(400);
    }
    expect(peer.send).not.toHaveBeenCalled();
  });
  it("sends a fixed raw upload once with its exact type, proof and headers, and forwards the API's answer", async () => {
    const proof = "C".repeat(43);
    const receipt = randomUUID();
    const selection = [randomUUID(), randomUUID()].join(",");
    for (const [path, contentType, extra] of [
      ["/api/v1/me/dictation?durationMs=1500", "audio/webm", {}],
      [`/api/v1/me/meetings/audio/${randomUUID()}/segments/2/${randomUUID()}`, "audio/wav", {}],
      ["/api/v1/keychain/import/preview", "application/octet-stream", {}],
      [
        "/api/v1/keychain/import/confirm",
        "application/octet-stream",
        {
          confirmation: proof,
          headers: { "x-ocw-import-receipt": receipt, "x-ocw-import-selection": selection },
        },
      ],
    ] as const) {
      const peer = await owner(),
        id = randomUUID();
      const start = { op: "open", method: "POST", path, size: 3, contentType, ...extra };
      expect((await peer.request(cmd(id, start))).status, path).toBe(200);
      expect((await peer.request(cmd(id, { op: "write", bytes: "AQID" }))).status).toBe(200);
      peer.send.mockResolvedValueOnce(Response.json({ text: "hello" }));
      expect(await peer.request(cmd(id, { op: "finish" }))).toEqual({ status: 200, data: { text: "hello" } });
      expect(peer.send).toHaveBeenCalledOnce();
      const [url, init] = peer.send.mock.calls[0]!;
      expect(url).toBe(base + path);
      expect(init).toMatchObject({ method: "POST", credentials: "include", redirect: "error" });
      const headers = new Headers(init.headers);
      expect(headers.get("content-type")).toBe(contentType);
      expect(headers.get("x-ocw-viewer")).toBe(workspaceViewerKey(viewer));
      expect(headers.get("x-ocw-confirmation")).toBe("confirmation" in extra ? proof : null);
      expect(headers.get("x-ocw-import-receipt")).toBe("headers" in extra ? receipt : null);
      // The bytes went once, and the main-held copy is wiped after the request.
      expect(Array.from(new Uint8Array(init.body as Uint8Array))).toEqual([0, 0, 0]);
      expect((await peer.request(cmd(id, { op: "read" }))).status).not.toBe(200);
    }
  });
  it("wipes a raw upload's bytes in main on every exit: cancel, a refused write, expiry and close", async () => {
    const made: Buffer[] = [];
    const from = Buffer.from.bind(Buffer) as (...args: unknown[]) => Buffer;
    const spy = vi.spyOn(Buffer, "from").mockImplementation(((...args: unknown[]) => {
      const out = from(...args);
      if (args[1] === "base64") made.push(out);
      return out;
    }) as typeof Buffer.from);
    const path = "/api/v1/me/dictation?durationMs=1500";
    const start = { op: "open", method: "POST", path, size: 6, contentType: "audio/webm" };
    const wiped = () => made.length > 0 && made.every((b) => b.every((x) => x === 0));
    try {
      for (const exit of ["cancel", "refused", "expired", "closed"] as const) {
        made.length = 0;
        if (exit === "expired") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const peer = await owner(),
            id = randomUUID();
          expect((await peer.request(cmd(id, start))).status).toBe(200);
          expect((await peer.request(cmd(id, { op: "write", bytes: "AQID" }))).status).toBe(200);
          expect(wiped()).toBe(false);
          if (exit === "cancel") await peer.request(cmd(id, { op: "cancel" }));
          // Too many bytes for the declared size: refused, and the stream ends.
          if (exit === "refused")
            expect((await peer.request(cmd(id, { op: "write", bytes: "AQIDBAU=" }))).status).toBe(413);
          if (exit === "expired") await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
          if (exit === "closed") peer.transport.close();
          expect(wiped(), exit).toBe(true);
          expect(peer.send).not.toHaveBeenCalled();
        } finally {
          if (exit === "expired") vi.useRealTimers();
        }
      }
    } finally {
      spy.mockRestore();
    }
  });
  it("forwards a raw upload's standard error and refuses every other shape before any request", async () => {
    const peer = await owner(),
      id = randomUUID();
    const path = "/api/v1/me/dictation?durationMs=900";
    const start = { op: "open", method: "POST", path, size: 3, contentType: "audio/webm" };
    expect((await peer.request(cmd(id, start))).status).toBe(200);
    expect((await peer.request(cmd(id, { op: "write", bytes: "AQID" }))).status).toBe(200);
    peer.send.mockResolvedValueOnce(
      Response.json(
        { error: { code: "dictation_cap", message: "Limit reached.", extra: 1 } },
        { status: 429 },
      ),
    );
    expect(await peer.request(cmd(id, { op: "finish" }))).toEqual({
      status: 429,
      data: { error: { code: "dictation_cap", message: "Limit reached." } },
    });
    peer.send.mockClear();
    const preview = "/api/v1/keychain/import/preview";
    for (const step of [
      { ...start, contentType: "audio/webm;codecs=opus" },
      { ...start, contentType: "video/webm" },
      { ...start, contentType: undefined },
      { ...start, size: 0 },
      { ...start, size: 10 * 1024 * 1024 + 1 },
      { ...start, method: "PUT" },
      { ...start, body: {} },
      { ...start, confirmation: "C".repeat(43) },
      { ...start, headers: { "x-ocw-import-receipt": randomUUID() } },
      { ...start, path: "/api/v1/me/dictation" },
      { ...start, path: preview, contentType: "application/octet-stream", size: 2 * 1024 * 1024 + 1 },
      { ...start, path: preview, contentType: "application/octet-stream", headers: { "x-ocw-other": "1" } },
      {
        ...start,
        path: "/api/v1/keychain/import/confirm",
        contentType: "application/octet-stream",
        headers: { "x-ocw-import-receipt": "not-an-id" },
      },
      { ...start, path: "/api/v1/mcp-servers", contentType: "application/octet-stream" },
      { op: "open", method: "GET", path: "/api/v1/connectors", contentType: "application/json" },
    ])
      expect((await peer.request(cmd(randomUUID(), step))).status, JSON.stringify(step)).toBe(400);
    expect(peer.send).not.toHaveBeenCalled();
  });
});

describe("native save of one approved download", () => {
  const viewer = {
    sessionId: profile.sessionId,
    userId: profile.user.id,
    organizationId: profile.organization.id,
  };
  async function scenario(chooseSave: (name: string) => Promise<string | undefined>) {
    const peer = fixture(chooseSave);
    peer.send.mockResolvedValueOnce(Response.json(profile));
    await peer.request(me);
    const id = randomUUID();
    const command = (step: Record<string, unknown>) => ({
      method: "POST",
      path: "/workspace/transfer",
      viewer,
      body: { id, ...step },
    });
    const path = `/api/v1/conversations/${randomUUID()}/export`;
    const next = command({
      op: "open",
      method: "POST",
      path,
      body: { format: "markdown", destination: "download" },
    });
    const save = command({ op: "save", name: "conversation.md" });
    return { ...peer, next, command, save };
  }
  it("exports only the reviewed memory and skill text revision without making a byte reader", async () => {
    const root = mkdtempSync(join(tmpdir(), "workspace-save-"));
    try {
      const chooseSave = vi.fn(async (name: string) => join(root, name));
      const { request, send, command } = await scenario(chooseSave);
      const scopeId = randomUUID();
      const text = "Approved";
      const memory = {
        id: randomUUID(),
        scopeId,
        path: "sample.md",
        version: 2,
        bytes: 8,
        updatedAt: new Date().toISOString(),
        updatedBy: { kind: "system", id: null, displayName: "Workspace", onBehalfOf: null },
        content: text,
        viewerCan: ["read"],
      };
      const source = {
        op: "open",
        method: "GET",
        path: `/api/v1/memory/scopes/${scopeId}/file?path=sample.md`,
        textVersion: 2,
      };
      expect((await request(command({ ...source, path: "/api/v1/me/profile" }))).status).toBe(403);
      expect(send).toHaveBeenCalledTimes(1);
      for (const data of [
        { ...memory, version: 3 },
        { ...memory, path: "changed.md" },
        { ...memory, scopeId: randomUUID() },
        { ...memory, viewerCan: [] },
      ]) {
        send.mockResolvedValueOnce(Response.json(data));
        expect((await request(command(source))).status).toBe(412);
      }
      send.mockResolvedValueOnce(Response.json(memory));
      expect((await request(command(source))).status).toBe(200);
      expect((await request(command({ op: "read" }))).status).toBe(403);
      expect(chooseSave).not.toHaveBeenCalled();
      send.mockResolvedValueOnce(Response.json(memory));
      expect((await request(command(source))).data).toEqual({ type: "text/plain", noStore: true });
      expect(await request(command({ op: "save", name: "sample.md" }))).toEqual({ status: 200, data: null });
      expect(readFileSync(join(root, "sample.md"), "utf8")).toBe(text);
      const sha256 = createHash("sha256").update(text).digest("hex");
      const skill = {
        op: "open",
        method: "GET",
        path: `/api/v1/skills/${randomUUID()}/versions/3/files/SKILL.md`,
        textVersion: sha256,
      };
      const file = { path: "SKILL.md", kind: "text", bytes: 8, sha256, text, offset: 0, readOnly: true };
      send.mockResolvedValueOnce(Response.json({ ...file, text: "Modified" }));
      expect((await request(command(skill))).status).toBe(412);
      send.mockResolvedValueOnce(Response.json(file));
      expect((await request(command(skill))).status).toBe(200);
      expect((await request(command({ op: "save", name: "SKILL.md" }))).status).toBe(200);
      expect(readFileSync(join(root, "SKILL.md"), "utf8")).toBe(text);
      expect(chooseSave).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("discards incomplete transfers and never publishes after cancellation while writing", async () => {
    const root = mkdtempSync(join(tmpdir(), "workspace-save-"));
    try {
      const { request, send, next, save, command } = await scenario(async () => join(root, "sample.md"));
      const headers = { "content-type": "text/markdown" };
      send.mockResolvedValueOnce(new Response("ab", { headers }));
      expect((await request(next)).status).toBe(200);
      expect((await request(command({ op: "save", name: "sample.md", expectedBytes: 3 }))).status).toBe(502);
      expect(readdirSync(root)).toEqual([]);
      const pending = Promise.withResolvers<void>();
      send.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            pull() {
              pending.resolve();
            },
          }),
          { headers },
        ),
      );
      expect((await request(next)).status).toBe(200);
      const saving = request(save);
      await pending.promise;
      expect((await request(command({ op: "cancel" }))).status).toBe(200);
      expect((await saving).status).toBe(403);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("requires a fresh pending download, keeps paths local and only saves the selected bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "workspace-save-"));
    try {
      const destination = join(root, "output.md");
      const chooseSave = vi.fn(async () => destination);
      const { request, send, next, save, command } = await scenario(chooseSave);
      expect((await request(save)).status).toBe(403);
      send.mockResolvedValueOnce(new Response("sample", { headers: { "content-type": "text/markdown" } }));
      expect((await request(next)).status).toBe(200);
      for (const name of ["..", "file/name", "file\\name", "a:b"])
        expect((await request(command({ op: "save", name }))).status).toBe(400);
      expect(chooseSave).not.toHaveBeenCalled();
      expect(await request(save)).toEqual({ status: 200, data: null });
      expect(chooseSave).toHaveBeenCalledExactlyOnceWith("conversation.md");
      expect(readFileSync(destination, "utf8")).toBe("sample");
      expect(readdirSync(root)).toEqual(["output.md"]);
      expect((await request(save)).status).toBe(403);
      send.mockResolvedValueOnce(new Response("changed", { headers: { "content-type": "text/markdown" } }));
      expect((await request(next)).status).toBe(200);
      expect((await request(save)).status).toBe(502);
      expect(readFileSync(destination, "utf8")).toBe("sample");
      expect(readdirSync(root)).toEqual(["output.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("refuses stale and cancelled dialogs without writing or reusing the transfer", async () => {
    const root = mkdtempSync(join(tmpdir(), "workspace-save-"));
    try {
      const dialog = Promise.withResolvers<string | undefined>();
      const chooseSave = vi.fn().mockResolvedValueOnce(undefined).mockReturnValueOnce(dialog.promise);
      const { request, send, next, save, transport } = await scenario(chooseSave);
      send.mockImplementation(
        async () => new Response("# Synthetic", { headers: { "content-type": "text/markdown" } }),
      );
      expect((await request(next)).status).toBe(200);
      expect((await request(save)).status).toBe(409);
      expect((await request(save)).status).toBe(403);
      expect((await request(next)).status).toBe(200);
      const pending = request(save);
      expect(chooseSave).toHaveBeenCalledTimes(2);
      transport.navigate();
      dialog.resolve(join(root, "stale.md"));
      expect((await pending).status).toBe(403);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("reserves only a member mint and withdraws the permission at the next navigation", async () => {
  const { setup, send, event } = fixture();
  const approved: Array<() => boolean> = [];
  const transport = createWorkspaceTransport({
    ...setup,
    approvePreview: async (_grant, live) => {
      approved.push(live);
      return true;
    },
  });
  const call = (request: unknown) => transport.request(event as unknown as IpcMainInvokeEvent, request);
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const mint = {
    method: "POST",
    path: "/api/v1/files/preview-token",
    body: { ref: { root: "saved", savedFileId: randomUUID() } },
    contentType: "application/json",
    viewer,
  };
  send.mockResolvedValueOnce(Response.json(profile));
  expect((await call(me)).status).toBe(200);
  const grant = {
    url: `${base}/api/v1/files/preview?t=fpv1.e30.${"a".repeat(43)}`,
    expiresAt: new Date(Date.now() + 100000).toISOString(),
  };
  send.mockResolvedValueOnce(Response.json(grant));
  expect((await call(mint)).status).toBe(200);
  expect(approved[0]?.()).toBe(true);
  expect((await call({ ...mint, viewer: { ...viewer, userId: randomUUID() } })).status).toBe(403);
  expect((await call({ ...mint, body: { ...mint.body, url: base } })).status).toBe(400);
  transport.navigate();
  expect(approved[0]?.()).toBe(false);
  transport.close();
});

it("admits a made app's page only from the member's own opening of that app", async () => {
  const { setup, send, event } = fixture();
  const approved: Array<{ url: string; live: () => boolean }> = [];
  let accept = true;
  const transport = createWorkspaceTransport({
    ...setup,
    approveApp: (url, live) => {
      if (accept) approved.push({ url, live });
      return accept;
    },
  });
  const call = (request: unknown) => transport.request(event as unknown as IpcMainInvokeEvent, request);
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const open = {
    method: "POST",
    path: `/api/v1/apps/${randomUUID()}/open`,
    body: {},
    contentType: "application/json",
    viewer,
  };
  const opened = {
    url: `${base}/api/v1/apps/frame?t=mapp1.e30.${"a".repeat(43)}`,
    versionId: randomUUID(),
    me: { id: profile.user.id, name: "Member", avatarUrl: null },
    role: "owner",
    collections: [],
  };
  send.mockResolvedValueOnce(Response.json(profile));
  expect((await call(me)).status).toBe(200);
  send.mockResolvedValueOnce(Response.json(opened));
  expect((await call(open)).data).toEqual(opened);
  expect(approved.map(({ url }) => url)).toEqual([opened.url]);
  expect(approved[0]?.live()).toBe(true);
  // A refused address, or an answer that is not an opening, never reaches the document.
  accept = false;
  send.mockResolvedValueOnce(Response.json(opened));
  expect((await call(open)).status).toBe(403);
  accept = true;
  send.mockResolvedValueOnce(Response.json({ url: opened.url }));
  expect((await call(open)).status).toBe(403);
  expect(approved).toHaveLength(1);
  transport.navigate();
  expect(approved[0]?.live()).toBe(false);
  transport.close();
});

it("requests only a local viewer discovery and exact correlation for the current owner", async () => {
  const { setup, event, send } = fixture();
  const leases: Array<() => boolean> = [];
  const approveViewer = vi.fn(async (_id: string | undefined, valid: () => boolean) => {
    leases.push(valid);
    return "https://viewer.example";
  });
  const transport = createWorkspaceTransport({ ...setup, approveViewer });
  const call = (data: unknown) => transport.request(event as unknown as IpcMainInvokeEvent, data);
  const viewer = {
    sessionId: profile.sessionId,
    userId: profile.user.id,
    organizationId: profile.organization.id,
  };
  const read = { path: "/workspace/viewer", method: "GET", viewer };
  const correlation = randomUUID();
  const allow = { ...read, method: "POST", contentType: "application/json", body: { correlation } };
  expect((await call(read)).status).toBe(403);
  send.mockResolvedValueOnce(Response.json(profile));
  expect((await call(me)).status).toBe(200);
  expect((await call(read)).data).toBe("https://viewer.example");
  expect((await call(allow)).data).toBe("https://viewer.example");
  expect(approveViewer.mock.lastCall?.[0]).toBe(correlation);
  expect((await call({ ...allow, body: { correlation, origin: "https://other.example" } })).status).toBe(400);
  expect((await call({ ...read, viewer: { ...viewer, sessionId: randomUUID() } })).status).toBe(403);
  expect(send).toHaveBeenCalledOnce();
  expect(leases[1]?.()).toBe(true);
  transport.navigate();
  expect(leases[1]?.()).toBe(false);
  transport.close();
});

it("binds a detached window to the primary session without handing ownership of the jar to the child", async () => {
  const main = fixture();
  const child = fixture();
  expect(main.transport.attach()).toBeNull();
  main.send.mockImplementation(async () => Response.json(profile));
  await main.request(me);
  const attachment = main.transport.attach()!;
  const second = createWorkspaceTransport({ ...child.setup, attachment });
  const event = child.event as unknown as IpcMainInvokeEvent;
  expect(await second.request(event, me)).toEqual({ status: 200, data: profile });
  expect(main.send).toHaveBeenCalledTimes(2);
  expect(child.jars).toHaveLength(0);
  expect(await second.request(event, signIn)).toMatchObject({ status: 403 });
  expect(await second.request(event, signOut)).toMatchObject({ status: 403 });
  second.close();
  expect(main.jars[0]?.clearStorageData).not.toHaveBeenCalled();
  expect(attachment.valid()).toBe(true);
  main.transport.navigate();
  expect(attachment.valid()).toBe(false);
  expect(main.transport.attach()).toBeNull();
});

it("uses the explicitly configured API even when the public web host is separate", async () => {
  const item = fixture();
  const transport = createWorkspaceTransport({ ...item.setup, api: "http://127.0.0.1:6397" });
  item.send.mockImplementation(async () => Response.json(profile));
  expect((await transport.request(item.event as unknown as IpcMainInvokeEvent, me)).status).toBe(200);
  expect(item.send.mock.calls[0]?.[0]).toBe("http://127.0.0.1:6397/api/v1/me");
});

it("checks the same viewer and generation across native actions and private folder identity reads", async () => {
  const f = fixture();
  const e = f.event as unknown as IpcMainInvokeEvent;
  expect(f.transport.authorize(e)).toBeNull();
  f.send.mockImplementation(async () => Response.json(profile));
  await f.request(me);
  const active = f.transport.authorize(e)!;
  expect(active()).toBe(true);
  const id = randomUUID();
  const identity = {
    ownerId: profile.user.id,
    organizationId: profile.organization.id,
    deviceId: id,
    deviceName: "Test",
    ownerName: "Owner",
    agents: [],
  };
  const signal = new AbortController();
  f.send.mockResolvedValueOnce(Response.json(identity));
  expect(await f.transport.folderIdentity(e, id, signal.signal)).toEqual(identity);
  const [url, init] = f.send.mock.calls.at(-1)!;
  expect(url).toBe(base + "/api/v1/local-folders/desktop/" + id);
  expect(init.headers["x-ocw-viewer"]).toBe(
    [profile.sessionId, profile.user.id, profile.organization.id].join("."),
  );
  f.send.mockResolvedValueOnce(Response.json({ ...identity, ownerId: randomUUID() }));
  await expect(f.transport.folderIdentity(e, id, signal.signal)).rejects.toThrow();
  f.send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(f.transport.folderIdentity(e, id, signal.signal)).rejects.toThrow();
  f.send.mockRejectedValueOnce(new TypeError("offline"));
  await expect(f.transport.folderIdentity(e, id, signal.signal)).resolves.toBeNull();
  f.send.mockResolvedValueOnce(Response.json({ ...profile, sessionId: randomUUID() }));
  await f.request(me);
  expect(active()).toBe(false);
  expect(f.transport.authorize(e)?.()).toBe(true);
});

it("binds registered project creation and a checkout decision to the signed-in member", async () => {
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const path = "/api/v1/work-sessions";
  const id = randomUUID();
  const projectId = randomUUID();
  const create = {
    method: "POST",
    path,
    viewer,
    contentType: "application/json",
    body: { projectId, permissionMode: "plan", prompt: "Review my notes", runtime: "codex", worktree: false },
  };
  const choose = {
    ...create,
    path: `${path}/${id}/checkout`,
    body: { attemptId: "f".repeat(64), choice: "copy" },
  };
  const { request, send, transport } = fixture();
  for (const operation of [create, choose]) {
    expect(workspaceOperation(operation.method, operation.path)?.scope).toBe("member");
    expect(WorkspaceRequest.safeParse(operation).success).toBe(true);
    expect((await request(operation)).status).toBe(403);
    for (const changed of [
      { viewer: undefined },
      { path: operation.path + "?force=true" },
      { body: { ...operation.body, override: true } },
    ]) {
      expect((await request({ ...operation, ...changed })).status).toBe(400);
    }
  }
  for (const body of [
    { scratch: { deviceId: randomUUID() } },
    { ...create.body, projectId: "Notes" },
    { ...create.body, permissionMode: "automatic-override" },
  ]) {
    expect((await request({ ...create, body })).status).toBe(400);
  }
  for (const body of [
    { ...choose.body, choice: "replace" },
    { ...choose.body, attemptId: id },
  ]) {
    expect((await request({ ...choose, body })).status).toBe(400);
  }
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(Response.json(profile));
  expect((await request(me)).status).toBe(200);
  for (const operation of [create, choose]) {
    expect((await request({ ...operation, viewer: { ...viewer, sessionId: randomUUID() } })).status).toBe(
      403,
    );
  }
  expect(send).toHaveBeenCalledOnce();
  const draft = {
    requestId: randomUUID(),
    sessionId: id,
    state: "pending",
    revision: 1,
    expiresAt: new Date().toISOString(),
  };
  send.mockResolvedValueOnce(Response.json(draft, { status: 202 }));
  expect(await request(create)).toEqual({ status: 200, data: draft });
  // An admission receipt is never an activated or copied session.
  send.mockResolvedValueOnce(Response.json(draft));
  expect((await request(choose)).status).toBe(502);
  send.mockResolvedValueOnce(new Response(null, { status: 409 }));
  expect((await request(choose)).status).toBe(409);
  for (const [position, operation] of [
    [1, create],
    [2, choose],
  ] as const) {
    const [url, options] = send.mock.calls[position]!;
    expect(url).toBe(base + operation.path);
    expect(JSON.parse(options.body)).toEqual(operation.body);
    expect(new Headers(options.headers).get("x-ocw-viewer")).toBe(
      [viewer.sessionId, viewer.userId, viewer.organizationId].join("."),
    );
  }
  const late = Promise.withResolvers<Response>();
  send.mockReturnValueOnce(late.promise);
  const creating = request(create);
  transport.navigate();
  late.resolve(Response.json(draft, { status: 202 }));
  expect((await creating).status).toBe(403);
});

describe("primary Work Zone requests and private host consent", () => {
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const projectId = randomUUID(),
    deviceId = randomUUID(),
    operationId = randomUUID();
  const work = "/api/v1/work-sessions";
  const inbox = "/api/v1/work-admissions";
  const grants = `/api/v1/devices/${deviceId}/work-host-grants`;
  const receipt = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    state: "pending",
    revision: 1,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const status = `${inbox}/${receipt.requestId}`;
  const review = {
    deviceId,
    projectId,
    requesterId: randomUUID(),
    runtime: "codex",
    permissionMode: "default",
    requestId: receipt.requestId,
    revision: 1,
    expiresAt: receipt.expiresAt,
  };
  const permission = {
    scope: { kind: "team", teamId: randomUUID(), projectId },
    keyGeneration: 2,
    runtime: "codex",
    maxMode: "default",
  };
  const grant = { ...permission, deviceId, id: randomUUID(), revision: 1 };
  const active = { ...receipt, state: "activated", revision: 4, activeSessionId: receipt.sessionId };
  const start = { projectId, operationId, runtime: "codex", worktree: false };
  const session = {
    id: receipt.sessionId,
    conversationId: randomUUID(),
    projectId,
    projectName: "Project",
    deviceId,
    deviceName: "Device",
    deviceOnline: true,
    runtime: "codex",
    model: null,
    permissionMode: "default",
    worktree: false,
    branch: null,
    status: "provisioning",
    title: "Notes",
    titleSource: "user",
    createdBy: viewer.userId,
    createdByName: "User",
    queuedCount: 0,
    pendingApprovals: 0,
    lastError: null,
    settings: { requested: {}, effective: null, pending: false },
    fullAccess: false,
    runningSince: null,
    diffStat: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const json = (method: string, path: string, body: unknown) => ({
    method,
    path,
    body,
    contentType: "application/json",
    viewer,
  });
  const get = (path: string) => ({ method: "GET", path, viewer });
  const calls = [
    [json("POST", work, start), 202, receipt],
    [json("POST", work, start), 200, session],
    [get(inbox), 200, { requests: [review] }],
    [get(`${inbox}/by-operation/${operationId}`), 200, receipt],
    [get(status), 200, active],
    [json("POST", `${status}/decision`, { decision: "accept", expectedRevision: 1 }), 200, { ok: true }],
    [json("POST", `${status}/decision`, { decision: "reject", expectedRevision: 1 }), 200, { ok: true }],
    [json("DELETE", status, { expectedRevision: 1 }), 200, { ok: true }],
    [get(grants), 200, { keyGeneration: 2, grants: [grant] }],
    [json("POST", grants, { ...permission, expectedRevision: 0 }), 200, grant],
    [json("DELETE", `${grants}/${grant.id}`, { expectedRevision: 1, keyGeneration: 2 }), 200, { ok: true }],
  ] as const;

  it("returns one Work Zone decision for the requested approval and viewer", async () => {
    const { request, send } = fixture();
    const id = randomUUID();
    const call = json("POST", `${work}/${session.id}/approvals/${id}`, { decision: "deny" });
    const result = {
      id,
      workSessionId: session.id,
      request: { tool: "Edit", summary: "Edit notes", paths: [] },
      status: "denied",
      decision: "deny",
      decidedBy: viewer.userId,
      decidedByName: null,
      comment: null,
      createdAt: session.createdAt,
      decidedAt: session.updatedAt,
    };
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    send.mockClear();
    send.mockResolvedValueOnce(Response.json(result));
    expect(await request(call)).toEqual({ status: 200, data: result });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      base + call.path,
      expect.objectContaining({ method: "POST", body: JSON.stringify(call.body) }),
    );
    for (const change of [
      { id: randomUUID() },
      { workSessionId: randomUUID() },
      { decidedBy: randomUUID() },
      { decision: "once", status: "approved" },
    ]) {
      send.mockResolvedValueOnce(Response.json({ ...result, ...change }));
      expect(await request(call)).toEqual({ status: 502, data: null });
    }
    send.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await request(call)).status).toBe(409);
  });

  it("forwards installed Share requests once for the checked primary viewer only", async () => {
    const path = `${work}/${session.id}/visibility`;
    const person = { userId: randomUUID(), name: "Pia Gómez", avatarUrl: null };
    const people = get(`${path}/people?q=${encodeURIComponent(person.name)}`);
    const save = json("PUT", path, { kind: "people", userIds: [person.userId] });
    const visibility = {
      kind: "people",
      projectDefault: null,
      project: { kind: "personal", deviceName: session.deviceName },
      owner: { userId: viewer.userId, name: "User" },
      teams: [],
      people: [{ ...person, active: true }],
      viewers: { count: 2, people: [], more: 2 },
      alwaysVisible: { admins: true, deviceOwner: null },
      viewerCan: { change: true },
      viewerState: null,
    };
    const saved = { visibility, removedCount: 0, removedNames: [] };
    const { request, send, transport } = fixture();
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    const child = fixture();
    const detached = createWorkspaceTransport({ ...child.setup, attachment: transport.attach()! });
    const event = child.event as unknown as IpcMainInvokeEvent;
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await detached.request(event, me)).status).toBe(200);
    for (const [call, reply] of [
      [people, { people: [person] }],
      [save, saved],
    ] as const) {
      send.mockClear();
      expect(await detached.request(event, call)).toEqual({ status: 403, data: null });
      expect((await request({ ...call, viewer: { ...viewer, sessionId: randomUUID() } })).status).toBe(403);
      expect(send).not.toHaveBeenCalled();
      send.mockResolvedValueOnce(Response.json(reply));
      expect(await request(call)).toEqual({ status: 200, data: reply });
      expect(send).toHaveBeenCalledExactlyOnceWith(
        base + call.path,
        expect.objectContaining({
          method: call.method,
          headers: expect.objectContaining({ "x-ocw-viewer": workspaceViewerKey(viewer) }),
        }),
      );
      expect(send.mock.calls[0]![1].body).toBe("body" in call ? JSON.stringify(call.body) : undefined);
      send.mockResolvedValueOnce(Response.json(reply, { status: 202 }));
      expect(await request(call)).toEqual({ status: 502, data: null });
      send.mockResolvedValueOnce(Response.json({}));
      expect(await request(call)).toEqual({ status: 502, data: null });
      send.mockResolvedValueOnce(new Response(null, { status: 403 }));
      expect(await request(call)).toEqual({ status: 403, data: null });
    }
    send.mockResolvedValueOnce(Response.json({ ...saved, visibility: { ...visibility, kind: "owner" } }));
    expect(await request(save)).toEqual({ status: 502, data: null });
    detached.close();
  });

  it("delivers session menu actions and only returns the requested session", async () => {
    const path = `${work}/${session.id}`;
    const preview = {
      allowed: true,
      reason: null,
      previousOwnerLosesAccess: false,
      othersLosingAccess: 0,
      cancelledPrompts: 0,
      turnRunning: false,
    };
    const assigned = { session, removedCount: 0, cancelledPrompts: 0, settingsDowngraded: false };
    const { request, send } = fixture();
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    for (const [call, reply] of [
      [get(`${path}/assign`), preview],
      [json("POST", `${path}/assign`, {}), assigned],
      [json("PATCH", path, { title: session.title }), session],
      [json("POST", `${path}/settle`, {}), { ...session, settledAt: session.updatedAt }],
      [json("POST", `${path}/unsettle`, {}), { ...session, settledAt: null }],
      [json("POST", `${path}/archive`, {}), { ok: true }],
    ] as const) {
      send.mockClear();
      send.mockResolvedValueOnce(Response.json(reply));
      expect(await request(call)).toEqual({ status: 200, data: reply });
      expect(send).toHaveBeenCalledExactlyOnceWith(
        base + call.path,
        expect.objectContaining({ method: call.method }),
      );
      expect(send.mock.calls[0]![1].body).toBe("body" in call ? JSON.stringify(call.body) : undefined);
    }
    send.mockResolvedValueOnce(Response.json({ ...session, id: randomUUID() }));
    expect((await request(json("PATCH", path, { title: session.title }))).status).toBe(502);
    send.mockResolvedValueOnce(
      Response.json({ ...assigned, session: { ...session, createdBy: randomUUID() } }),
    );
    expect((await request(json("POST", `${path}/assign`, {}))).status).toBe(502);
  });

  it("accepts a pending managed folder and follows its own creation ID to completion", async () => {
    const projects = "/api/v1/work-projects";
    const creations = `${projects}/creations`;
    const parentId = randomUUID();
    const name = "Notes";
    const create = json("POST", creations, { parentId, name, deviceId, source: { kind: "empty" } });
    const pending = {
      id: randomUUID(),
      name,
      deviceId,
      parentId,
      sourceKind: "empty",
      cloneHost: null,
      state: "pending",
      phase: "creating",
      error: null,
      folder: null,
      folderId: null,
      unitId: null,
      suffixed: false,
      createdAt: session.createdAt,
      expiresAt: receipt.expiresAt,
    };
    const done = {
      ...pending,
      state: "done",
      phase: "done",
      unitId: randomUUID(),
      folderId: projectId,
      folder: "notes",
    };
    const status = get(`${creations}/${pending.id}`);
    const target = {
      deviceId,
      name: "Host",
      hostKind: "desktop",
      mine: true,
      online: true,
      ready: true,
      reason: null,
      clone: false,
      folders: true,
    };
    const targets = { devices: [target], cloneHosts: [] };
    const { request, send } = fixture();
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    send.mockResolvedValueOnce(Response.json(targets));
    expect(await request(get(`${projects}/creation-targets`))).toEqual({ status: 200, data: targets });
    send.mockResolvedValueOnce(Response.json(pending, { status: 202 }));
    expect(await request(create)).toEqual({ status: 200, data: pending });
    send.mockResolvedValueOnce(Response.json(done));
    expect(await request(status)).toEqual({ status: 200, data: done });
    send.mockResolvedValueOnce(Response.json({ ...done, id: randomUUID() }));
    expect((await request(status)).status).toBe(502);
    send.mockResolvedValueOnce(Response.json({ ...pending, deviceId: randomUUID() }, { status: 202 }));
    expect((await request(create)).status).toBe(502);
    send.mockResolvedValueOnce(Response.json(pending));
    expect((await request(create)).status).toBe(502);
  });

  it("creates a project without a folder only under the requested parent", async () => {
    const { request, send } = fixture();
    const input = { name: "Notes", parentId: randomUUID() };
    const create = json("POST", "/api/v1/work-projects", input);
    const project = {
      ...input,
      id: randomUUID(),
      trail: [],
      defaultVisibility: "owner",
      access: { count: 1, people: [] },
      teams: [],
      repos: [],
      viewerCan: { manage: true, assignTeams: true, members: true },
    };
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    send.mockResolvedValueOnce(Response.json(project));
    expect(await request(create)).toEqual({ status: 200, data: project });
    send.mockResolvedValueOnce(Response.json({ ...project, parentId: randomUUID() }));
    expect((await request(create)).status).toBe(502);
  });

  it("checks reviewed activation against the requester and the reserved project, owner and session", async () => {
    const { request, send } = fixture();
    const { review, preview, start, pending } = reviewedLaunch();
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    send.mockResolvedValueOnce(Response.json(preview));
    expect((await request(review)).status).toBe(200);
    send.mockResolvedValueOnce(Response.json(pending, { status: 202 }));
    expect((await request(start)).status).toBe(200);
    const result = {
      ...session,
      deviceId: preview.deviceId,
      projectId: preview.projectId,
      id: pending.sessionId,
      model: "gpt",
    };
    for (const wrong of [
      { id: randomUUID() },
      { deviceId: randomUUID() },
      { projectId: randomUUID() },
      { createdBy: randomUUID() },
      { runtime: "claude-code" },
      { worktree: true },
    ]) {
      send.mockResolvedValueOnce(Response.json({ ...result, ...wrong }));
      expect(await request(start)).toEqual({ status: 502, data: null });
    }
    send.mockResolvedValueOnce(Response.json(result));
    expect(await request(start)).toEqual({ status: 200, data: result });
  });

  it("the bound renderer can request, poll, decide, withdraw and manage a scoped grant", async () => {
    const { request, send, event } = fixture();
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    for (const [call, http, data] of calls) {
      send.mockClear();
      expect(workspaceOperation(call.method, call.path)?.scope).toBe("member");
      expect((await request({ ...call, viewer: undefined })).status).toBe(400);
      expect((await request({ ...call, viewer: { ...viewer, organizationId: randomUUID() } })).status).toBe(
        403,
      );
      expect((await request(call, { ...event, senderFrame: frame() })).status).toBe(403);
      expect((await request({ ...call, path: `https://other.invalid${call.path}` })).status).toBe(400);
      expect((await request({ ...call, method: "PUT" })).status).toBe(400);
      expect((await request({ ...call, path: `${call.path}?next=value` })).status).toBe(400);
      expect(send).not.toHaveBeenCalled();
      send.mockResolvedValueOnce(Response.json(data, { status: http }));
      expect(await request(call)).toEqual({ status: 200, data });
      expect(send).toHaveBeenCalledOnce();
      const [url, options] = send.mock.calls[0]!;
      expect(url).toBe(base + call.path);
      expect(options.method).toBe(call.method);
      expect(options.redirect).toBe("error");
      expect(options.body).toBe("body" in call ? JSON.stringify(call.body) : undefined);
    }
  });

  it("checks HTTP status and the requested session, request, device, scope and generation on the response", async () => {
    const { request, send } = fixture();
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    for (const [call, http, data] of [
      [json("POST", work, start), 200, receipt],
      [json("POST", work, start), 202, session],
      [json("POST", work, start), 200, { ...session, projectId: randomUUID() }],
      [get(status), 200, { ...active, requestId: randomUUID() }],
      [get(status), 200, { ...active, activeSessionId: randomUUID() }],
      [get(inbox), 200, { requests: [{ ...review, prompt: "Private text" }] }],
      [get(inbox), 202, { requests: [] }],
      [get(grants), 200, { keyGeneration: 1, grants: [grant] }],
      [get(grants), 200, { keyGeneration: 2, grants: [{ ...grant, deviceId: randomUUID() }] }],
      [
        json("POST", grants, { ...permission, expectedRevision: 0 }),
        200,
        { ...grant, scope: { kind: "project", projectId } },
      ],
      [json("POST", grants, { ...permission, expectedRevision: 0 }), 200, { ...grant, keyGeneration: 3 }],
    ] as const) {
      send.mockResolvedValueOnce(Response.json(data, { status: http }));
      expect(await request(call)).toEqual({ status: 502, data: null });
    }
  });

  it("requires complete bounded input and drops every answer after switching workspace", async () => {
    const { request, send, transport } = fixture();
    send.mockResolvedValueOnce(Response.json(profile));
    await request(me);
    for (const invalid of unavailable([
      get(`${inbox}/by-operation/not-a-uuid`),
      get(`${inbox}/by-operation%2F${operationId}`),
      get(`${status}%2Fdecision`),
      get(`${inbox}/${operationId}/extra`),
      get("/api/v1/devices/unknown/work-host-grants"),
      json("POST", work, { ...start, operationId: "other" }),
      json("POST", `${status}/decision`, { decision: "accept" }),
      json("DELETE", status, { expectedRevision: 0 }),
      json("POST", grants, { ...permission, expectedRevision: 0, expiresAt: receipt.expiresAt }),
      json("DELETE", `${grants}/${grant.id}`, { expectedRevision: 1 }),
    ]))
      expect((await request(invalid)).status).toBe(400);
    expect(send).toHaveBeenCalledOnce();
    for (const [call, http, data] of calls) {
      const late = Promise.withResolvers<Response>();
      send.mockReturnValueOnce(late.promise);
      const pending = request(call);
      transport.navigate();
      late.resolve(Response.json(data, { status: http }));
      expect(await pending).toEqual({ status: 403, data: null });
    }
  });
});

it("keeps the installed folder routes typed and limited to current member operations", () => {
  const id = randomUUID();
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  for (const endpoint of [
    "",
    "/sessions",
    "/desktop/" + id,
    "/" + id + "/destinations",
    "/results?originDeviceId=" + id,
  ]) {
    const path = "/api/v1/local-folders" + endpoint;
    expect(workspaceOperation("GET", path)?.scope).toBe("member");
    expect(WorkspaceRequest.safeParse({ method: "GET", path, viewer }).success).toBe(true);
    expect(WorkspaceRequest.safeParse({ method: "GET", path }).success).toBe(false);
  }
  for (const path of [
    "/api/v1/runtime/local-folders/desktop/" + id,
    "/api/v1/local-folders/results?originDeviceId=" + id + "&other=1",
  ])
    expect(workspaceOperation("GET", path)).toBeNull();
  for (const [method, path] of [
    ["POST", "/review"],
    ["POST", "/sessions/" + id + "/close"],
    ["POST", "/results/" + id + "/discard"],
    ["PATCH", "/" + id],
  ] as const) {
    const url = "/api/v1/local-folders" + path;
    expect(workspaceOperation(method, url)?.scope).toBe("member");
    expect(
      WorkspaceRequest.safeParse({
        method,
        path: url,
        viewer,
        contentType: "application/json",
        body: { extra: true },
      }).success,
    ).toBe(false);
  }
});

describe("Work Zone attachment redemption", () => {
  it("binds the same API download to this attachment and this viewer only", async () => {
    const peer = fixture();
    const viewer = {
      sessionId: profile.sessionId,
      userId: profile.user.id,
      organizationId: profile.organization.id,
    };
    peer.send.mockResolvedValueOnce(Response.json(profile));
    expect((await peer.request(me)).status).toBe(200);
    const file = randomUUID();
    const path = `/api/v1/attachments/${file}/link`;
    const url = base + path.replace(/\/link$/, "/download?content=1");
    const link = async (candidate: string) => {
      peer.send.mockResolvedValueOnce(
        Response.json({ url: candidate, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      );
      return peer.request({ method: "GET", path, viewer });
    };
    expect((await link(url.replace(file, randomUUID()))).status).not.toBe(200);
    expect((await link(`${url}&extra=1`)).status).not.toBe(200);
    const issued = await link(url);
    expect(issued.status).toBe(200);
    const handle = (issued.data as { url: string }).url;
    expect(handle).toMatch(/^ocw-transfer:\/\/object\//);
    const open = () =>
      peer.request({
        method: "POST",
        path: "/workspace/transfer",
        viewer,
        body: { op: "open", id: randomUUID(), method: "GET", path: handle },
      });
    peer.send.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await open()).status).toBe(404);
    expect(peer.send).toHaveBeenLastCalledWith(
      url,
      expect.objectContaining({
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        headers: expect.objectContaining({ "x-ocw-workspace": "installed", "x-ocw-client": "desktop" }),
      }),
    );
    expect(peer.jars).toHaveLength(1);
    expect((await open()).status).toBe(403);
    const fresh = await link(url);
    const id = randomUUID();
    const transfer = (step: Record<string, unknown>) =>
      peer.request({ method: "POST", path: "/workspace/transfer", viewer, body: { id, ...step } });
    peer.send.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "cache-control": "private, no-store", "content-type": "image/png" },
      }),
    );
    expect(
      (await transfer({ op: "open", method: "GET", path: (fresh.data as { url: string }).url })).data,
    ).toEqual({ type: "image/png", noStore: true });
    expect((await transfer({ op: "read" })).data).toEqual({ done: false, bytes: "AQID" });
    expect((await transfer({ op: "read" })).data).toEqual({ done: true });
  });
});

it("admits scoped file search and exact validation only on the checked primary workspace", async () => {
  const sessionId = "acbb52ca-2de6-4d52-b832-efa3fed0c4f8";
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const checkoutGeneration = randomUUID();
  const handle = "p".repeat(168);
  const path = `/api/v1/work-sessions/${sessionId}/files/lookup`;
  const file = { path: "docs/Design 文.md", expiresAt: new Date(Date.now() + 60_000).toISOString(), handle };
  const data = { files: [file], truncated: false };
  for (const body of [
    { kind: "search", checkoutGeneration, prefix: "docs/" },
    { kind: "validate", checkoutGeneration, handle },
  ]) {
    const main = fixture();
    const { send, request, transport } = main;
    const call = { method: "POST", path, contentType: "application/json", body, viewer };
    expect(workspaceOperation("POST", path)?.scope).toBe("member");
    expect(WorkspaceRequest.safeParse(call).success).toBe(true);
    expect((await request(call)).status).toBe(403);
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await request(me)).status).toBe(200);
    const child = fixture();
    const detached = createWorkspaceTransport({ ...child.setup, attachment: transport.attach()! });
    const childEvent = child.event as unknown as IpcMainInvokeEvent;
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await detached.request(childEvent, me)).status).toBe(200);
    send.mockClear();
    expect(await detached.request(childEvent, call)).toEqual({ status: 403, data: null });
    detached.close();
    for (const wrong of unavailable([
      { ...call, viewer: undefined },
      { ...call, contentType: undefined },
      { ...call, headers: { "x-ocw-viewer": "other" } },
      ...["GET", "PATCH", "DELETE", "PUT"].map((method) => ({ ...call, method })),
      ...[
        `${path}?id=${sessionId}`,
        `${path}#lookup`,
        `https://invalid.example${path}`,
        path.replace(sessionId, sessionId.toUpperCase()),
        path.replace(sessionId, "bad"),
        path.replace(sessionId, `${sessionId}%2f${randomUUID()}`),
        path.replace("lookup", "%6cookup"),
      ].map((path) => ({ ...call, path })),
      ...[
        { kind: "editorOpen" },
        { kind: "editorAvailability" },
        { deviceId: randomUUID() },
        { sessionId },
        { userId: viewer.userId },
        { lease: randomUUID() },
        { proof: {} },
        { identity: "i".repeat(43) },
        { checkoutGeneration: undefined },
        { path: "docs/other.md" },
        { prefix: "../bad" },
      ].map((extra) => ({ ...call, body: { ...body, ...extra } })),
    ]))
      expect(await request(wrong)).toEqual({ status: 400, data: null });
    for (const key of ["userId", "sessionId", "organizationId"])
      expect(await request({ ...call, viewer: { ...viewer, [key]: randomUUID() } })).toEqual({
        status: 403,
        data: null,
      });
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(Response.json(data));
    expect(await request(call)).toEqual({ status: 200, data });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      base + path,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(body),
        credentials: "include",
        cache: "no-store",
        redirect: "error",
      }),
    );
    for (const invalid of [
      { ...data, checkoutGeneration },
      { ...data, files: [{ ...file, path: "../bad" }] },
      { ...data, files: [{ ...file, identity: handle }] },
      { ...data, files: [{ ...file, expiresAt: new Date(0).toISOString() }] },
      ...(body.kind === "search"
        ? [{ ...data, files: [{ ...file, path: "another/result.md" }] }]
        : [
            { ...data, files: [{ ...file, handle: "h".repeat(168) }] },
            { ...data, files: [] },
            { ...data, truncated: true },
          ]),
    ]) {
      send.mockResolvedValueOnce(Response.json(invalid));
      expect(await request(call)).toEqual({ status: 502, data: null });
    }
    const redirect = Response.json(data);
    Object.defineProperty(redirect, "redirected", { value: true });
    send.mockResolvedValueOnce(redirect);
    expect(await request(call)).toEqual({ status: 502, data: null });
    send.mockResolvedValueOnce(Response.json(data, { status: 202 }));
    expect(await request(call)).toEqual({ status: 502, data: null });
    const delayed = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(delayed.promise);
    const pending = request(call);
    send.mockResolvedValueOnce(Response.json({ ...profile, sessionId: randomUUID() }));
    expect((await request(me)).status).toBe(200);
    delayed.resolve(Response.json(data));
    expect(await pending).toEqual({ status: 403, data: null });
    expect(await request(call)).toEqual({ status: 403, data: null });
    transport.close();
  }
});

describe("this computer's own pairing (ADR-0185)", () => {
  const own = { userCode: "ABCD-1234", fingerprint: "a".repeat(64), name: "Laptop" };
  it("is approved by the main process alone, on one exact route as the signed-in member", async () => {
    const main = fixture();
    const event = main.event as unknown as IpcMainInvokeEvent;
    const { signal } = new AbortController();
    expect(await main.transport.approveOwnPairing(event, own, signal)).toBe(false);
    main.readCookie.mockResolvedValue([cookie()]);
    main.send.mockResolvedValueOnce(Response.json(profile));
    expect((await main.request(me)).status).toBe(200);
    main.send.mockClear();
    main.send.mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await main.transport.approveOwnPairing(event, own, signal)).toBe(true);
    const [url, init] = main.send.mock.calls[0]!;
    expect(url).toBe(`${base}/api/v1/devices/pairings/own`);
    expect(JSON.parse(init.body)).toEqual(own);
    expect(new Headers(init.headers).get("x-ocw-viewer")).toBe(
      workspaceViewerKey({
        userId: profile.user.id,
        organizationId: profile.organization.id,
        sessionId: profile.sessionId,
      }),
    );
    expect(main.transport.attach()?.pending.size).toBe(0);

    main.send.mockClear();
    main.send.mockResolvedValueOnce(Response.json({ error: {} }, { status: 403 }));
    expect(await main.transport.approveOwnPairing(event, own, signal)).toBe(false);
    // The page can never name the route itself.
    main.send.mockClear();
    const viewer = main.transport.attach()!.viewer;
    const asked = await main.request({
      method: "POST",
      path: "/api/v1/devices/pairings/own",
      viewer,
      contentType: "application/json",
      body: own,
    });
    expect(asked.status).toBe(400);
    expect(main.send).not.toHaveBeenCalled();
    main.transport.close();
  });
});

describe("protected session editor transport", () => {
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const unavailable = { status: "unavailable" };
  const editor = vi.mocked(requestDesktopEditor);

  async function primary() {
    editor.mockReset();
    const prompt = vi.fn<WorkspacePromptSource>();
    const main = fixture(undefined, prompt);
    const event = main.event as unknown as IpcMainInvokeEvent;
    const selected = {
      sessionId: "acbb52ca-2de6-4d52-b832-efa3fed0c4f8",
      editor: "cursor",
      kind: "editorAvailability",
      checkoutGeneration: randomUUID(),
      handle: "h".repeat(168),
    } as const;
    const file = {
      handle: selected.handle,
      path: "docs/Design 文.md",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const result = { files: [file], truncated: false };
    const path = `/api/v1/work-sessions/${selected.sessionId}/files/lookup`;
    const owner = {
      organizationId: viewer.organizationId,
      ownerUserId: viewer.userId,
      deviceId: randomUUID(),
      generation: 1,
    };
    const local = {
      kind: "desktop-control-v1" as const,
      installationId: randomUUID(),
      generation: 1,
      token: "a".repeat(64),
    };
    const binding = {
      contents: main.setup.contents,
      source: { control: () => local, instanceId: randomUUID() },
      socketPath: "synthetic.sock",
      owner,
      current: vi.fn(() => true),
    };
    const source = vi.fn<WorkspaceEditorSource>(() => binding);
    const cancel = new AbortController();
    const invoke = (input: unknown = selected, sender = event) =>
      main.transport.sessionEditor(sender, input, source, cancel.signal);
    const loginCookie = cookie();
    main.readCookie.mockResolvedValue([loginCookie]);
    main.send.mockResolvedValueOnce(Response.json(profile));
    expect((await main.request(me)).status).toBe(200);
    main.send.mockClear();
    const answer = (_url: string, init: RequestInit) => {
      const body = WorkSessionEditorRequest.parse(JSON.parse(String(init.body)));
      return Response.json(
        { challengeId: randomUUID(), operationId: body.operationId, expiresAt: Date.now() + 10_000 },
        { headers: { "cache-control": "private, no-store" } },
      );
    };
    return {
      ...main,
      event,
      prompt,
      selected,
      file,
      result,
      path,
      binding,
      source,
      cancel,
      invoke,
      loginCookie,
      answer,
    };
  }

  it("revalidates the selected handle and sends only the resulting eligibility challenge to desktop control", async () => {
    const m = await primary();
    const { sessionId, checkoutGeneration, handle, kind, editor: app } = m.selected;
    m.send.mockResolvedValueOnce(Response.json(m.result)).mockImplementationOnce(m.answer);
    editor.mockResolvedValueOnce({ status: "available" });
    expect(await m.invoke()).toEqual({ status: "available" });
    expect(m.prompt).not.toHaveBeenCalled();
    expect(m.source).toHaveBeenCalledExactlyOnceWith(base, viewer);
    expect(m.send).toHaveBeenCalledTimes(2);
    for (const [url, init] of m.send.mock.calls) {
      expect(url).toBe(base + m.path);
      expect(init).toMatchObject({
        method: "POST",
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      expect(init.headers).toEqual({
        "x-ocw-workspace": "installed",
        "x-ocw-client": "desktop",
        "x-ocw-viewer": workspaceViewerKey(viewer),
        "content-type": "application/json",
      });
    }
    expect(JSON.parse(m.send.mock.calls[0]![1].body)).toEqual({
      kind: "validate",
      checkoutGeneration,
      handle,
    });
    const intent = WorkSessionEditorRequest.parse(JSON.parse(m.send.mock.calls[1]![1].body));
    expect(intent).toEqual({
      kind,
      editor: app,
      checkoutGeneration,
      handle,
      operationId: expect.any(String),
    });
    const { operationId } = intent;
    expect(editor).toHaveBeenCalledExactlyOnceWith(
      { instanceId: m.binding.source.instanceId, control: expect.any(Function) },
      m.binding.socketPath,
      base,
      m.binding.owner,
      viewer,
      { challengeId: expect.any(String), operationId, expiresAt: expect.any(Number) },
      {
        kind,
        editor: app,
        sessionId,
        checkoutGeneration,
        operationId,
        path: m.file.path,
        selectionExpiresAt: m.file.expiresAt,
      },
      expect.any(AbortSignal),
    );
    expect(Channels.sessionEditor).toBe("ocw:session-editor");
    expect(m.jars[0]!.cookies.listenerCount("changed")).toBe(0);
    expect(m.transport.attach()?.pending.size).toBe(0);
    m.transport.close();
  });

  it("makes a fresh open distinct from availability and never promotes one outcome to the other", async () => {
    const m = await primary();
    const open = { ...m.selected, kind: "editorOpen", editor: "vscode" };
    for (const [input, status, expected] of [
      [m.selected, "opened", "unavailable"],
      [open, "available", "unavailable"],
      [open, "opened", "opened"],
    ] as const) {
      m.send.mockResolvedValueOnce(Response.json(m.result)).mockImplementationOnce(m.answer);
      editor.mockResolvedValueOnce({ status });
      expect(await m.invoke(input)).toEqual({ status: expected });
    }
    expect(m.send).toHaveBeenCalledTimes(6);
    expect(editor.mock.calls.map(([, , , , , , operation]) => operation.kind)).toEqual([
      "editorAvailability",
      "editorOpen",
      "editorOpen",
    ]);
    expect(new Set(editor.mock.calls.map((call) => call[5].operationId)).size).toBe(3);
    expect(new Set(editor.mock.calls.map((call) => call[5].challengeId)).size).toBe(3);
    m.transport.close();
  });

  it("excludes complete editor bodies and private proofs from the renderer map and rejects extra main fields", async () => {
    const m = await primary();
    const { sessionId, ...fields } = m.selected;
    const call = { method: "POST", path: m.path, viewer, contentType: "application/json" };
    for (const kind of ["editorOpen", "editorAvailability"]) {
      const body = { ...fields, kind, operationId: randomUUID() };
      expect(WorkSessionEditorRequest.safeParse(body).success).toBe(true);
      expect(WorkspaceRequest.safeParse({ ...call, body }).success).toBe(false);
      expect(await m.request({ ...call, body })).toEqual({ status: 400, data: null });
    }
    for (const extra of [
      { kind: "search" },
      { editor: "other" },
      { sessionId: sessionId.toUpperCase() },
      { sessionId: "https://example.invalid/" },
      { checkoutGeneration: undefined },
      { handle: "invalid" },
      { path: m.file.path },
      { api: base },
      { viewer },
      { url: m.path },
      { operationId: randomUUID() },
      { challengeId: randomUUID() },
      { headers: {} },
      { method: "POST" },
      { proof: {} },
    ])
      expect(await m.invoke({ ...m.selected, ...extra })).toEqual(unavailable);
    expect(m.send).not.toHaveBeenCalled();
    expect(m.prompt).not.toHaveBeenCalled();
    expect(editor).not.toHaveBeenCalled();
    // Even an upstream mix-up must not expose a challenge through a renderer validation.
    m.send.mockResolvedValueOnce(
      Response.json({ challengeId: randomUUID(), operationId: randomUUID(), expiresAt: Date.now() + 10_000 }),
    );
    expect(
      await m.request({
        ...call,
        body: { kind: "validate", handle: fields.handle, checkoutGeneration: fields.checkoutGeneration },
      }),
    ).toEqual({ status: 502, data: null });
    m.transport.close();
  });

  it("requires the checked primary contents, top frame, network identity and supervised owner", async () => {
    const m = await primary();
    const other = fixture();
    const detached = createWorkspaceTransport({ ...other.setup, attachment: m.transport.attach()! });
    const secondary = other.event as unknown as IpcMainInvokeEvent;
    m.send.mockResolvedValueOnce(Response.json(profile));
    expect((await detached.request(secondary, me)).status).toBe(200);
    m.send.mockClear();
    expect(await detached.sessionEditor(secondary, m.selected, m.source, m.cancel.signal)).toEqual(
      unavailable,
    );
    expect(await m.invoke(m.selected, secondary)).toEqual(unavailable);
    expect(await m.invoke(m.selected, { ...m.event, senderFrame: secondary.senderFrame })).toEqual(
      unavailable,
    );
    m.contents.session = m.ordinary;
    expect(await m.invoke()).toEqual(unavailable);
    m.contents.session = m.renderer;
    m.contents.mainFrame.detached = true;
    expect(await m.invoke()).toEqual(unavailable);
    m.contents.mainFrame.detached = false;
    expect(m.source).not.toHaveBeenCalled();
    for (const bad of [
      null,
      { ...m.binding, contents: other.setup.contents },
      { ...m.binding, owner: { ...m.binding.owner, ownerUserId: randomUUID() } },
      { ...m.binding, owner: { ...m.binding.owner, organizationId: randomUUID() } },
      { ...m.binding, source: { ...m.binding.source, control: () => null } },
      { ...m.binding, current: () => false },
    ]) {
      m.source.mockReturnValueOnce(bad);
      expect(await m.invoke()).toEqual(unavailable);
    }
    m.cancel.abort();
    expect(await m.invoke()).toEqual(unavailable);
    expect(m.send).not.toHaveBeenCalled();
    expect(editor).not.toHaveBeenCalled();
    detached.close();
    m.transport.close();
  });

  it("stops on stale selection, wrong generation, redirects, extra response fields or invalid deadlines", async () => {
    const m = await primary();
    for (const bad of [
      new Response(null, { status: 404 }),
      Response.json({ ...m.result, truncated: true }),
      Response.json({ files: [{ ...m.file, handle: "x".repeat(168) }], truncated: false }),
      Response.json({ files: [{ ...m.file, expiresAt: new Date(0).toISOString() }], truncated: false }),
      Response.json({ files: [{ ...m.file, path: "docs/hidden\u202E.md" }], truncated: false }),
    ]) {
      m.send.mockResolvedValueOnce(bad);
      expect(await m.invoke()).toEqual(unavailable);
      expect(m.send).toHaveBeenCalledTimes(1);
      m.send.mockClear();
    }
    const redirected = (response: Response) => Object.defineProperty(response, "redirected", { value: true });
    for (const change of [
      (r: Response) => redirected(r),
      (r: Response) => Object.defineProperty(r, "url", { value: `${base}/api/v1/work-prompt-origins` }),
      () => new Response(null, { status: 307 }),
      async (r: Response) => Response.json(await r.json(), { status: 202 }),
      async (r: Response) => Response.json({ ...(await r.json()), operationId: randomUUID() }),
      async (r: Response) => Response.json({ ...(await r.json()), expiresAt: Date.now() - 1 }),
      async (r: Response) => Response.json({ ...(await r.json()), expiresAt: Date.now() + 90_000 }),
      async (r: Response) =>
        Response.json({ ...(await r.json()), type: "prompt.origin.receipt", accepted: true }),
    ]) {
      m.send
        .mockResolvedValueOnce(Response.json(m.result))
        .mockImplementationOnce((url: string, init: RequestInit) => change(m.answer(url, init)));
      expect(await m.invoke()).toEqual(unavailable);
      expect(m.send).toHaveBeenCalledTimes(2);
      m.send.mockClear();
    }
    expect(m.prompt).not.toHaveBeenCalled();
    expect(editor).not.toHaveBeenCalled();
    m.transport.close();
  });

  it("discards a late exact lookup on source loss, a changed frame, or a different login", async () => {
    for (const change of ["source", "frame", "cookie", "login"]) {
      const m = await primary();
      const result = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      m.send.mockImplementationOnce(() => {
        started.resolve();
        return result.promise;
      });
      const pending = m.invoke();
      await started.promise;
      if (change === "source") m.binding.current.mockReturnValue(false);
      if (change === "frame") m.contents.mainFrame = frame();
      if (change === "cookie") m.readCookie.mockResolvedValue([cookie()]);
      if (change === "login") {
        m.send.mockResolvedValueOnce(Response.json({ ...profile, sessionId: randomUUID() }));
        expect((await m.request(me)).status).toBe(200);
      }
      result.resolve(Response.json(m.result));
      expect(await pending).toEqual(unavailable);
      expect(m.send).toHaveBeenCalledTimes(change === "login" ? 2 : 1);
      expect(editor).not.toHaveBeenCalled();
      m.transport.close();
    }
  });

  it("cancels a held intent on navigation without handing late data to control", async () => {
    const m = await primary();
    const started = Promise.withResolvers<AbortSignal>();
    const result = Promise.withResolvers<Response>();
    m.send
      .mockResolvedValueOnce(Response.json(m.result))
      .mockImplementationOnce((_url: string, init: RequestInit) => {
        started.resolve(init.signal!);
        return result.promise;
      });
    const pending = m.invoke();
    const signal = await started.promise;
    m.transport.navigate();
    expect(signal.aborted).toBe(true);
    result.resolve(m.answer(m.path, m.send.mock.calls[1]![1]));
    expect(await pending).toEqual(unavailable);
    expect(editor).not.toHaveBeenCalled();
    expect(m.jars[0]!.cookies.listenerCount("changed")).toBe(0);
    m.transport.close();
  });

  it("stops authorizing the next local control leg when the active selection or sender changes", async () => {
    for (const change of ["selection", "frame", "instance", "pairing", "finished"]) {
      const m = await primary();
      const started = Promise.withResolvers<void>();
      const result = Promise.withResolvers<{ status: "available" }>();
      m.send.mockResolvedValueOnce(Response.json(m.result)).mockImplementationOnce(m.answer);
      editor.mockImplementationOnce(() => {
        started.resolve();
        return result.promise;
      });
      const pending = m.invoke();
      await started.promise;
      const [authority] = editor.mock.calls[0]!;
      expect(authority.control()?.kind).toBe("desktop-control-v1");
      if (change === "selection") m.binding.current.mockReturnValue(false);
      if (change === "frame") m.contents.mainFrame = frame();
      if (change === "instance") m.binding.source.instanceId = randomUUID();
      if (change === "pairing") m.binding.owner.generation++;
      if (change !== "finished") expect(authority.control() === null).toBe(true);
      result.resolve({ status: "available" });
      expect(await pending).toEqual(change === "finished" ? { status: "available" } : unavailable);
      expect(authority.control() === null).toBe(true);
      m.transport.close();
    }
  });

  it("aborts desktop control on login cookie changes, caller cancellation and logout", async () => {
    for (const change of ["cookie", "caller", "logout", "owner"]) {
      const m = await primary();
      const started = Promise.withResolvers<AbortSignal>();
      const result = Promise.withResolvers<{ status: "available" }>();
      m.send.mockResolvedValueOnce(Response.json(m.result)).mockImplementationOnce(m.answer);
      editor.mockImplementationOnce((...args) => {
        started.resolve(args[7]);
        return result.promise;
      });
      const pending = m.invoke();
      const signal = await started.promise;
      if (change === "cookie") m.jars[0]!.cookies.emit("changed", {}, cookie(), "explicit", false);
      if (change === "caller") m.cancel.abort();
      if (change === "owner") m.binding.current.mockReturnValue(false);
      if (change === "logout") {
        m.send.mockResolvedValueOnce(Response.json({}));
        await m.request(signOut);
      }
      if (change !== "owner") expect(signal.aborted).toBe(true);
      result.resolve({ status: "available" });
      expect(await pending).toEqual(unavailable);
      expect(editor).toHaveBeenCalledTimes(1);
      expect(m.jars[0]!.cookies.listenerCount("changed")).toBe(0);
      m.transport.close();
    }
  });
});

it("checks a direct launch status against the operation and the active member after reload", async () => {
  const { request, send, transport } = fixture();
  const { review, preview, start } = reviewedLaunch();
  const { operationId } = preview;
  const call = {
    method: "GET",
    path: `/api/v1/work-admissions/by-operation/${operationId}`,
    viewer: workViewer,
  };
  const receipt = { operationId, state: "activated", activeSessionId: randomUUID() };
  expect((await request(call)).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(Response.json(profile));
  await request(me);
  send.mockResolvedValueOnce(Response.json({ ...preview, requiresHostConsent: false }));
  expect((await request(review)).status).toBe(200);
  send.mockResolvedValueOnce(Response.json(receipt));
  expect(await request(call)).toEqual({ status: 200, data: receipt });
  send.mockResolvedValueOnce(Response.json({ ...receipt, activeSessionId: randomUUID() }));
  expect(await request(call)).toEqual({ status: 502, data: null });
  transport.navigate();
  send.mockResolvedValueOnce(Response.json(profile));
  await request(me);
  expect((await request(start)).status).toBe(403);
  send.mockResolvedValueOnce(Response.json({ ...receipt, operationId: randomUUID() }));
  expect(await request(call)).toEqual({ status: 502, data: null });
  send.mockResolvedValueOnce(Response.json(receipt, { status: 202 }));
  expect(await request(call)).toEqual({ status: 502, data: null });
  send.mockResolvedValueOnce(Response.json(receipt));
  expect(await request(call)).toEqual({ status: 200, data: receipt });
  const late = Promise.withResolvers<Response>();
  send.mockReturnValueOnce(late.promise);
  const pending = request(call);
  transport.navigate();
  late.resolve(Response.json(receipt));
  expect(await pending).toEqual({ status: 403, data: null });
  transport.close();
});

it("requires a live matching review before unpaired confirmation and pins the reserved admission IDs", async () => {
  const { request, send, transport } = fixture();
  const { review, preview, start, pending } = reviewedLaunch();
  send.mockResolvedValueOnce(Response.json(profile));
  await request(me);
  expect((await request(start)).status).toBe(403);
  expect(send).toHaveBeenCalledOnce();
  for (const changed of [
    { operationId: randomUUID() },
    { deviceId: randomUUID() },
    { task: "Different" },
    { source: { ...preview.source, threadRootId: randomUUID() } },
    { readers: preview.readers.map((r) => (r.creator ? { ...r, userId: randomUUID() } : r)) },
    { expiresAt: new Date(0).toISOString() },
    { settings: { ...preview.settings, model: "other" } },
  ]) {
    send.mockResolvedValueOnce(Response.json({ ...preview, ...changed }));
    expect(await request(review)).toEqual({ status: 502, data: null });
    expect((await request(start)).status).toBe(403);
  }
  send.mockResolvedValueOnce(Response.json(preview, { status: 202 }));
  expect((await request(review)).status).toBe(502);
  send.mockResolvedValueOnce(Response.json(preview));
  expect(await request(review)).toEqual({ status: 200, data: preview });
  const swapped = { ...start.body, origin: { ...start.body.origin, revision: 2 } };
  expect((await request({ ...start, body: swapped })).status).toBe(403);
  send.mockResolvedValueOnce(Response.json(pending, { status: 202 }));
  expect(await request(start)).toEqual({ status: 200, data: pending });
  send.mockResolvedValueOnce(Response.json({ ...pending, sessionId: randomUUID() }, { status: 202 }));
  expect((await request(start)).status).toBe(502);
  const poll = {
    method: "GET",
    path: "/api/v1/work-admissions/by-operation/" + preview.operationId,
    viewer: workViewer,
  };
  send.mockResolvedValueOnce(Response.json({ ...pending, requestId: randomUUID() }));
  expect((await request(poll)).status).toBe(502);
  send.mockResolvedValueOnce(
    Response.json({
      operationId: preview.operationId,
      state: "activated",
      activeSessionId: pending.sessionId,
    }),
  );
  expect((await request(poll)).status).toBe(502);
  send.mockResolvedValueOnce(Response.json(pending));
  expect(await request(poll)).toEqual({ status: 200, data: pending });
  transport.navigate();
  send.mockResolvedValueOnce(Response.json(profile));
  await request(me);
  expect((await request(start)).status).toBe(403);
});

it("requires the current primary window for launch projections and exact card actions", async () => {
  const main = fixture();
  const child = fixture();
  const viewer = workViewer;
  const origin = { messageId: randomUUID(), version: 1, revision: "c".repeat(64), generation: randomUUID() };
  const sessionId = randomUUID();
  const path = launches + "/origins/" + origin.messageId;
  const get = { method: "GET", viewer, path };
  const open = {
    method: "POST",
    viewer,
    path: path + "/open",
    contentType: "application/json",
    body: { origin },
  };
  const follow = { ...open, method: "PUT", path: launches + "/" + sessionId + "/follow" };
  const projection = {
    origin,
    card: {
      kind: "work_zone",
      platformOwned: true,
      decision: null,
      title: "Notes",
      fields: [],
      status: "running",
      version: 1,
      updatedAt: new Date().toISOString(),
      following: false,
      viewerCan: ["follow"],
      workCard: { kind: "launch", generation: origin.generation, sessionId, initiatorId: viewer.userId },
      actions: [
        { kind: "open", label: "Open", target: "/work-zone/" + sessionId },
        { kind: "follow", label: "Follow" },
      ],
    },
  };
  main.send.mockImplementation(async () => Response.json(profile));
  await main.request(me);
  const second = createWorkspaceTransport({ ...child.setup, attachment: main.transport.attach()! });
  const event = child.event as unknown as IpcMainInvokeEvent;
  await second.request(event, me);
  main.send.mockClear();
  for (const action of [
    get,
    open,
    follow,
    reviewedLaunch().review,
    { ...get, path: "/api/v1/work-admissions" },
    { ...get, path: `/api/v1/work-admissions/by-operation/${randomUUID()}` },
    { ...get, path: `/api/v1/account-pool/preview?deviceId=${randomUUID()}` },
  ]) {
    expect((await second.request(event, action)).status).toBe(403);
    expect((await main.request(action, child.event)).status).toBe(403);
    expect((await main.request(action, { ...main.event, senderFrame: frame() })).status).toBe(403);
  }
  expect((await main.request(open)).status).toBe(403);
  expect(main.send).not.toHaveBeenCalled();
  main.send.mockResolvedValueOnce(
    Response.json({ ...projection, origin: { ...origin, messageId: randomUUID() } }),
  );
  expect((await main.request(get)).status).toBe(502);
  main.send.mockResolvedValueOnce(Response.json(projection));
  expect(await main.request(get)).toEqual({ status: 200, data: projection });
  expect((await main.request({ ...follow, path: launches + "/" + randomUUID() + "/follow" })).status).toBe(
    403,
  );
  expect((await main.request({ ...open, body: { origin: { ...origin, version: 2 } } })).status).toBe(403);
  const other = randomUUID();
  main.send.mockResolvedValueOnce(Response.json({ sessionId: other, target: "/work-zone/" + other }));
  expect((await main.request(open)).status).toBe(502);
  const data = { sessionId, target: "/work-zone/" + sessionId };
  main.send.mockResolvedValueOnce(Response.json(data));
  expect(await main.request(open)).toEqual({ status: 200, data });
  for (const method of ["PUT", "DELETE"]) {
    const answer = { sessionId, following: method === "PUT" };
    main.send.mockResolvedValueOnce(Response.json(answer));
    expect(await main.request({ ...follow, method })).toEqual({ status: 200, data: answer });
  }
  main.send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect((await main.request(get)).status).toBe(404);
  expect((await main.request(open)).status).toBe(403);
  second.close();
  main.transport.close();
});

it("drops an earlier projection completed after a later denied refresh", async () => {
  const { request, send } = fixture();
  const viewer = workViewer;
  const origin = { messageId: randomUUID(), version: 1, revision: "c".repeat(64), generation: randomUUID() };
  const sessionId = randomUUID();
  const path = launches + "/origins/" + origin.messageId;
  const get = { method: "GET", viewer, path };
  send.mockResolvedValueOnce(Response.json(profile));
  await request(me);
  const deferred = Promise.withResolvers<Response>();
  send.mockReturnValueOnce(deferred.promise);
  const first = request(get);
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect((await request(get)).status).toBe(404);
  deferred.resolve(
    Response.json({
      origin,
      card: {
        kind: "work_zone",
        platformOwned: true,
        decision: null,
        title: "Notes",
        fields: [],
        status: "running",
        version: 1,
        updatedAt: new Date().toISOString(),
        following: false,
        viewerCan: ["follow"],
        workCard: { kind: "launch", generation: origin.generation, sessionId, initiatorId: viewer.userId },
        actions: [{ kind: "open", label: "Open", target: "/work-zone/" + sessionId }],
      },
    }),
  );
  expect(await first).toEqual({ status: 403, data: null });
  const open = {
    method: "POST",
    viewer,
    path: path + "/open",
    contentType: "application/json",
    body: { origin },
  };
  expect((await request(open)).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(3);
});

it("supersedes only the prior review when its AI quotation is revised", async () => {
  const { request, send } = fixture();
  const { review, preview, start, pending } = reviewedLaunch();
  const source = { kind: "ai_chat", conversationId: randomUUID() };
  const reply = {
    ...preview,
    source,
    summary: "Notes",
    tainted: true,
    attribution: [{ messageId: randomUUID(), author: { kind: "assistant" }, revision: "b".repeat(64) }],
    readers: preview.readers.map((r) => ({ ...r, sourceAccess: r.creator ? "owner" : "chat" })),
  };
  send.mockResolvedValueOnce(Response.json(profile));
  await request(me);
  send.mockResolvedValueOnce(Response.json(reply));
  expect((await request({ ...review, body: { ...review.body, source } })).status).toBe(200);
  const { reviewId, operationId, revision, fingerprint } = preview;
  const next = reviewedLaunch();
  const update = {
    ...review,
    body: {
      ...review.body,
      source,
      summary: "Edited",
      previousReview: { reviewId, operationId, revision, fingerprint },
      operationId: next.preview.operationId,
    },
  };
  const revised = { ...reply, reviewId: next.preview.reviewId, operationId: next.preview.operationId };
  send.mockResolvedValueOnce(Response.json(revised));
  expect((await request(update)).status).toBe(502);
  send.mockResolvedValueOnce(Response.json({ ...revised, summary: "Edited" }));
  expect((await request(update)).status).toBe(200);
  expect((await request(start)).status).toBe(403);
  send.mockResolvedValueOnce(Response.json(pending, { status: 202 }));
  expect(await request(next.start)).toEqual({ status: 200, data: pending });
});

describe("installed Work Zone result", () => {
  const viewer = workViewer;
  const sessionId = randomUUID();
  const api = launches + "/" + sessionId + "/artifacts";
  const item = {
    artifactId: randomUUID(),
    version: 2,
    filename: "report.txt",
    sizeBytes: 6,
    contentType: "text/plain",
    publishedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    canDownload: true,
    canShare: true,
  };
  const file = api + "/" + item.artifactId;
  const path = file + "/links";
  const json = (path: string, body: unknown, method = "POST") => ({
    path,
    body,
    method,
    viewer,
    contentType: "application/json",
  });
  const read = (path: string) => ({ path, viewer, method: "GET" });
  const privateHeaders = { "cache-control": "private, no-store" };
  const validation = () => new Response(null, { status: 204, headers: privateHeaders });
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: privateHeaders });
  const derivative = (text = "Result", custom: Record<string, string> = {}) =>
    new Response(text, {
      headers: {
        ...privateHeaders,
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(text)),
        "content-disposition": "inline",
        ...custom,
      },
    });
  const original = (range = false, custom: Record<string, string> = {}, content = range ? "R" : "Result") =>
    new Response(content, {
      status: range ? 206 : 200,
      headers: {
        ...privateHeaders,
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=report.txt",
        "content-length": range ? "1" : "6",
        ...(range ? { "content-range": "bytes 0-0/6" } : {}),
        ...custom,
      },
    });
  const ticket = () => ({
    url: "/api/v1/work-artifacts/redeem?token=" + "a".repeat(64),
    expiresAt: new Date(Date.now() + 50_000).toISOString(),
  });
  const open = (action: "preview" | "download" = "download") => ({
    op: "open",
    id: randomUUID(),
    method: "POST",
    path,
    body: { action, version: item.version, origin: { messageId: randomUUID(), generation: randomUUID() } },
  });
  const save = (id: string) => ({ op: "save", id, name: item.filename, expectedBytes: item.sizeBytes });
  async function setup(chooseSave = vi.fn(async (_name: string): Promise<string | undefined> => undefined)) {
    const f = fixture(chooseSave);
    f.send.mockResolvedValueOnce(Response.json(profile));
    await f.request(me);
    f.send.mockClear();
    function issue(sizeBytes = item.sizeBytes) {
      f.send
        .mockResolvedValueOnce(reply({ items: [{ ...item, sizeBytes }] }))
        .mockResolvedValueOnce(reply(ticket()));
    }
    const command = (body: unknown) =>
      f.request({ path: "/workspace/transfer", method: "POST", viewer, body });
    return { ...f, command, issue, chooseSave };
  }

  it("checks publication, progress, share generation and the result receipt before IPC normalization", async () => {
    const { request, send } = await setup();
    const body = {
      operationId: randomUUID(),
      policyRevision: 4,
      selection: { checkoutGeneration: randomUUID(), handle: "a".repeat(64) },
      recipientIds: [viewer.userId],
    };
    const pending = { transferId: randomUUID(), status: "pending", expiresAt: item.expiresAt };
    const progress = read(api + "/transfers/" + pending.transferId);
    const requestFile = json(api, body);
    const share = { recipientId: randomUUID(), shareId: randomUUID(), generation: 1, state: "active" };
    const grant = json(file + "/shares", {
      version: 2,
      recipientId: share.recipientId,
      shareId: null,
      expectedGeneration: 0,
    });
    const revoke = json(
      file + "/shares",
      { version: 2, shareId: share.shareId, expectedGeneration: 1 },
      "DELETE",
    );
    const revoked = { ...share, state: "revoked" };
    const result = json(file + "/result", {
      operationId: randomUUID(),
      expectedArtifactVersion: 2,
      destination: { kind: "ai_origin" },
    });
    const posted = { messageId: randomUUID(), generation: randomUUID() };
    for (const invalid of [
      json(api, { ...body, selection: { ...body.selection, path: "report.txt" } }),
      json(api, { ...body, recipientIds: [] }),
      json(api, { ...body, policyRevision: undefined }),
      read(api + "?sharing=false"),
      json(file + "/result", { ...result, destination: { kind: "ai_origin", conversationId: randomUUID() } }),
      read("/api/v1/runtime/artifacts"),
      read("ocw-app://workspace" + api),
      read(api + "#now"),
    ])
      expect((await request(invalid)).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    for (const [call, status, data] of [
      [requestFile, 202, pending],
      [progress, 200, pending],
      [read(api), 200, { items: [item] }],
      [read(api + "?sharing=true"), 200, { items: [], sharing: { mode: "unavailable" } }],
      [grant, 200, share],
      [revoke, 200, revoked],
      [result, 200, posted],
    ] as const) {
      send.mockResolvedValueOnce(reply(data, status));
      expect(await request(call)).toEqual({ status: 200, data });
    }
    for (const [call, status, data] of [
      [requestFile, 200, pending],
      [progress, 202, pending],
      [progress, 200, { ...pending, transferId: randomUUID() }],
      [read(api), 200, { items: [item, item] }],
      [grant, 200, { ...share, recipientId: randomUUID() }],
      [grant, 200, { ...share, generation: 9 }],
      [revoke, 200, share],
      [revoke, 200, { ...revoked, shareId: randomUUID() }],
      [result, 202, posted],
    ] as const) {
      send.mockResolvedValueOnce(reply(data, status));
      expect(await request(call)).toEqual({ status: 502, data: null });
    }
  });

  it("never admits raw links, runtime destinations, renderer paths or transferred authority from a child", async () => {
    const { request, send, command, transport } = await setup();
    const pending = open();
    const target = ticket().url;
    for (const call of [
      read(target),
      read(target.replace("/redeem?", "/validate?")),
      json(path, pending.body),
    ])
      expect((await request(call)).status).toBe(400);
    for (const input of [
      { ...pending, method: "GET", path: target },
      { ...pending, path: "/api/v1/runtime/artifacts" },
      { ...pending, path: base + path },
      { ...pending, path: "ocw-app://workspace" + path },
      { ...pending, body: { ...pending.body, filename: "/tmp/foreign" } },
      { ...pending, body: { ...pending.body, version: 0 } },
      { ...pending, path: path + "?next=other" },
      { ...pending, textVersion: item.version },
    ])
      expect((await command(input)).status).toBeGreaterThanOrEqual(400);
    const child = fixture();
    const second = createWorkspaceTransport({ ...child.setup, attachment: transport.attach()! });
    const event = child.event as unknown as IpcMainInvokeEvent;
    send.mockResolvedValueOnce(Response.json(profile));
    await second.request(event, me);
    send.mockClear();
    expect(
      (await second.request(event, { method: "POST", path: "/workspace/transfer", viewer, body: pending }))
        .status,
    ).toBe(403);
    expect(send).not.toHaveBeenCalled();
    second.close();
  });

  it("releases only a bounded inert preview and preserves the exact source on issue", async () => {
    const { send, command, issue, chooseSave } = await setup();
    const start = open("preview");
    issue();
    const response = await command(start);
    expect(response).toEqual({ status: 200, data: { type: "text/plain", noStore: true } });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[1]![1].body)).toEqual(start.body);
    send.mockResolvedValueOnce(derivative());
    expect(await command({ op: "read", id: start.id })).toEqual({
      status: 200,
      data: { bytes: "UmVzdWx0", done: false },
    });
    expect(await command({ op: "read", id: start.id })).toEqual({ status: 200, data: { done: true } });
    expect((await command(save(start.id))).status).toBe(403);
    const blocked = open("preview");
    issue();
    await command(blocked);
    expect((await command(save(blocked.id))).status).toBe(403);
    expect(chooseSave).not.toHaveBeenCalled();
    for (const denied of [
      derivative("x".repeat(4097)),
      derivative("Result", { "cache-control": "public" }),
      derivative("Result", { "content-type": "text/html" }),
      derivative("Result", { "content-length": "7" }),
      original(),
      new Response(null, { status: 404 }),
    ]) {
      const next = open("preview");
      issue();
      expect((await command(next)).status).toBe(200);
      send.mockResolvedValueOnce(denied);
      const refusal = await command({ op: "read", id: next.id });
      expect(refusal.status).toBeGreaterThanOrEqual(400);
      expect(refusal.data).toBeNull();
    }
  });

  it("requires the current item and an unexpired same-workspace ticket without exposing it", async () => {
    const { command, send, issue, chooseSave } = await setup();
    for (const replacement of [
      { version: 3 },
      { artifactId: randomUUID() },
      { canDownload: false },
      { expiresAt: new Date(0).toISOString() },
      { filename: "report.exe" },
    ]) {
      send.mockResolvedValueOnce(reply({ items: [{ ...item, ...replacement }] }));
      const answer = await command(open());
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(answer.data).toBeNull();
    }
    for (const bad of [
      { ...ticket(), url: "https://other.invalid" + ticket().url },
      { ...ticket(), url: ticket().url + "&a=1" },
      { ...ticket(), expiresAt: new Date(0).toISOString() },
      { ...ticket(), expiresAt: item.expiresAt },
    ]) {
      send.mockResolvedValueOnce(reply({ items: [item] })).mockResolvedValueOnce(reply(bad));
      expect((await command(open())).status).toBeGreaterThanOrEqual(400);
    }
    const start = open();
    issue();
    expect((await command(start)).status).toBe(200);
    expect((await command({ op: "read", id: start.id })).status).toBe(403);
    expect((await command(save(start.id))).status).toBe(403);
    expect(chooseSave).not.toHaveBeenCalled();
  });

  it("distinguishes a dismissed dialog from a busy save, allowing an immediate retry", async () => {
    const chosen = Promise.withResolvers<string | undefined>();
    const choose = vi.fn(async (_name: string) => chosen.promise);
    const { command, issue, send } = await setup(choose);
    const first = open();
    const busy = open();
    issue();
    issue();
    expect((await command(first)).status).toBe(200);
    expect((await command(busy)).status).toBe(200);
    const saving = command(save(first.id));
    expect((await command(save(busy.id))).status).toBe(409);
    chosen.resolve(undefined);
    expect(await saving).toEqual({ status: 205, data: null });
    const retry = open();
    issue();
    expect((await command(retry)).status).toBe(200);
    expect(await command(save(retry.id))).toEqual({ status: 205, data: null });
    expect(choose).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(6);
  });

  it.each(["", "R", "Result"])("uses one native save and one authorized original for %j", async (content) => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-file-"));
    const dest = join(dir, "chosen.txt");
    try {
      const choose = vi.fn(async (_name: string): Promise<string | undefined> => dest);
      const { command, send, issue } = await setup(choose);
      const start = open();
      issue(content.length);
      expect(await command(start)).toEqual({
        status: 200,
        data: { type: "application/octet-stream", noStore: true },
      });
      expect(choose).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(2);
      const check = ticket().url.replace("/redeem?", "/validate?");
      send.mockImplementation(async (url, init) => {
        if (url === base + check) return validation();
        if (new Headers(init.headers).has("range")) {
          return original(true, { "content-range": `bytes 0-0/${content.length}` });
        }
        return original(false, { "content-length": String(content.length) }, content);
      });
      expect(await command({ ...save(start.id), expectedBytes: content.length })).toEqual({
        status: 200,
        data: null,
      });
      expect(choose).toHaveBeenCalledExactlyOnceWith(item.filename);
      expect(createHash("sha256").update(readFileSync(dest)).digest("hex")).toBe(
        createHash("sha256").update(content).digest("hex"),
      );
      expect(readdirSync(dir)).toEqual(["chosen.txt"]);
      expect((await command(save(start.id))).status).toBe(403);
      expect(send).toHaveBeenCalledTimes(4);
      expect(send.mock.calls.filter(([url]) => url === base + ticket().url)).toHaveLength(1);
      for (const [index, [url, init]] of send.mock.calls.entries()) {
        expect(init.credentials === "include" && init.redirect === "error" && init.cache === "no-store").toBe(
          true,
        );
        const headers = new Headers(init.headers);
        expect(headers.get("x-ocw-viewer")).toBe(workspaceViewerKey(viewer));
        expect(headers.get("range")).toBeNull();
        expect(url === base + [api, path, ticket().url, check][index]).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a substituted destination after the final authorization check and discards the private draft", async () => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-file-"));
    const destination = join(dir, "selected.txt");
    try {
      const { command, issue, send } = await setup(
        vi.fn(async (_name: string): Promise<string | undefined> => destination),
      );
      const start = open();
      issue();
      expect((await command(start)).status).toBe(200);
      send.mockResolvedValueOnce(original()).mockImplementationOnce(async () => {
        writeFileSync(destination, "Already present", { flag: "wx" });
        return validation();
      });
      expect((await command(save(start.id))).status).toBe(502);
      expect(readFileSync(destination, "utf8")).toBe("Already present");
      expect(readdirSync(dir)).toEqual(["selected.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses even a known transfer handle from a second window without consuming the primary preview", async () => {
    const { transport, command, issue, send } = await setup();
    const child = fixture();
    const second = createWorkspaceTransport({ ...child.setup, attachment: transport.attach()! });
    const event = child.event as unknown as IpcMainInvokeEvent;
    send.mockResolvedValueOnce(Response.json(profile));
    await second.request(event, me);
    const start = open("preview");
    issue();
    expect((await command(start)).status).toBe(200);
    send.mockClear();
    for (const body of [{ op: "read", id: start.id }, save(start.id)])
      expect(
        (await second.request(event, { method: "POST", path: "/workspace/transfer", viewer, body })).status,
      ).toBe(403);
    // Cancellation is idempotent for an unknown ID in this window's private
    // pool. The primary still consumes its original preview in full.
    expect(
      await second.request(event, {
        method: "POST",
        path: "/workspace/transfer",
        viewer,
        body: { op: "cancel", id: start.id },
      }),
    ).toEqual({ status: 200, data: null });
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(derivative());
    expect((await command({ op: "read", id: start.id })).status).toBe(200);
    expect((await command({ op: "read", id: start.id })).data).toEqual({ done: true });
    second.close();
  });

  it("drops the private draft if the link expires while writing the current version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-file-"));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const { command, issue, send } = await setup(
        vi.fn(async (_name: string): Promise<string | undefined> => join(dir, "saved.txt")),
      );
      const start = open();
      issue();
      expect((await command(start)).status).toBe(200);
      send.mockResolvedValueOnce(original()).mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 51_000);
        return validation();
      });
      expect((await command(save(start.id))).status).toBe(403);
      expect(send).toHaveBeenCalledTimes(4);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      clock.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never publishes partial, foreign, stale, cancelled or redirected bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-file-"));
    try {
      const choose = vi.fn(async (_name: string): Promise<string | undefined> => join(dir, "chosen.txt"));
      const { command, send, issue } = await setup(choose);
      for (const change of [{ name: "other.exe" }, { expectedBytes: 7 }, { expectedBytes: undefined }]) {
        const start = open();
        issue();
        await command(start);
        expect((await command({ ...save(start.id), ...change })).status).toBeGreaterThanOrEqual(400);
      }
      expect(choose).not.toHaveBeenCalled();
      const redirected = original();
      Object.defineProperty(redirected, "url", { value: "https://other.invalid/" });
      for (const [first, last] of [
        [redirected],
        [original(false, {}, "short")],
        [original(false, { "content-length": "8" })],
        [original(false, { "content-type": "text/html" })],
        [original(), new Response(null, { status: 404 })],
        [original(), new Response(null, { status: 204 })],
        [
          original(),
          new Response(null, { status: 204, headers: { ...privateHeaders, "content-range": "bytes 0-0/6" } }),
        ],
        [original(), original()],
        [original(), original(true, { "content-range": "bytes 0-0/7" })],
        [original(), original(true, {}, "X")],
      ] as const) {
        const start = open();
        issue();
        expect((await command(start)).status).toBe(200);
        send.mockResolvedValueOnce(first);
        if (last) send.mockResolvedValueOnce(last);
        expect((await command(save(start.id))).status).toBeGreaterThanOrEqual(400);
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["cancel", "navigate", "close"])(
    "drops the download during the native dialog on %s",
    async (action) => {
      const selected = Promise.withResolvers<string | undefined>();
      const dir = mkdtempSync(join(tmpdir(), "desktop-file-"));
      try {
        const f = await setup(vi.fn(async (_name: string) => selected.promise));
        const start = open();
        f.issue();
        expect((await f.command(start)).status).toBe(200);
        const saving = f.command(save(start.id));
        if (action === "cancel") await f.command({ op: "cancel", id: start.id });
        else if (action === "navigate") f.transport.navigate();
        else f.transport.close();
        selected.resolve(join(dir, "chosen.txt"));
        expect((await saving).status).toBe(403);
        expect(readdirSync(dir)).toEqual([]);
        expect(f.send).toHaveBeenCalledTimes(2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("installed personal archive", () => {
  const viewer = workViewer;
  const path = "/api/v1/me/exports/" + randomUUID();
  const ready = {
    id: path.split("/").at(-1),
    categories: ["files"],
    status: "ready",
    cutoff: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 1800000).toISOString(),
    included: 1,
    excluded: [],
    bytes: 6,
    sha256: createHash("sha256").update("sample").digest("hex"),
  };
  const receipt = { receipt: "px1." + "A".repeat(43), expiresAt: new Date(Date.now() + 55000).toISOString() };
  const json = (data: unknown) => Response.json(data, { headers: { "cache-control": "private, no-store" } });
  const zip = (body = "sample", headers: Record<string, string> = {}) =>
    new Response(body, {
      headers: {
        "content-type": "application/zip",
        "cache-control": "no-store, private",
        "content-length": "6",
        "x-content-type-options": "nosniff",
        "content-disposition": 'attachment; filename="personal-data.zip"',
        "accept-ranges": "none",
        ...headers,
      },
    });
  async function setup(chooseSave = vi.fn(async (_name: string): Promise<string | undefined> => undefined)) {
    const f = fixture(chooseSave);
    f.send.mockResolvedValueOnce(Response.json(profile));
    await f.request(me);
    f.send.mockClear();
    const command = (body: unknown) =>
      f.request({ path: "/workspace/transfer", method: "POST", viewer, body });
    const id = randomUUID();
    const start = { op: "open", id, path, method: "GET" };
    const save = { op: "save", id, name: "personal-data.zip", expectedBytes: ready.bytes };
    return { ...f, command, chooseSave, start, save, id };
  }
  it("allows only typed primary account operations and no direct receipt or download request", async () => {
    const { request, send, command, start } = await setup();
    const base = "/api/v1/me/exports";
    const data = { categories: ["files"], idempotencyKey: randomUUID() };
    const post = (path: string, body: unknown) => ({
      method: "POST",
      viewer,
      path,
      body,
      contentType: "application/json",
    });
    const read = (path: string) => ({ method: "GET", viewer, path });
    for (const call of [
      read(base),
      read(base + "/choices?category=files"),
      post(base, data),
      post(path + "/cancel", {}),
    ]) {
      expect(workspaceOperation(call.method, call.path)?.primary).toBe(true);
      expect(WorkspaceRequest.safeParse(call).success).toBe(true);
    }
    for (const call of [
      read(base + "?other=1"),
      read(base + "/choices?category=files&category=tasks"),
      post(base, { ...data, other: true }),
      post(path + "/cancel", { id: ready.id }),
      post(path + "/receipt", {}),
      post(path + "/download", receipt),
      read(path + "/download"),
      read(path),
    ]) {
      expect((await request(call)).status).toBeGreaterThanOrEqual(400);
    }
    for (const suffix of ["/receipt", "/download"]) {
      expect(
        (await command({ ...start, path: path + suffix, method: "POST", body: {} })).status,
      ).toBeGreaterThanOrEqual(400);
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("asks the owner before requesting a single form receipt, writes the checked bytes, and returns no path", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocwe-save-"));
    try {
      const destination = join(root, "chosen.zip");
      const { send, command, start, save, chooseSave } = await setup(vi.fn().mockResolvedValue(destination));
      send
        .mockResolvedValueOnce(json(ready))
        .mockResolvedValueOnce(json(receipt))
        .mockResolvedValueOnce(zip())
        .mockResolvedValueOnce(json({ ...ready, transfer: "completed" }));
      expect(await command(start)).toEqual({ status: 200, data: { type: "application/zip", noStore: true } });
      expect(send).toHaveBeenCalledTimes(1);
      expect(chooseSave).not.toHaveBeenCalled();
      expect(await command(save)).toEqual({ status: 200, data: null });
      expect(chooseSave).toHaveBeenCalledExactlyOnceWith("personal-data.zip");
      expect(chooseSave.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[1]!);
      expect(send.mock.calls.map(([target]) => new URL(target).pathname)).toEqual([
        path,
        path + "/receipt",
        path + "/download",
        path,
      ]);
      const wire = send.mock.calls[2]![1];
      expect(wire.method).toBe("POST");
      expect(wire.redirect).toBe("error");
      expect(wire.credentials).toBe("include");
      expect(wire.cache).toBe("no-store");
      expect(wire.referrerPolicy).toBe("no-referrer");
      expect(wire.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(wire.headers["x-ocw-viewer"]).toBe(workspaceViewerKey(viewer));
      expect(wire.body === "receipt=" + receipt.receipt).toBe(true);
      expect(readFileSync(destination, "utf8")).toBe("sample");
      expect(readdirSync(root)).toEqual(["chosen.zip"]);
      expect((await command(save)).status).toBeGreaterThanOrEqual(400);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("rejects other sessions, stale status, readback, substituted metadata, or dialog cancellation before issuing a receipt", async () => {
    for (const changed of [
      { requiresOriginalSession: true },
      { id: randomUUID() },
      { expiresAt: new Date(0).toISOString() },
      { transfer: "started" },
    ]) {
      const { command, start, send, chooseSave } = await setup();
      send.mockResolvedValueOnce(json({ ...ready, ...changed }));
      expect((await command(start)).status).toBeGreaterThanOrEqual(400);
      expect(chooseSave).not.toHaveBeenCalled();
    }
    for (const bad of [
      { op: "read" },
      { name: "other.zip" },
      { expectedBytes: 7 },
      { expectedBytes: undefined },
      {},
    ]) {
      const { command, start, send, chooseSave, save, id } = await setup();
      send.mockResolvedValueOnce(json(ready));
      expect((await command(start)).status).toBe(200);
      const result = await command("op" in bad ? { id, ...bad } : { ...save, ...bad });
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(chooseSave).toHaveBeenCalledTimes(Object.keys(bad).length ? 0 : 1);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
  it("does not publish a short, altered, redirected, expired or revoked copy or overwrite another file", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocwe-save-"));
    try {
      const destination = join(root, "copy.zip");
      for (const mode of [
        "short",
        "long",
        "changed",
        "location",
        "range",
        "type",
        "disposition",
        "expired",
        "revoked",
        "navigation",
        "exists",
      ]) {
        const { command, send, start, save, transport } = await setup(vi.fn().mockResolvedValue(destination));
        const headers: Record<string, string> = {};
        if (mode === "type") headers["content-type"] = "text/plain";
        if (mode === "location") headers.location = "https://elsewhere.invalid";
        if (mode === "range") headers["content-range"] = "bytes 0-5/6";
        if (mode === "disposition") headers["content-disposition"] = "inline";
        if (mode === "exists") writeFileSync(destination, "already there");
        const data =
          mode === "short" ? "short" : mode === "long" ? "longer!" : mode === "changed" ? "change" : "sample";
        send
          .mockResolvedValueOnce(json(ready))
          .mockResolvedValueOnce(
            json(mode === "expired" ? { ...receipt, expiresAt: new Date(0).toISOString() } : receipt),
          )
          .mockResolvedValueOnce(zip(data, headers))
          .mockImplementationOnce(async () => {
            if (mode === "navigation") transport.navigate();
            return mode === "revoked" ? new Response(null, { status: 404 }) : json(ready);
          });
        expect((await command(start)).status).toBe(200);
        expect((await command(save)).status, mode).toBeGreaterThanOrEqual(400);
        if (mode === "expired") expect(send).toHaveBeenCalledTimes(2);
        if (mode === "exists") expect(readFileSync(destination, "utf8")).toBe("already there");
        expect(readdirSync(root), mode).toEqual(mode === "exists" ? ["copy.zip"] : []);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("generic member operations (ADR-0116)", () => {
  const viewer = {
    userId: profile.user.id,
    organizationId: profile.organization.id,
    sessionId: profile.sessionId,
  };
  const path = "/api/v1/mcp-servers";
  const post = { method: "POST", path, viewer, contentType: "application/json", body: { name: "Docs" } };
  async function signedIn() {
    const harness = fixture();
    harness.send.mockResolvedValueOnce(Response.json(profile));
    expect((await harness.request(me)).status).toBe(200);
    harness.send.mockClear();
    return harness;
  }

  it("forwards one exact request bound to the viewer and returns the API's JSON without a schema", async () => {
    const { request, send } = await signedIn();
    const data = { id: randomUUID(), anything: ["kept", 1, null] };
    send.mockResolvedValueOnce(Response.json(data, { status: 201 }));
    expect(await request(post)).toEqual({ status: 201, data });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      base + path,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(post.body),
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      }),
    );
    const headers = new Headers(send.mock.calls[0]![1].headers);
    expect(headers.get("x-ocw-workspace")).toBe("installed");
    expect(headers.get("x-ocw-client")).toBe("desktop");
    expect(headers.get("x-ocw-viewer")).toBe(workspaceViewerKey(viewer));
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.has("origin")).toBe(false);
    expect(headers.has("x-ocw-confirmation")).toBe(false);
    for (const status of [200, 202]) {
      send.mockResolvedValueOnce(Response.json([1, 2], { status }));
      expect(await request(post)).toEqual({ status, data: [1, 2] });
    }
    send.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await request({ method: "GET", path: "/api/v1/me/sessions", viewer })).toEqual({
      status: 200,
      data: null,
    });
  });

  it("answers 204 without reading a body", async () => {
    const { request, send } = await signedIn();
    const cancel = vi.fn(async () => {});
    const body = { cancel } as unknown as ReadableStream;
    send.mockResolvedValueOnce({
      status: 204,
      ok: true,
      redirected: false,
      url: `${base}${path}/${randomUUID()}`.replace(/.*/, ""),
      headers: new Headers(),
      body,
    } as unknown as Response);
    expect(await request({ method: "DELETE", path: `${path}/${randomUUID()}`, viewer })).toEqual({
      status: 204,
      data: null,
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("forwards the API's standard error fields and nothing else", async () => {
    const { request, send } = await signedIn();
    const denialId = randomUUID();
    send.mockResolvedValueOnce(
      Response.json(
        {
          error: { code: "forbidden", message: "Not allowed.", details: { id: 1 }, denialId, secret: "x" },
          more: 1,
        },
        { status: 403 },
      ),
    );
    expect(await request(post)).toEqual({
      status: 403,
      data: { error: { code: "forbidden", message: "Not allowed.", details: { id: 1 }, denialId } },
    });
    send.mockResolvedValueOnce(
      Response.json({ error: { code: "x", message: "y", denialId: 5 } }, { status: 409 }),
    );
    expect(await request(post)).toEqual({ status: 409, data: { error: { code: "x", message: "y" } } });
    send.mockResolvedValueOnce(
      new Response("<html>", { status: 500, headers: { "content-type": "text/html" } }),
    );
    expect(await request(post)).toEqual({ status: 500, data: null });
    // A proxy without an API behind it says 404 in plain text. The API says it in JSON.
    send.mockResolvedValueOnce(
      new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } }),
    );
    expect(await request(post)).toEqual({ status: 502, data: null });
    send.mockResolvedValueOnce(Response.json({ message: "loose" }, { status: 400 }));
    expect(await request(post)).toEqual({ status: 400, data: null });
    send.mockResolvedValueOnce(
      Response.json({ error: { code: "big", message: "x".repeat(20_000) } }, { status: 422 }),
    );
    expect(await request(post)).toEqual({ status: 422, data: null });
    // Typed ordinary member reads forward errors too.
    send.mockResolvedValueOnce(
      Response.json({ error: { code: "not_found", message: "Gone." } }, { status: 404 }),
    );
    expect(await request({ method: "GET", path: "/api/v1/connectors", viewer })).toEqual({
      status: 404,
      data: { error: { code: "not_found", message: "Gone." } },
    });
    // A redirect or another response URL is never forwarded.
    for (const changes of [{ redirected: true }, { url: `${base}/api/v1/other` }]) {
      const res = Response.json({ ok: true });
      Object.defineProperties(
        res,
        Object.fromEntries(Object.entries(changes).map(([k, value]) => [k, { value }])),
      );
      send.mockResolvedValueOnce(res);
      expect(await request(post)).toEqual({ status: 502, data: null });
    }
  });

  it("keeps primary operations on null error bodies", async () => {
    const { request, send } = await signedIn();
    const target = `/api/v1/work-sessions/${randomUUID()}`;
    send.mockResolvedValueOnce(
      Response.json({ error: { code: "forbidden", message: "No." } }, { status: 403 }),
    );
    const reply = await request({
      method: "PATCH",
      path: target,
      viewer,
      contentType: "application/json",
      body: { title: "Name" },
    });
    expect(reply.data).toBeNull();
  });

  it("gives generic calls the API's own route budget, keeps 15 s for typed calls, and still cancels on lease end", async () => {
    const { request, send, transport } = await signedIn();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      // A slow member route (meeting minutes: a 30 s transcript read, then a 60 s model call) must not be cut at 15 s.
      send.mockResolvedValueOnce(Response.json({ ok: true }));
      expect((await request({ ...post, path: "/api/v1/me/meetings/minutes" })).status).toBe(200);
      expect(timeout).toHaveBeenLastCalledWith(GENERIC_TIMEOUT_MS);
      expect(GENERIC_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
      send.mockResolvedValueOnce(Response.json(profile));
      expect((await request(me)).status).toBe(200);
      expect(timeout).toHaveBeenLastCalledWith(15000);
      // A pending generic call ends with the lease.
      const started = Promise.withResolvers<AbortSignal>();
      send.mockImplementationOnce((_url: string, init: RequestInit) => {
        started.resolve(init.signal!);
        // Like fetch, the call rejects once its signal aborts.
        return new Promise<Response>((_resolve, reject) =>
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
        );
      });
      const pending = request(post);
      const signal = await started.promise;
      transport.navigate();
      expect(signal.aborted).toBe(true);
      expect((await pending).status).not.toBe(200);
    } finally {
      timeout.mockRestore();
    }
  });

  it("bounds generic bodies and replies at 2 MiB", async () => {
    const { request, send } = await signedIn();
    const big = { text: "x".repeat(2 * 1024 * 1024) };
    expect(await request({ ...post, body: big })).toEqual({ status: 400, data: null });
    expect(send).not.toHaveBeenCalled();
    const near = { text: "x".repeat(1024 * 1024) };
    send.mockResolvedValueOnce(Response.json({ ok: true }));
    expect((await request({ ...post, body: near })).status).toBe(200);
    send.mockResolvedValueOnce(Response.json({ text: "y".repeat(2 * 1024 * 1024) }));
    expect(await request(post)).toEqual({ status: 502, data: null });
  });

  it("refuses denylisted, malformed, normalized and foreign-viewer paths without a fetch", async () => {
    const { request, send } = await signedIn();
    for (const bad of [
      { ...post, path: "/api/v1/devices/pairings/approve" },
      { ...post, path: "/api/v1/runtime/version" },
      { ...post, path: "/api/v1/hooks/abc" },
      { ...post, path: `${path}/../me` },
      { ...post, path: `${path}/%2e%2e/me` },
      { ...post, path: `${path}/a%5cb` },
      { ...post, path: `${path}//x` },
      { ...post, path: `${path}?a=1&a=2` },
      { ...post, contentType: "application/octet-stream", body: new Uint8Array(3) },
      { ...post, viewer: undefined },
      { ...post, headers: { cookie: "x" } },
    ])
      expect((await request(bad)).status, bad.path).toBe(400);
    expect((await request({ ...post, viewer: { ...viewer, userId: randomUUID() } })).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("fetches every grammar-valid path exactly as given", async () => {
    const { request, send } = await signedIn();
    for (const target of [`${path}/a:b@c`, `${path}/caf%C3%A9`, `${path}/a%7e`, `${path}/x~y.z`]) {
      send.mockClear();
      send.mockResolvedValueOnce(Response.json({ ok: true }));
      expect((await request({ ...post, path: target })).status, target).toBe(200);
      expect(send).toHaveBeenCalledExactlyOnceWith(base + target, expect.anything());
    }
  });

  it("sends the one-use confirmation only when given", async () => {
    const { request, send } = await signedIn();
    const proof = "B".repeat(43);
    send.mockResolvedValueOnce(Response.json({ ok: true }));
    expect((await request({ ...post, confirmation: proof })).status).toBe(200);
    expect(new Headers(send.mock.calls[0]![1].headers).get("x-ocw-confirmation")).toBe(proof);
    expect((await request({ ...post, confirmation: "short" })).status).toBe(400);
  });

  it("never sends a raw upload as an ordinary request", async () => {
    const { request, send } = await signedIn();
    const call = {
      method: "POST",
      path: "/api/v1/me/dictation?durationMs=1000",
      viewer,
      contentType: "audio/webm",
      body: new Uint8Array(32),
    };
    expect((await request(call)).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("installed sign-in across restarts (ADR-0138)", () => {
  const viewer = {
    sessionId: profile.sessionId,
    userId: profile.user.id,
    organizationId: profile.organization.id,
  };
  const expires = (Math.floor(Date.now() / 1000) + 7 * 86400) * 1000;
  const stored: StoredWorkspaceSession = {
    api: base,
    name: "ocw.session_token",
    value: "restored.value-1",
    expires,
  };
  function persistence(saved: StoredWorkspaceSession | null = stored) {
    return {
      load: vi.fn(async (_api: string): Promise<StoredWorkspaceSession | null> => saved),
      save: vi.fn(async (_cookie: StoredWorkspaceSession) => {}),
      clear: vi.fn(async () => {}),
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const persistent = cookie({ value: "persistent.value-2", expirationDate: expires / 1000 });

  it("restores the stored host-only cookie into a fresh main jar before its first request", async () => {
    const persist = persistence();
    const { request, send, jars, transport } = fixture(undefined, undefined, { persist });
    send.mockImplementation(async () => Response.json(profile));
    expect((await request(me)).status).toBe(200);
    expect(persist.load).toHaveBeenCalledExactlyOnceWith(base);
    const jar = jars[0]!;
    expect(jar.cookies.set).toHaveBeenCalledExactlyOnceWith({
      url: base,
      name: stored.name,
      value: stored.value,
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      path: "/",
      expirationDate: stored.expires / 1000,
    });
    expect(jar.cookies.set.mock.calls[0]?.[0]).not.toHaveProperty("domain");
    expect(jar.cookies.set.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[0]!);
    expect((await request(me)).status).toBe(200);
    expect(persist.load).toHaveBeenCalledOnce();
    transport.close();
  });

  it("restores the __Secure- cookie with Secure on an HTTPS server", async () => {
    const server = "https://example.test";
    const secure: StoredWorkspaceSession = { ...stored, api: server, name: "__Secure-ocw.session_token" };
    const persist = persistence(secure);
    const { setup, event, send, jars } = fixture();
    const transport = createWorkspaceTransport({ ...setup, server, persist });
    send.mockResolvedValueOnce(Response.json(profile));
    expect((await transport.request(event as unknown as IpcMainInvokeEvent, me)).status).toBe(200);
    expect(persist.load).toHaveBeenCalledExactlyOnceWith(server);
    expect(jars[0]?.cookies.set).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: server, name: "__Secure-ocw.session_token", secure: true }),
    );
    transport.close();
  });

  it("saves a persistent, strictly checked cookie once /me confirms the member", async () => {
    const persist = persistence(null);
    const { request, send, readCookie, transport } = fixture(undefined, undefined, { persist });
    readCookie.mockResolvedValue([persistent]);
    send.mockImplementation(async () => Response.json(profile));
    expect((await request(me)).status).toBe(200);
    await vi.waitFor(() => expect(persist.save).toHaveBeenCalledOnce());
    expect(persist.save).toHaveBeenCalledWith({
      api: base,
      name: persistent.name,
      value: persistent.value,
      expires,
    });
    expect(readCookie).toHaveBeenCalledWith({
      url: `${base}/api/v1/me`,
      name: persistent.name,
      httpOnly: true,
    });
    expect((await request(me)).status).toBe(200);
    await settle();
    expect(persist.save).toHaveBeenCalledOnce();
    transport.close();
  });

  it("never saves while the main window is no longer live, as during an unpair", async () => {
    const persist = persistence(null);
    const { setup, event, send, readCookie } = fixture();
    let alive = true;
    const transport = createWorkspaceTransport({ ...setup, persist, live: () => alive });
    send.mockImplementation(async () => Response.json(profile));
    readCookie.mockImplementation(async () => {
      // The reset starts after /me answered and before the cookie read settles.
      alive = false;
      return [persistent];
    });
    expect((await transport.request(event as unknown as IpcMainInvokeEvent, me)).status).toBe(200);
    await settle();
    expect(readCookie).toHaveBeenCalled();
    expect(persist.save).not.toHaveBeenCalled();
    transport.close();
  });

  it.each([
    ["a session-only cookie", cookie()],
    ["a cookie that fails the strict checks", cookie({ expirationDate: expires / 1000, hostOnly: false })],
    ["an unsafe value", cookie({ expirationDate: expires / 1000, value: "a;b" })],
  ])("never saves %s", async (_label, jarCookie) => {
    const persist = persistence(null);
    const { request, send, readCookie, transport } = fixture(undefined, undefined, { persist });
    readCookie.mockResolvedValue([jarCookie]);
    send.mockImplementation(async () => Response.json(profile));
    expect((await request(me)).status).toBe(200);
    await settle();
    expect(readCookie).toHaveBeenCalled();
    expect(persist.save).not.toHaveBeenCalled();
    transport.close();
  });

  it("clears the stored sign-in when a sign-out starts, before its fetch", async () => {
    const persist = persistence();
    const { request, send, transport } = fixture(undefined, undefined, { persist });
    send.mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(Response.json({}));
    expect((await request(me)).status).toBe(200);
    expect(persist.clear).not.toHaveBeenCalled();
    expect((await request(signOut)).status).toBe(200);
    expect(persist.clear).toHaveBeenCalledOnce();
    expect(persist.clear.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[1]!);
    transport.close();
  });

  it("clears on a /me 401 of a restorable jar and on a primary-operation 401", async () => {
    const persist = persistence();
    const first = fixture(undefined, undefined, { persist });
    first.send.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await first.request(me)).status).toBe(401);
    expect(persist.clear).toHaveBeenCalledOnce();
    first.transport.close();

    const primary = persistence();
    const second = fixture(undefined, undefined, { persist: primary });
    second.send
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await second.request(me)).status).toBe(200);
    expect(workspaceOperation("GET", "/api/v1/me/exports")?.primary).toBe(true);
    expect((await second.request({ method: "GET", path: "/api/v1/me/exports", viewer })).status).toBe(401);
    expect(primary.clear).toHaveBeenCalledOnce();
    second.transport.close();
  });

  it("clears when /me reports another member", async () => {
    const persist = persistence();
    const { request, send, transport } = fixture(undefined, undefined, { persist });
    const other = { ...profile, sessionId: randomUUID(), user: { ...profile.user, id: randomUUID() } };
    send.mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(Response.json(other));
    expect((await request(me)).status).toBe(200);
    expect(persist.clear).not.toHaveBeenCalled();
    expect((await request(me)).status).toBe(200);
    expect(persist.clear).toHaveBeenCalled();
    transport.close();
  });

  it("clears on a sign-in or join attempt and never restores into its fresh jar", async () => {
    for (const attempt of ["sign-in", "join"]) {
      const persist = persistence();
      const { request, send, jars, transport } = fixture(undefined, undefined, { persist });
      const call =
        attempt === "sign-in"
          ? signIn
          : {
              method: "POST",
              path: `/api/v1/invitations/${randomUUID()}/accept`,
              contentType: "application/json",
              body: { name: "Workspace member", password: randomUUID() },
            };
      send.mockResolvedValueOnce(
        attempt === "sign-in" ? Response.json({}) : Response.json({ ...profile, token: randomUUID() }),
      );
      expect((await request(call)).status).toBe(200);
      expect(persist.clear).toHaveBeenCalledOnce();
      expect(persist.load).not.toHaveBeenCalled();
      if (attempt === "sign-in") {
        send.mockResolvedValueOnce(Response.json(profile));
        expect((await request(me)).status).toBe(200);
        expect(persist.load).not.toHaveBeenCalled();
      }
      for (const jar of jars) expect(jar.cookies.set).not.toHaveBeenCalled();
      transport.close();
    }
  });

  it("never restores into an invitation or password-reset jar, and its /me 401 keeps the stored sign-in", async () => {
    for (const call of [
      { method: "GET", path: `/api/v1/invitations/${randomUUID()}` },
      {
        method: "POST",
        path: "/api/v1/password-reset/request",
        contentType: "application/json",
        body: { email: signIn.body.email },
      },
    ]) {
      const persist = persistence();
      const { request, send, jars, transport } = fixture(undefined, undefined, { persist });
      send
        .mockResolvedValueOnce(
          call.method === "GET" ? new Response(null, { status: 404 }) : Response.json({ ok: true }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 401 }));
      expect((await request(call)).status).not.toBe(403);
      expect((await request(me)).status).toBe(401);
      expect(persist.load).not.toHaveBeenCalled();
      expect(persist.clear).not.toHaveBeenCalled();
      for (const jar of jars) expect(jar.cookies.set).not.toHaveBeenCalled();
      transport.close();
    }
  });

  it("never loads, saves or clears from an attachment, even when persist is configured", async () => {
    const mainPersist = persistence(null);
    const main = fixture(undefined, undefined, { persist: mainPersist });
    main.send.mockResolvedValueOnce(Response.json(profile));
    expect((await main.request(me)).status).toBe(200);
    const childPersist = persistence();
    const child = fixture(undefined, undefined, { persist: childPersist });
    child.readCookie.mockResolvedValue([persistent]);
    const detached = createWorkspaceTransport({ ...child.setup, attachment: main.transport.attach()! });
    const event = child.event as unknown as IpcMainInvokeEvent;
    main.send.mockResolvedValueOnce(Response.json(profile));
    expect((await detached.request(event, me)).status).toBe(200);
    main.send.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await detached.request(event, me);
    await settle();
    expect(childPersist.load).not.toHaveBeenCalled();
    expect(childPersist.save).not.toHaveBeenCalled();
    expect(childPersist.clear).not.toHaveBeenCalled();
    detached.close();
    main.transport.close();
  });

  it("keeps the stored sign-in across navigation and window close", async () => {
    const persist = persistence(null);
    const { request, send, readCookie, transport } = fixture(undefined, undefined, { persist });
    readCookie.mockResolvedValue([persistent]);
    send.mockImplementation(async () => Response.json(profile));
    expect((await request(me)).status).toBe(200);
    await vi.waitFor(() => expect(persist.save).toHaveBeenCalledOnce());
    transport.navigate();
    expect((await request(me)).status).toBe(200);
    transport.close();
    await settle();
    expect(persist.clear).not.toHaveBeenCalled();
  });

  it("drops a restore that completes after a sign-in retired its jar", async () => {
    const pending = Promise.withResolvers<StoredWorkspaceSession | null>();
    const persist = persistence();
    persist.load.mockReturnValueOnce(pending.promise);
    const { request, send, jars, transport } = fixture(undefined, undefined, { persist });
    const first = request(me);
    await vi.waitFor(() => expect(persist.load).toHaveBeenCalledOnce());
    const stale = jars[0]!;
    send.mockResolvedValueOnce(Response.json({}));
    expect((await request(signIn)).status).toBe(200);
    const fresh = jars.at(-1)!;
    expect(fresh).not.toBe(stale);
    pending.resolve(stored);
    expect(await first).toEqual({ status: 403, data: null });
    if (stale.cookies.set.mock.calls.length)
      expect(stale.cookies.remove).toHaveBeenCalledWith(base, stored.name);
    expect(fresh.cookies.set).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    transport.close();
  });

  it("removes a cookie set into a jar that was retired while setting it", async () => {
    const persist = persistence();
    const { request, jars, transport } = fixture(undefined, undefined, { persist });
    const setting = Promise.withResolvers<void>();
    const first = request(me);
    expect(jars).toHaveLength(1);
    const jar = jars[0]!;
    jar.cookies.set.mockReturnValueOnce(setting.promise);
    await vi.waitFor(() => expect(jar.cookies.set).toHaveBeenCalledOnce());
    transport.close();
    setting.resolve();
    expect(await first).toEqual({ status: 403, data: null });
    expect(jar.cookies.remove).toHaveBeenCalledExactlyOnceWith(base, stored.name);
  });

  it("never saves a cookie read that resolves after a sign-out started", async () => {
    const persist = persistence(null);
    const { request, send, readCookie, transport } = fixture(undefined, undefined, { persist });
    const reading = Promise.withResolvers<Electron.Cookie[]>();
    const leaving = Promise.withResolvers<Response>();
    readCookie.mockReturnValueOnce(reading.promise);
    send.mockResolvedValueOnce(Response.json(profile)).mockReturnValueOnce(leaving.promise);
    expect((await request(me)).status).toBe(200);
    await vi.waitFor(() => expect(readCookie).toHaveBeenCalledOnce());
    const out = request(signOut);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(persist.clear).toHaveBeenCalledOnce();
    // The jar is still current while the sign-out is in flight; only the forget epoch fences this save.
    reading.resolve([persistent]);
    await settle();
    expect(persist.save).not.toHaveBeenCalled();
    leaving.resolve(Response.json({}));
    expect((await out).status).toBe(200);
    await settle();
    expect(persist.save).not.toHaveBeenCalled();
    transport.close();
  });

  it("still sends /me with an empty jar when the stored sign-in cannot be loaded or set", async () => {
    for (const failure of ["load", "set"]) {
      const persist = persistence();
      if (failure === "load") persist.load.mockRejectedValueOnce(new Error("unavailable"));
      const { request, send, jars, transport, setup } = fixture(undefined, undefined, { persist });
      const network = setup.network;
      setup.network = () => {
        const jar = network();
        if (failure === "set")
          (jar as unknown as ReturnType<typeof session>).cookies.set.mockRejectedValueOnce(
            new Error("denied"),
          );
        return jar;
      };
      send.mockResolvedValueOnce(new Response(null, { status: 401 }));
      expect((await request(me)).status).toBe(401);
      expect(send).toHaveBeenCalledOnce();
      expect(jars).toHaveLength(1);
      transport.close();
    }
  });

  it("restores before the realtime identity check opens a socket", async () => {
    const persist = persistence();
    const { transport, event, send, jars, connect, readCookie } = fixture(undefined, undefined, { persist });
    connect.mockReturnValue({ protocol: "ocw.v1", readyState: 1, send: vi.fn(), close: vi.fn() });
    readCookie.mockResolvedValue([cookie({ value: stored.value })]);
    send.mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(Response.json({ token: "x" }));
    await transport.socket(event as unknown as IpcMainInvokeEvent, { op: "open", id: randomUUID(), viewer });
    expect(persist.load).toHaveBeenCalledOnce();
    expect(jars[0]?.cookies.set).toHaveBeenCalledOnce();
    expect(jars[0]!.cookies.set.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[0]!);
    transport.close();
  });
});
