import { randomUUID } from "node:crypto";
import {
  EventTypes,
  WORK_SESSION_GRAINS as G,
  type SessionFileSelection,
  SessionFilesQueryFrame,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { deviceBarrier, grantSessionActions, workSessionCore } from "../../testing-work-session-core";
import { grantWorkHost, invite, settled, shareDevice } from "../../testing-workzone";
import { snapshotStack } from "../local-folders/testing-snapshot";

const route = (id: string) => `/api/v1/work-sessions/${id}`;
const lookup = (client: TestClient, id: string, body: unknown) =>
  client.request("POST", `${route(id)}/files/lookup`, body);
const name = "docs/Design 文.md";
const identity = "a".repeat(43);
const search = (checkoutGeneration: string) => ({ kind: "search", checkoutGeneration, prefix: "docs/" });
const validate = (checkoutGeneration: string, handle: string) => ({
  kind: "validate",
  checkoutGeneration,
  handle,
});
const selection = (): SessionFileSelection => ({
  path: name,
  identity,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
type HttpResult = Awaited<ReturnType<TestClient["request"]>>;
function refused(res: HttpResult, generation: string) {
  expect(res.status).toBe(404);
  expect(res.headers.get("cache-control")).toContain("no-store");
  for (const privateText of [
    name,
    "docs/",
    identity,
    generation,
    "checkoutGeneration",
    "handle",
    "truncated",
    "files",
    "count",
  ])
    expect(JSON.stringify(res.body)).not.toContain(privateText);
}
describe("current registered checkout", () => {
  let stack: TestStack;
  let su: pg.Client;
  let admin: TestClient;
  let group: Awaited<ReturnType<typeof workSessionCore>>;
  let peer: FakeDevice;
  let sessionId: string;
  let generation = randomUUID();
  let requester: TestClient;
  let reader: TestClient;
  let readRule: string;
  const detail = async (client: TestClient) => {
    const response = await client.request("GET", route(sessionId));
    expect(response.status).toBe(200);
    const { fileAccess, ...shared } = response.body!;
    if (fileAccess) expect(response.headers.get("cache-control")).toContain("no-store");
    expect(JSON.stringify(shared)).not.toContain(generation);
    expect(JSON.stringify(shared)).not.toContain("checkoutGeneration");
    return { fileAccess, shared };
  };
  const read = (client = requester) => lookup(client, sessionId, search(generation));
  const next = async () =>
    SessionFilesQueryFrame.parse(await peer.next((f) => f.type === "session.files.query"));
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
  async function list(client = requester) {
    const pending = read(client);
    const frame = await next();
    expect(frame).toMatchObject({
      sessionId,
      checkoutGeneration: generation,
      query: { kind: "search", prefix: "docs/" },
    });
    const file = selection();
    respond(frame, file);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.body).toEqual({
      files: [{ path: name, expiresAt: file.expiresAt, handle: expect.stringMatching(/^[A-Za-z0-9_-]+$/) }],
      truncated: false,
    });
    const body = JSON.stringify(response.body);
    for (const hidden of [identity, generation, "checkoutGeneration", group.deviceId, group.projectId])
      expect(body).not.toContain(hidden);
    return { file, handle: (response.body!.files as { handle: string }[])[0]!.handle };
  }
  async function connect(alive: boolean, proof: boolean, offer: "both" | "search" | "none" = "both") {
    const before = peer;
    peer = await FakeDevice.openPaired(stack.baseUrl, group.token);
    peer.send({
      type: "hello",
      protocolVersion: 1,
      checkout: 1,
      resume: 1,
      eventReceipts: 1,
      ...(offer !== "none" ? { sessionFiles: 1 } : {}),
      ...(offer === "both" ? { promptFileRefs: 1 } : {}),
      device: { name: "File host", platform: "linux" },
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    });
    const welcome = await peer.next((f) => f.type === "welcome");
    expect(welcome.sessionFiles).toBe(offer === "none" ? undefined : 1);
    expect(welcome.promptFileRefs).toBe(offer === "both" ? 1 : undefined);
    peer.send({
      type: "resume",
      sessions: alive ? [sessionId] : [],
      ...(proof ? { checkouts: [{ sessionId, checkoutGeneration: generation }] } : {}),
    });
    expect(await peer.next((f) => f.type === "resume.ack" || f.type === "error")).toMatchObject({
      type: "resume.ack",
    });
    await deviceBarrier(peer);
    await before?.close();
    await settled(stack, group.organizationId);
  }

  beforeAll(async () => {
    stack = await startTestStack();
    su = new pg.Client({ connectionString: stack.db.superuserUrl });
    await su.connect();
    admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Admin",
      email: "admin-files@example.test",
      password: "disposable-fixture-password",
      orgName: "Host files",
    });
    expect(setup.status).toBe(200);
    const host = await invite(stack, admin, "file-host@example.test", "File host", "developer");
    group = await workSessionCore(stack, admin, su, host.client);
    peer = group.device;
    requester = group.requester.client;
    reader = group.teammate.client;
    await connect(false, false);
    await shareDevice(host.client, group.deviceId, group.requester.userId, "acceptEdits");
    await grantWorkHost(stack, host.client, {
      deviceId: group.deviceId,
      projectId: group.projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
    await grantSessionActions(admin, group.requester.userId, [G.PROMPT, G.FILES_VIEW], group.unitId);
    await grantSessionActions(admin, group.host.userId, [G.FILES_VIEW], group.unitId);
    readRule = (await grantSessionActions(admin, group.teammate.userId, [G.FILES_VIEW], group.unitId)).get(
      G.FILES_VIEW,
    )!;
    for (const [subjectId, permission] of [
      [group.requester.userId, G.FILES_REQUEST],
      [group.teammate.userId, G.PROMPT],
    ]) {
      const deny = await admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId,
        permission,
        effect: "deny",
        scopeUnitId: group.unitId,
      });
      expect(deny.status).toBe(200);
    }
    const created = await requester.request("POST", "/api/v1/work-sessions", {
      projectId: group.projectId,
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
        checkoutGeneration: generation,
      },
      1,
    );
    peer.event(sessionId, { type: "session.state", status: "idle" }, 2);
    await deviceBarrier(peer);
    await settled(stack, group.organizationId);
  }, 180_000);

  afterAll(async () => {
    await peer?.close();
    await su?.end();
    await stack?.stop();
  });

  it("projects independent rights only in private detail, then validates exactly one opaque handle", async () => {
    expect((await detail(requester)).fileAccess).toEqual({
      checkoutGeneration: generation,
      sessionFiles: true,
      promptFileRefs: true,
    });
    expect((await detail(reader)).fileAccess).toEqual({
      checkoutGeneration: generation,
      sessionFiles: true,
      promptFileRefs: false,
    });
    expect((await detail(group.sponsor.client)).fileAccess).toBeUndefined();
    for (const path of ["/api/v1/work-sessions", `${route(sessionId)}/transcript`]) {
      const result = await requester.request("GET", path);
      expect(result.status).toBe(200);
      expect(JSON.stringify(result.body)).not.toContain(generation);
      expect(JSON.stringify(result.body)).not.toContain("fileAccess");
    }
    const { file, handle } = await list();
    const request = validate(generation, handle);
    refused(await lookup(reader, sessionId, request), generation);
    refused(
      await lookup(requester, sessionId, {
        ...request,
        handle: `${handle[0] === "a" ? "b" : "a"}${handle.slice(1)}`,
      }),
      generation,
    );
    refused(await lookup(requester, randomUUID(), request), generation);
    refused(await lookup(group.outsider.client, sessionId, request), generation);
    refused(await read(group.denied.client), generation);
    expect(peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
    const pending = lookup(requester, sessionId, request);
    const query = await next();
    expect(query.query).toEqual({ kind: "validate", selection: file });
    respond(query, { ...file, path: "docs/renamed.md" });
    respond(query, { ...file, identity: "b".repeat(43) });
    respond(query, file);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      files: [{ path: name, handle, expiresAt: file.expiresAt }],
      truncated: false,
    });
    const rename = lookup(requester, sessionId, request);
    respond(await next(), null);
    refused(await rename, generation);
    const audit = (
      await su.query(
        "select actor_id,device_id,session_id,result,metadata from app.audit_events where organization_id=$1 and action='work_session.files_lookup' and session_id=$2",
        [group.organizationId, sessionId],
      )
    ).rows;
    expect(audit).toEqual(
      expect.arrayContaining(
        ["success", "denied"].map((result) =>
          expect.objectContaining({
            actor_id: group.requester.userId,
            device_id: group.deviceId,
            session_id: sessionId,
            result,
            metadata: {},
          }),
        ),
      ),
    );
    for (const privateText of [name, "docs/", identity, generation, handle])
      expect(JSON.stringify(audit)).not.toContain(privateText);
  }, 30_000);

  it("refuses injected proof and traversal before relay and checks FILES_VIEW again after the wait", async () => {
    for (const body of [
      { ...search(generation), deviceId: group.deviceId },
      { ...search(generation), prefix: "../private" },
      { ...search(generation), prefix: "text".repeat(80) },
      { kind: "validate", checkoutGeneration: generation, path: name },
      { ...search(generation), kind: "editorOpen" },
    ]) {
      const response = await lookup(requester, sessionId, body);
      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).not.toContain(generation);
      expect(JSON.stringify(response.body)).not.toContain(name);
    }
    expect(peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
    expect((await detail(reader)).fileAccess).toBeTruthy();
    const pending = read(reader);
    const request = await next();
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${readRule}`)).status).toBe(200);
    respond(request, selection());
    refused(await pending, generation);
    expect((await detail(reader)).fileAccess).toBeUndefined();
    refused(await read(reader), generation);
    expect(peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
    readRule = (await grantSessionActions(admin, group.teammate.userId, [G.FILES_VIEW], group.unitId)).get(
      G.FILES_VIEW,
    )!;
  }, 30_000);

  it("limits expanded encrypted results, request bytes and authorized request rate", async () => {
    const huge = await lookup(requester, sessionId, { ...search(generation), prefix: "z".repeat(8200) });
    expect(huge.status).toBe(413);
    expect(huge.headers.get("cache-control")).toContain("no-store");
    expect(JSON.stringify(huge.body)).not.toContain(generation);
    const pending = read();
    const { requestId, checkoutGeneration, deadline } = await next();
    const files = Array.from({ length: 20 }, (_, i) => ({
      ...selection(),
      path: `docs/${"x".repeat(240)}/${"a".repeat(240)}/${"b".repeat(240)}/${"z".repeat(200)}${i}.md`,
    }));
    peer.send({
      type: "session.files.result",
      sessionId,
      requestId,
      checkoutGeneration,
      deadline,
      result: { ok: true, files, truncated: false },
    });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body!.truncated).toBe(true);
    const returned = response.body!.files as { path: string }[];
    expect(returned.length).toBeGreaterThan(0);
    expect(returned.length).toBeLessThan(20);
    expect(returned.map((file) => file.path)).toEqual(
      files.slice(0, returned.length).map((file) => file.path),
    );
    expect(Buffer.byteLength(JSON.stringify(response.body))).toBeLessThanOrEqual(32768);
    expect(JSON.stringify(response.body)).not.toContain(generation);
    const limited = group.sponsor.client;
    for (let i = 0; i < stack.built.core.env.OCW_SEARCH_RATE_LIMIT_PER_MINUTE; i++)
      refused(await read(limited), generation);
    const excess = await read(limited);
    expect(excess.status).toBe(429);
    expect(JSON.stringify(excess.body)).not.toContain(generation);
    expect(peer.frames.filter((frame) => frame.type === "session.files.query")).toEqual([]);
  }, 30_000);

  it("withdraws the projection on downgrade and invalidates only live readers on replacement", async () => {
    expect((await detail(requester)).fileAccess).toBeTruthy();
    const previous = generation;
    const { handle } = await list();
    const updates = vi.spyOn(stack.built.core.realtime, "publishEphemeral");
    try {
      await connect(true, false);
      expect((await detail(requester)).fileAccess).toBeUndefined();
      refused(await read(), generation);
      await connect(true, false, "none");
      expect((await detail(requester)).fileAccess).toBeUndefined();
      await connect(true, true, "search");
      expect((await detail(requester)).fileAccess).toEqual({
        checkoutGeneration: generation,
        sessionFiles: true,
        promptFileRefs: false,
      });
      refused(await lookup(requester, sessionId, validate(generation, handle)), generation);
      const current = await list();
      generation = randomUUID();
      await connect(true, true);
      expect((await detail(requester)).fileAccess).toEqual({
        checkoutGeneration: generation,
        sessionFiles: true,
        promptFileRefs: true,
      });
      refused(await lookup(requester, sessionId, search(previous)), previous);
      refused(await lookup(requester, sessionId, validate(generation, current.handle)), generation);
      expect(peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
      const changed = updates.mock.calls.filter(([, type]) => type === EventTypes.workSessionAccessChanged);
      expect(changed).toContainEqual([
        `user:${group.requester.userId}`,
        EventTypes.workSessionAccessChanged,
        { sessionId },
      ]);
      for (const [topic, , data] of changed) {
        expect(topic.startsWith("user:")).toBe(true);
        expect(topic).not.toBe(`user:${group.denied.userId}`);
        expect(data).toEqual({ sessionId });
      }
      for (const hidden of [generation, previous, name, handle])
        expect(JSON.stringify(updates.mock.calls)).not.toContain(hidden);
      const [evidence] = (
        await su.query("select checkout_admission from app.work_sessions where id=$1", [sessionId])
      ).rows;
      expect(evidence.checkout_admission).toEqual({ kind: "commit", baseSha: "a".repeat(40) });
    } finally {
      updates.mockRestore();
    }
  }, 30_000);

  it("excludes scratch, removed repositories and offline hosts even with a current generation", async () => {
    expect((await detail(requester)).fileAccess).toBeTruthy();
    const { projectId } = group;
    const [source] = (await su.query("select git,created_by from app.projects where id=$1", [projectId]))
      .rows;
    try {
      await su.query(
        "update app.projects set kind='scratch',git=false,created_by=$1,expires_at=now()+interval '1 day' where id=$2",
        [group.requester.userId, projectId],
      );
      const ownerDetail = await detail(requester);
      expect(ownerDetail.shared.session).toHaveProperty("scratch");
      expect(ownerDetail.fileAccess).toBeUndefined();
      refused(await read(), generation);
      refused(await read(reader), generation);
      await su.query(
        "update app.projects set kind='folder',git=$1,created_by=$2,expires_at=null,removed_at=now() where id=$3",
        [source.git, source.created_by, projectId],
      );
      refused(await read(), generation);
    } finally {
      await su.query(
        "update app.projects set kind='folder',git=$1,created_by=$2,expires_at=null,removed_at=null where id=$3",
        [source.git, source.created_by, projectId],
      );
    }
    expect(peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
    await peer.close();
    await eventually(async () => !(await detail(requester)).fileAccess);
    refused(await read(), generation);
    await connect(true, true);
    expect((await detail(requester)).fileAccess).toBeTruthy();
  }, 30_000);

  it("keeps a hidden project private even from a device owner who reads the session", async () => {
    const { host, unitId } = group;
    expect((await detail(host.client)).fileAccess).toBeTruthy();
    expect((await admin.request("DELETE", `/api/v1/units/${unitId}/members/${host.userId}`)).status).toBe(
      200,
    );
    const result = await detail(host.client);
    expect(result.shared.session).toMatchObject({ teamProjectHidden: true });
    expect(result.fileAccess).toBeUndefined();
    refused(await read(host.client), generation);
    expect(peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
  }, 30_000);
});

it("never treats a private folder snapshot as a registered checkout", async () => {
  const f = await snapshotStack();
  try {
    const { session } = await f.bind();
    await grantSessionActions(f.admin, f.ownerId, [G.FILES_VIEW]);
    const detail = await f.owner.request("GET", route(session));
    expect(detail.status).toBe(200);
    expect(detail.body!.fileAccess).toBeUndefined();
    const generation = randomUUID();
    refused(await lookup(f.owner, session, search(generation)), generation);
    expect(f.host.frames.filter((frame) => frame.type === "session.files.query")).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 180_000);
