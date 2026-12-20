import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  PromptReferencePayload,
  type SessionFileSelection,
  SessionFilesQueryFrame,
} from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import {
  coreEffects,
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import { CLAUDE_CATALOG, invite, setAudience, settled } from "../../testing-workzone";
import { SessionFileSocket } from "../device/session-files";
import { createPermissionService } from "../organization";
import { collectSessionInput } from "../work-memory/summarize";
import { readBotWorkSession, readSessionForPerson } from "./bot-read";

let stack: TestStack;
let storage: TestStorage;
let su: pg.Client;
let admin: TestClient;
let author: TestClient;
let group: Awaited<ReturnType<typeof workSessionCore>>;
let peer: FakeDevice;
let sessionId: string;
let running: string;
let seq = 0;
let generation = randomUUID();
let fileRule: string;
const route = () => `/api/v1/work-sessions/${sessionId}`;
const queue = () => `${route()}/prompts`;
const path = "docs/marker-Private 文.md";
const text = "Review the current selection.";
const makeFile = (name = path): SessionFileSelection => ({
  path: name,
  identity: "a".repeat(43),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const next = async () =>
  SessionFilesQueryFrame.parse(await peer.next((f) => f.type === "session.files.query"));
function respond(frame: SessionFilesQueryFrame, file: SessionFileSelection | null) {
  const { requestId, sessionId, checkoutGeneration, deadline } = frame;
  peer.send({
    type: "session.files.result",
    requestId,
    sessionId,
    checkoutGeneration,
    deadline,
    result: file ? { ok: true, files: [file], truncated: false } : { ok: false, reason: "unavailable" },
  });
}
async function attach(resume: boolean, refs = true) {
  const old = peer;
  peer = await FakeDevice.openPaired(stack.baseUrl, group.token);
  peer.send({
    type: "hello",
    protocolVersion: 1,
    checkout: 1,
    resume: 1,
    eventReceipts: 1,
    controlTargets: 1,
    sessionFiles: 1,
    promptFiles: 1,
    ...(refs ? { promptFileRefs: 1 } : {}),
    device: { name: "Fixture", platform: "linux", host: "desktop" },
    runtimes: [{ id: "claude-code", installed: true, loggedIn: true, version: "2.1.287", steer: 1 }],
  });
  const welcome = await peer.next((f) => f.type === "welcome" || f.type === "error");
  expect(welcome).toMatchObject({ type: "welcome", checkout: 1, sessionFiles: 1 });
  expect(welcome.promptFileRefs).toBe(refs ? 1 : undefined);
  peer.send({
    type: "resume",
    sessions: resume ? [sessionId] : [],
    ...(resume ? { checkouts: [{ sessionId, checkoutGeneration: generation }] } : {}),
  });
  expect(await peer.next((f) => f.type === "resume.ack" || f.type === "error")).toMatchObject({
    type: "resume.ack",
  });
  await deviceBarrier(peer);
  await old.close();
  await settled(stack, group.organizationId);
}

async function start() {
  generation = randomUUID();
  seq = 0;
  const created = await author.request("POST", "/api/v1/work-sessions", {
    projectId: group.projectId,
    runtime: "claude-code",
    visibility: { kind: "owner" },
    title: "Working",
  });
  expect(created.status).toBe(200);
  sessionId = String(created.body!.id);
  const command = await peer.command("session.start", sessionId);
  expect(command.payload.checkout).toBe(1);
  peer.ack(command.id);
  peer.event(
    sessionId,
    {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: randomUUID(),
      checkout: { kind: "commit", baseSha: "a".repeat(40) },
      startCommandId: command.id,
      checkoutGeneration: generation,
    },
    ++seq,
  );
  peer.event(sessionId, { type: "session.state", status: "idle" }, ++seq);
  await deviceBarrier(peer);
  await settled(stack, group.organizationId);
}
async function busy() {
  running = await submitPrompt(author, sessionId);
  const command = await peer.command("prompt", sessionId);
  expect(command.payload.promptId).toBe(running);
  peer.ack(command.id);
  peer.event(sessionId, { type: "prompt.started", promptId: running }, ++seq);
  await deviceBarrier(peer);
}

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "500");
  storage = await startTestStorage();
  // More than 30 independent searches share this fixture. The rate-limit cases
  // use the production default in host-files.int.test.ts.
  stack = await startTestStack({ env: { ...storage.env, OCW_SEARCH_RATE_LIMIT_PER_MINUTE: "100" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Admin",
    email: "admin-references@example.test",
    password: randomUUID(),
    orgName: "References",
  });
  expect(setup.status).toBe(200);
  author = (await invite(stack, admin, "ref-host@example.test", "File author", "developer")).client;
  group = await workSessionCore(stack, admin, su, author);
  peer = group.device;
  fileRule = (await grantSessionActions(admin, group.host.userId, [G.FILES_VIEW, G.STEER], group.unitId)).get(
    G.FILES_VIEW,
  )!;
  await attach(false);
  await start();
  await busy();
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await peer?.close();
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

async function choose(file = makeFile()) {
  const lookup = author.request("POST", `${route()}/files/lookup`, {
    kind: "search",
    checkoutGeneration: generation,
    prefix: "docs/",
  });
  const query = await Promise.race([lookup.then((r) => r.status), next()]);
  if (typeof query === "number")
    throw new Error(`File search returned HTTP ${query} before the device query`);
  expect(query.query).toEqual({ kind: "search", prefix: "docs/" });
  respond(query, file);
  const result = await lookup;
  expect(result.status).toBe(200);
  const handle = (result.body!.files as { handle: string }[])[0]!.handle;
  return { file, handle };
}

function input(handle: string) {
  return {
    body: text,
    operationId: randomUUID(),
    hostFileRefs: { checkoutGeneration: generation, handles: [handle] },
  };
}
async function checkedPost(data: ReturnType<typeof input>, file: SessionFileSelection) {
  const pending = author.request("POST", queue(), data);
  const first = await Promise.race([pending.then((result) => result.status), next()]);
  expect(first).toMatchObject({ type: "session.files.query", query: { kind: "validate", selection: file } });
  if (typeof first === "number") throw Error("Expected exact file validation");
  respond(first, file);
  const result = await pending;
  expect(result.status).toBe(200);
  selections.set(String(result.body!.id), [file]);
  return result.body!;
}
const selections = new Map<string, SessionFileSelection[]>();
async function selectedView(id: string) {
  const pending = sessionView(author, sessionId);
  for (const file of selections.get(id) ?? []) {
    const first = await next();
    expect(first.query).toEqual({ kind: "validate", selection: file });
    respond(first, file);
  }
  return pending;
}
async function row(id: string) {
  const view = await selectedView(id);
  const prompt = view.prompts.find((p) => p.id === id)!;
  return {
    prompt,
    key: {
      operationId: randomUUID(),
      expectedVersion: prompt.version!,
      expectedQueueRevision: view.session.queueRevision!,
    },
  };
}
async function stored(id: string) {
  const result = await su.query(
    "select body,host_file_refs,author_user_id,learning_input,status from app.work_prompts where id=$1 and organization_id=$2 and work_session_id=$3",
    [id, group.organizationId, sessionId],
  );
  expect(result.rowCount).toBe(1);
  return result.rows[0];
}

it("queues one exact selection behind a running turn and cancels it without dispatch", async () => {
  const { file, handle } = await choose();
  const data = input(handle);
  const first = await checkedPost(data, file);
  const id = String(first.id);
  expect(first).toMatchObject({ body: text, status: "queued", authorUserId: group.host.userId });
  expect(await stored(id)).toEqual({
    body: text,
    author_user_id: group.host.userId,
    learning_input: "excluded",
    status: "queued",
    host_file_refs: { checkoutGeneration: generation, files: [file] },
  });
  expect((await checkedPost(data, file)).id).toBe(id);
  const { prompt, key } = await row(id);
  expect(prompt).toMatchObject({ body: text, status: "queued" });
  const cancelled = await Promise.all([
    author.request("DELETE", `${queue()}/${id}`, key),
    author.request("DELETE", `${queue()}/${id}`, key),
  ]);
  expect(cancelled.map((r) => r.status)).toEqual([200, 200]);
  expect((await stored(id)).status).toBe("cancelled");
  await deviceBarrier(peer);
  expect(peer.pending("prompt")).toEqual([]);
});

it("keeps literal mentions and email plain and refuses queued steering for explicit references", async () => {
  const selected = await choose();
  const ref = await checkedPost(input(selected.handle), selected.file);
  const body = "@docs/name.md hi@example.test";
  const plain = await author.request("POST", queue(), { body, operationId: randomUUID() });
  expect(plain.status).toBe(200);
  const id = String(ref.id);
  const ordinary = String(plain.body!.id);
  expect(await stored(ordinary)).toMatchObject({ body, host_file_refs: null, status: "queued" });
  const view = await selectedView(id);
  expect(view.promptActions?.[id]?.steer).toBe(false);
  expect(view.promptActions?.[ordinary]?.steer).toBe(true);
  const denied = await author.request("POST", `${queue()}/${id}/steer`, (await row(id)).key);
  expect(denied.status).toBe(409);
  expect(denied.body?.error).toMatchObject({ code: "has_files" });
  expect(JSON.stringify(denied.body)).not.toContain(path);
  for (const pid of [id, ordinary]) {
    const removed = await author.request("DELETE", `${queue()}/${pid}`, (await row(pid)).key);
    expect(removed.status).toBe(200);
  }
  expect(peer.pending("prompt")).toEqual([]);
});

it("rejects malformed, substituted, stale and foreign references before queue effects", async () => {
  const { file, handle } = await choose();
  const data = input(handle);
  const before = await sessionView(author, sessionId);
  const handles = data.hostFileRefs.handles;
  const invalid = [
    { handles: [] },
    { handles: [handle, handle] },
    { handles: Array.from({ length: 11 }, () => randomUUID().replaceAll("-", "").repeat(2)) },
    { handles: [path] },
    { handles: [{ path, identity: file.identity }] },
    { handles, path },
  ];
  for (const body of [
    ...invalid.map((x) => ({ ...data, hostFileRefs: { checkoutGeneration: generation, ...x } })),
    { ...data, body: "/help" },
    ...["steer", "interrupt"].map((requestedMode) => ({
      ...data,
      requestedMode,
      expectedActivePromptId: running,
      expectedAttemptId: randomUUID(),
      expectedQueueRevision: 1,
    })),
  ]) {
    const result = await author.request("POST", queue(), body);
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).not.toContain(path);
  }
  const stale = { ...data, hostFileRefs: { checkoutGeneration: randomUUID(), handles } };
  for (const [client, body] of [
    [author, stale],
    [author, input("0".repeat(64))],
    [group.teammate.client, data],
    [group.outsider.client, data],
  ] as const) {
    const result = await client.request("POST", queue(), body);
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain(path);
    expect(JSON.stringify(result.body)).not.toContain(handle);
  }
  const refused = author.request("POST", queue(), data);
  const query = await next();
  expect(query.query).toEqual({ kind: "validate", selection: file });
  respond(query, null);
  expect((await refused).status).toBe(409);
  const expired = await choose({ ...makeFile(), expiresAt: new Date(Date.now() + 1400).toISOString() });
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, Date.parse(expired.file.expiresAt) - Date.now() + 5)),
  );
  expect((await author.request("POST", queue(), input(expired.handle))).status).toBe(409);
  const after = await sessionView(author, sessionId);
  expect(after.prompts).toEqual(before.prompts);
  expect(after.session.queueRevision).toBe(before.session.queueRevision);
  expect(peer.pending("prompt")).toEqual([]);
  expect(peer.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
});

it("binds the operation digest to the exact ordered files and excludes duplicates by identity", async () => {
  const selected = await choose();
  const data = input(selected.handle);
  const first = await checkedPost(data, selected.file);
  const second = await choose(makeFile("docs/second.md"));
  const changed = author.request("POST", queue(), { ...input(second.handle), operationId: data.operationId });
  respond(await next(), second.file);
  expect((await changed).status).toBe(409);
  const repeated = author.request("POST", queue(), {
    ...data,
    operationId: randomUUID(),
    hostFileRefs: { checkoutGeneration: generation, handles: [selected.handle, second.handle] },
  });
  respond(await next(), selected.file);
  respond(await next(), second.file);
  expect((await repeated).status).toBe(409);
  const id = String(first.id);
  expect((await stored(id)).host_file_refs.files).toEqual([selected.file]);
  expect((await author.request("DELETE", `${queue()}/${id}`, (await row(id)).key)).status).toBe(200);
});

it("requires current grants and both capabilities even when the session ID is unchanged", async () => {
  const selected = await choose();
  const pending = author.request("POST", queue(), input(selected.handle));
  const query = await next();
  expect((await admin.request("DELETE", `/api/v1/permission-rules/${fileRule}`)).status).toBe(200);
  respond(query, selected.file);
  expect((await pending).status).toBe(409);
  fileRule = (await grantSessionActions(admin, group.host.userId, [G.FILES_VIEW], group.unitId)).get(
    G.FILES_VIEW,
  )!;
  await attach(true, false);
  const searchOnly = await choose();
  expect((await author.request("POST", queue(), input(searchOnly.handle))).status).toBe(409);
  expect(peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
  generation = randomUUID();
  await attach(true);
  expect((await author.request("POST", queue(), input(selected.handle))).status).toBe(409);
  expect(peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
  expect(peer.pending("prompt")).toEqual([]);
});

function complete(promptId: string) {
  peer.event(
    sessionId,
    { type: "prompt.completed", promptId, usage: { inputTokens: 2, outputTokens: 1 } },
    ++seq,
  );
}
async function validating(file: SessionFileSelection) {
  const frame = await next();
  expect(frame).toMatchObject({
    sessionId,
    checkoutGeneration: generation,
    query: { kind: "validate", selection: file },
  });
  expect(peer.pending("prompt")).toEqual([]);
  return frame;
}
async function dispatched(id: string, file: SessionFileSelection) {
  const command = await peer.command("prompt", sessionId);
  const payload = PromptReferencePayload.parse(command.payload);
  expect(payload).toMatchObject({
    promptFileRefs: 1,
    checkoutGeneration: generation,
    hostFileRefs: [file],
    prompt: { promptId: id, text },
  });
  expect(command.payload).not.toHaveProperty("text");
  expect(command.payload).not.toHaveProperty("promptId");
  peer.ack(command.id);
  peer.event(sessionId, { type: "prompt.started", promptId: id }, ++seq);
  complete(id);
  await deviceBarrier(peer);
  expect((await stored(id)).status).toBe("completed");
  expect((await su.query("select status from app.device_commands where id=$1", [command.id])).rows).toEqual([
    { status: "acked" },
  ]);
  expect(peer.pending("prompt")).toEqual([]);
}
it("validates behind the active turn without holding the same replica or its delivery chain", async () => {
  const { file, handle } = await choose();
  const id = String((await checkedPost(input(handle), file)).id);
  complete(running);
  await deviceBarrier(peer);
  expect((await stored(running)).status).toBe("completed");
  const preclaim = await validating(file);
  await deviceBarrier(peer);
  expect((await stored(id)).status).toBe("queued");
  respond(preclaim, file);
  const final = await validating(file);
  await deviceBarrier(peer);
  expect((await stored(id)).status).toBe("dispatched");
  respond(final, file);
  await dispatched(id, file);
}, 30_000);

const effects = () => coreEffects(stack, group.organizationId, sessionId);
async function holdReference(stage: "claim" | "relay") {
  if ((await stored(running)).status !== "running") await busy();
  const { file, handle } = await choose();
  const id = String((await checkedPost(input(handle), file)).id);
  const key = (await row(id)).key;
  complete(running);
  const first = await validating(file);
  // The lookup cannot hold up processing of a drain behind the earlier turn and receipt.
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((frame) => frame.type === "drain.ack" || frame.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
  expect(
    peer.frames.some(
      (frame) => frame.type === "event.ack" && frame.sessionId === sessionId && frame.localSeq === seq,
    ),
  ).toBe(true);
  expect(peer.frames.filter((frame) => frame.type === "drain.ack" && frame.requestId === requestId)).toEqual(
    [],
  );
  const baseline = (await effects()).usage;
  if (stage === "claim") return { file, id, key, frame: first, baseline };
  respond(first, file);
  const frame = await validating(file);
  const durable = (
    await su.query(
      "select payload from app.device_commands where work_session_id=$1 and payload->>'promptId'=$2",
      [sessionId, id],
    )
  ).rows;
  expect(durable).toHaveLength(1);
  expect(durable[0].payload).not.toHaveProperty("text");
  expect(durable[0].payload.promptAuthority.reference).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(durable)).not.toContain(file.path);
  return { file, id, key, frame, baseline };
}
async function refused(id: string, baseline: number, expected = "failed") {
  await eventually(async () => (await stored(id)).status === expected);
  await deviceBarrier(peer);
  const after = await effects();
  expect(after.commands.filter((c) => c.prompt === id).every((c) => c.status === "failed")).toBe(true);
  expect(after.usage).toBe(baseline);
  expect(peer.pending("prompt")).toEqual([]);
}
it("allows cancellation while a waiting validation is outstanding", async () => {
  const { file, id, key, frame, baseline } = await holdReference("claim");
  expect((await author.request("DELETE", `${queue()}/${id}`, key)).status).toBe(200);
  respond(frame, file);
  await refused(id, baseline, "cancelled");
  await busy();
  expect((await effects()).commands.some((c) => c.prompt === id)).toBe(false);
});
for (const stage of ["claim", "relay"] as const) {
  it(`rechecks a pending ${stage} on confirmed resume and ignores the old reply`, async () => {
    const { file, id, frame, baseline } = await holdReference(stage);
    await peer.close();
    await eventually(
      async () =>
        (await su.query("select status from app.work_sessions where id=$1", [sessionId])).rows[0]?.status ===
        "host_offline",
    );
    await attach(true);
    const resumed = await validating(file);
    expect(resumed.requestId).not.toBe(frame.requestId);
    respond(frame, file);
    await deviceBarrier(peer);
    expect(peer.pending("prompt")).toEqual([]);
    respond(resumed, file);
    if (stage === "claim") respond(await validating(file), file);
    await dispatched(id, file);
    const after = await effects();
    expect(after.commands.filter((c) => c.prompt === id)).toHaveLength(1);
    expect(after.usage).toBe(baseline + 1);
  }, 30_000);

  it(`rejects a changed file or lost file grant during ${stage}`, async () => {
    const changed = await holdReference(stage);
    respond(changed.frame, null);
    await refused(changed.id, changed.baseline);
    const lost = await holdReference(stage);
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${fileRule}`)).status).toBe(200);
    try {
      respond(lost.frame, lost.file);
      await refused(lost.id, lost.baseline);
    } finally {
      fileRule = (await grantSessionActions(admin, group.host.userId, [G.FILES_VIEW], group.unitId)).get(
        G.FILES_VIEW,
      )!;
    }
  }, 30_000);

  it(`rechecks prompt rights for the original author during ${stage}`, async () => {
    const pending = await holdReference(stage);
    const denial = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: group.host.userId,
      permission: G.PROMPT,
      effect: "deny",
    });
    expect(denial.status).toBe(200);
    try {
      respond(pending.frame, pending.file);
      await refused(pending.id, pending.baseline);
    } finally {
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${denial.body!.id}`)).status).toBe(200);
    }
  }, 30_000);

  it(`refuses a changed audience at ${stage} even if the new reader has file rights`, async () => {
    const grant = (await grantSessionActions(admin, group.teammate.userId, [G.FILES_VIEW], group.unitId)).get(
      G.FILES_VIEW,
    )!;
    const pending = await holdReference(stage);
    try {
      await setAudience(author, sessionId, { kind: "people", userIds: [group.teammate.userId] });
      respond(pending.frame, pending.file);
      await refused(pending.id, pending.baseline);
    } finally {
      await setAudience(author, sessionId, { kind: "owner" });
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${grant}`)).status).toBe(200);
    }
  }, 30_000);

  it(`refuses a replaced checkout and a lookup-only peer during ${stage}`, async () => {
    const stale = await holdReference(stage);
    generation = randomUUID();
    await attach(true);
    await refused(stale.id, stale.baseline);
    expect(peer.frames.some((f) => f.type === "session.files.query")).toBe(false);
    const downgrade = await holdReference(stage);
    await attach(true, false);
    await refused(downgrade.id, downgrade.baseline);
    expect(peer.frames.some((f) => f.type === "session.files.query")).toBe(false);
    await attach(true);
  }, 30_000);
}

it("refuses a durable command stripped to a plain prompt after restart", async () => {
  const { id, baseline } = await holdReference("relay");
  await peer.close();
  const changed = await su.query(
    "update app.device_commands set payload=jsonb_set(payload #- '{promptAuthority,reference}', '{text}',to_jsonb($1::text)) where work_session_id=$2 and payload->>'promptId'=$3 and status='pending'",
    [text, sessionId, id],
  );
  expect(changed.rowCount).toBe(1);
  await attach(true);
  await refused(id, baseline);
  expect(peer.frames.some((f) => f.type === "session.files.query")).toBe(false);
}, 30_000);

async function submitFiles(files: SessionFileSelection[], attachmentIds: string[] = []) {
  const handles: string[] = [];
  for (const file of files) handles.push((await choose(file)).handle);
  const pending = author.request("POST", queue(), {
    body: text,
    operationId: randomUUID(),
    hostFileRefs: { checkoutGeneration: generation, handles },
    attachmentIds,
  });
  for (const file of files) respond(await validating(file), file);
  const result = await pending;
  expect(result.status).toBe(200);
  const id = String(result.body!.id);
  selections.set(id, files);
  return id;
}
function privateFields(files: SessionFileSelection[]) {
  return { checkoutGeneration: generation, files: files.map(({ path, expiresAt }) => ({ path, expiresAt })) };
}

it("authorizes a fresh selection on detail and repeated edits without replacing the ordered files", async () => {
  if ((await stored(running)).status !== "running") await busy();
  const files = [makeFile(), { ...makeFile("docs/another-Private.txt"), identity: "b".repeat(43) }];
  const id = await submitFiles(files);
  let current = await row(id);
  expect(current.prompt.hostFileRefs).toEqual(privateFields(files));
  expect(JSON.stringify(current.prompt)).not.toContain(files[0]!.identity);
  for (const body of ["First edit", "Second edit"]) {
    for (const invalid of [
      { body, hostFileRefs: privateFields(files) },
      { body, hostFileRefs: null },
      { body, attachmentIds: [randomUUID()] },
    ]) {
      expect((await author.request("PATCH", `${queue()}/${id}`, { ...current.key, ...invalid })).status).toBe(
        400,
      );
    }
    const pending = author.request("PATCH", `${queue()}/${id}`, { ...current.key, body });
    for (const file of files) respond(await validating(file), file);
    expect((await pending).status).toBe(200);
    const previous = current;
    current = await row(id);
    expect(current.prompt).toMatchObject({
      body,
      authorUserId: group.host.userId,
      hostFileRefs: privateFields(files),
      version: previous.key.expectedVersion + 1,
    });
    expect(await stored(id)).toMatchObject({
      body,
      learning_input: "excluded",
      host_file_refs: { checkoutGeneration: generation, files },
    });
  }
  const denied = author.request("PATCH", `${queue()}/${id}`, { ...current.key, body: "unavailable" });
  respond(await validating(files[0]!), null);
  expect((await denied).status).toBe(409);
  expect((await stored(id)).body).toBe("Second edit");
  const missing = sessionView(author, sessionId);
  respond(await validating(files[0]!), null);
  expect(JSON.stringify(await missing)).not.toContain("Private");
  expect((await author.request("DELETE", `${queue()}/${id}`, current.key)).status).toBe(200);
  expect((await stored(id)).status).toBe("cancelled");
  expect(JSON.stringify(await sessionView(author, sessionId))).not.toContain("Private");
}, 30_000);

it("keeps runtime references private across a later audience change, transcript, replay, summaries and tools", async () => {
  if ((await stored(running)).status !== "running") await busy();
  const file = makeFile();
  const id = await submitFiles([file]);
  const current = await row(id);
  const teammate = group.teammate.client;
  const outsider = group.outsider.client;
  const topic = `ws:${sessionId}`;
  const before = (await selectedView(id)).lastSeq;
  await setAudience(author, sessionId, { kind: "people", userIds: [group.teammate.userId] });
  const other = await sessionView(teammate, sessionId);
  expect(other.prompts.find((p) => p.id === id)).not.toHaveProperty("hostFileRefs");
  expect(JSON.stringify(other)).not.toContain("marker-Private");
  expect((await outsider.request("GET", route())).status).toBe(404);
  expect(
    (await teammate.request("PATCH", `${queue()}/${id}`, { ...current.key, body: "new text" })).status,
  ).toBe(403);
  expect(peer.frames.some((f) => f.type === "session.files.query")).toBe(false);
  await setAudience(author, sessionId, { kind: "owner" });
  complete(running);
  respond(await validating(file), file);
  respond(await validating(file), file);
  const command = await peer.command("prompt", sessionId);
  expect(PromptReferencePayload.parse(command.payload).prompt.promptId).toBe(id);
  peer.ack(command.id);
  peer.event(sessionId, { type: "prompt.started", promptId: id }, ++seq);
  const messageId = randomUUID();
  peer.event(sessionId, { type: "assistant.delta", messageId, text: file.path });
  peer.event(sessionId, { type: "assistant.message", messageId, text: `I opened ${file.path}` }, ++seq);
  peer.event(
    sessionId,
    { type: "assistant.message", messageId: randomUUID(), text: "Result available" },
    ++seq,
  );
  peer.event(sessionId, { type: "assistant.thinking", promptId: id, text: file.path }, ++seq);
  peer.event(
    sessionId,
    { type: "tool.started", toolUseId: file.path, name: "Read", summary: file.path },
    ++seq,
  );
  peer.event(
    sessionId,
    { type: "tool.completed", toolUseId: file.path, ok: true, summary: file.path, output: file.path },
    ++seq,
  );
  peer.event(sessionId, { type: "file.changed", path: file.path, change: "modified" }, ++seq);
  complete(id);
  await deviceBarrier(peer);
  expect((await stored(id)).status).toBe("completed");
  expect(
    peer.frames.some((f) => f.type === "event.ack" && f.sessionId === sessionId && f.localSeq === seq),
  ).toBe(true);
  await setAudience(author, sessionId, { kind: "people", userIds: [group.teammate.userId] });
  expect((await admin.request("DELETE", `/api/v1/permission-rules/${fileRule}`)).status).toBe(200);
  const { core } = stack.built;
  try {
    for (const member of [group.host, group.teammate]) {
      const actor = { organizationId: group.organizationId, userId: member.userId };
      const detail = await sessionView(member.client, sessionId);
      const replay = await core.realtime.replay(actor, topic, before);
      const list = await member.client.request("GET", "/api/v1/work-sessions");
      const history = await member.client.request("GET", "/api/v1/work-sessions/history?q=marker-Private");
      const transcript = await member.client.request("GET", `${route()}/transcript`);
      expect([list.status, history.status, transcript.status]).toEqual([200, 200, 200]);
      expect(history.body!.items).toEqual([]);
      expect(JSON.stringify(detail.events)).toContain("Result available");
      expect(JSON.stringify(replay)).toContain("Result available");
      for (const result of [detail, list.body, replay, transcript.body]) {
        expect(JSON.stringify(result)).not.toContain("marker-Private");
        expect(JSON.stringify(result)).not.toContain("hostFileRefs");
        expect(JSON.stringify(result)).not.toContain(file.identity);
      }
      await core.db.withTenant(actor, async (tx) => {
        const [session] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
        const bot = await readBotWorkSession(
          tx,
          { core, perms: createPermissionService(core) },
          { session: session!, sponsorUserId: member.userId, agentId: randomUUID() },
        );
        const page = await readSessionForPerson(tx, core, { sessionId, viewerId: member.userId });
        const summary = await collectSessionInput(tx, sessionId, null);
        for (const source of [bot, page, summary]) {
          expect(JSON.stringify(source)).toContain("Result available");
          expect(JSON.stringify(source)).not.toContain("marker-Private");
          expect(JSON.stringify(source)).not.toContain("hostFileRefs");
        }
      });
    }
    const foreignHistory = await outsider.request("GET", "/api/v1/work-sessions/history?q=marker-Private");
    expect(foreignHistory.body!.items).toEqual([]);
    expect((await outsider.request("GET", `${route()}/transcript`)).status).toBe(404);
    const audit = await su.query("select action,metadata from app.audit_events where session_id=$1", [
      sessionId,
    ]);
    expect(audit.rows.length).toBeGreaterThan(0);
    const events = await su.query("select payload from app.stream_events where stream_id=$1", [topic]);
    expect(events.rows.length).toBeGreaterThan(0);
    for (const rows of [audit.rows, events.rows]) {
      expect(JSON.stringify(rows)).not.toContain("marker-Private");
      expect(JSON.stringify(rows)).not.toContain(file.identity);
      expect(JSON.stringify(rows)).not.toContain("hostFileRefs");
    }
  } finally {
    fileRule = (await grantSessionActions(admin, group.host.userId, [G.FILES_VIEW], group.unitId)).get(
      G.FILES_VIEW,
    )!;
    await setAudience(author, sessionId, { kind: "owner" });
  }
}, 30_000);

it("preserves linked images through a body edit and sends them inside the reference command", async () => {
  if ((await stored(running)).status !== "running") await busy();
  peer.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const catalog = (await su.query("select runtime_catalog from app.devices where id=$1", [group.deviceId]))
      .rows[0].runtime_catalog;
    return catalog?.length === 1;
  });
  await grantSessionActions(admin, group.host.userId, [G.FILES_SHARE], group.unitId);
  const { conversationId } = (await sessionView(author, sessionId)).session;
  const bytes = await sharp({
    create: { width: 72, height: 48, channels: 3, background: { r: 33, g: 45, b: 101 } },
  })
    .png()
    .toBuffer();
  const draft = await author.request("POST", `/api/v1/conversations/${conversationId}/attachments`, {
    filename: "image.png",
    contentType: "image/png",
    size: bytes.length,
  });
  expect(draft.status).toBe(200);
  const { attachment, upload } = draft.body as {
    attachment: { id: string };
    upload: { url: string; headers: Record<string, string> };
  };
  expect(new URL(upload.url).origin).toBe(new URL(storage.endpoint).origin);
  expect((await fetch(upload.url, { method: "PUT", headers: upload.headers, body: bytes })).status).toBe(200);
  expect((await author.request("POST", `/api/v1/attachments/${attachment.id}/complete`)).status).toBe(200);
  const file = makeFile();
  const id = await submitFiles([file], [attachment.id]);
  const { key } = await row(id);
  const body = "Edited with image";
  const edit = author.request("PATCH", `${queue()}/${id}`, { ...key, body });
  respond(await validating(file), file);
  expect((await edit).status).toBe(200);
  const { prompt } = await row(id);
  expect(prompt.attachments.map((att) => att.id)).toEqual([attachment.id]);
  expect(prompt.hostFileRefs).toEqual(privateFields([file]));
  complete(running);
  respond(await validating(file), file);
  respond(await validating(file), file);
  const command = await peer.command("prompt", sessionId);
  const sent = PromptReferencePayload.parse(command.payload);
  expect(sent.hostFileRefs).toEqual([file]);
  expect(sent.prompt.text).toBe(body);
  expect(sent.prompt.images).toHaveLength(1);
  expect(sent.prompt.images?.[0]).toEqual({ mediaType: "image/png", dataBase64: bytes.toString("base64") });
  expect(sent.prompt.files).toBeUndefined();
  const saved = (await su.query("select payload from app.device_commands where id=$1", [command.id])).rows[0]
    .payload;
  expect(saved.imageAttachmentIds).toEqual([attachment.id]);
  expect(JSON.stringify(saved)).not.toContain(file.path);
  expect(JSON.stringify(saved)).not.toContain(sent.prompt.images![0]!.dataBase64);
  peer.ack(command.id);
  peer.event(sessionId, { type: "prompt.started", promptId: id }, ++seq);
  complete(id);
  await deviceBarrier(peer);
  expect((await stored(id)).status).toBe("completed");
}, 30_000);

it("delivers an immediate reference after final validation with no duplicated claim", async () => {
  if ((await stored(running)).status === "running") {
    complete(running);
    await deviceBarrier(peer);
  }
  const { file, handle } = await choose();
  const submitted = await checkedPost(input(handle), file);
  expect(submitted.status).toBe("dispatched");
  const id = String(submitted.id);
  respond(await validating(file), file);
  await dispatched(id, file);
  expect((await effects()).commands.filter((c) => c.prompt === id)).toHaveLength(1);
}, 30_000);

it("rechecks authority after hydration while the live socket is still the same", async () => {
  const { file, id, frame, baseline } = await holdReference("relay");
  const handler = stack.built.deviceHub.sessionHandler!;
  const hydrate = handler.hydrateCommand!.bind(handler);
  const pause = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const wrapper = vi.spyOn(handler, "hydrateCommand").mockImplementation(async (...args) => {
    const result = await hydrate(...args);
    if (args[1].payload.promptId === id) {
      entered.resolve();
      await pause.promise;
    }
    return result;
  });
  try {
    respond(frame, file);
    await entered.promise;
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${fileRule}`)).status).toBe(200);
    pause.resolve();
    await refused(id, baseline);
  } finally {
    pause.resolve();
    wrapper.mockRestore();
    fileRule = (await grantSessionActions(admin, group.host.userId, [G.FILES_VIEW], group.unitId)).get(
      G.FILES_VIEW,
    )!;
  }
}, 30_000);

it("drops mixed legacy envelopes while retaining sequence positions", async () => {
  const { core } = stack.built;
  const actor = { organizationId: group.organizationId, userId: group.host.userId };
  const topic = `ws:${sessionId}`;
  const head = await core.db.withTenant(actor, (tx) => core.realtime.lastSeq(tx, topic));
  const marker = "legacyReferencePrivate";
  const file = makeFile(`docs/${marker}.md`);
  const legacy = {
    at: new Date().toISOString(),
    event: {
      type: "assistant.message",
      messageId: randomUUID(),
      text: marker,
      hostFileRefs: privateFields([file]),
    },
  };
  const inserted = await su.query(
    `with head as (update app.streams set last_seq=last_seq+1
    where id=$1 and organization_id=$2 returning last_seq)
    insert into app.stream_events(stream_id,organization_id,seq,type,payload)
    select $1,$2,last_seq,'work_session.event',$3::jsonb from head returning seq`,
    [topic, actor.organizationId, JSON.stringify(legacy)],
  );
  expect(Number(inserted.rows[0].seq)).toBe(head + 1);
  const page = await sessionView(author, sessionId);
  const replay = await core.realtime.replay(actor, topic, head);
  expect(page.lastSeq).toBe(head + 1);
  expect(JSON.stringify(page)).not.toContain(marker);
  expect(JSON.stringify(replay)).not.toContain(marker);
  expect(JSON.stringify(replay)).toContain(`"seq":${head + 1}`);
  const history = await author.request("GET", `/api/v1/work-sessions/history?q=${marker}`);
  expect(history.body!.items).toEqual([]);
  const transcript = await author.request("GET", `${route()}/transcript`);
  expect(JSON.stringify(transcript.body)).not.toContain(marker);
});

it("preserves a pending command when a flush races the confirmed file inventory", async () => {
  const { file, id } = await holdReference("relay");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const ready = SessionFileSocket.prototype.ready;
  const spy = vi.spyOn(SessionFileSocket.prototype, "ready").mockImplementation(async function (
    this: SessionFileSocket,
  ) {
    entered.resolve();
    await resume.promise;
    await ready.call(this);
  });
  const reconnect = attach(true);
  try {
    await entered.promise;
    await stack.built.deviceHub.requestFlush(group.deviceId);
    expect((await effects()).commands.filter((c) => c.prompt === id)).toEqual([
      expect.objectContaining({ status: "pending" }),
    ]);
    expect(peer.pending("prompt")).toEqual([]);
  } finally {
    resume.resolve();
    spy.mockRestore();
    await reconnect;
  }
  respond(await validating(file), file);
  await dispatched(id, file);
}, 30_000);

it("does not retain an echoed selected path from a negative command acknowledgement", async () => {
  if ((await stored(running)).status === "running") {
    complete(running);
    await deviceBarrier(peer);
  }
  const { file, handle } = await choose();
  const id = String((await checkedPost(input(handle), file)).id);
  respond(await validating(file), file);
  const cmd = await peer.command("prompt", sessionId);
  expect(PromptReferencePayload.parse(cmd.payload).prompt.promptId).toBe(id);
  peer.ack(cmd.id, false, `Cannot find ${file.path}`);
  await deviceBarrier(peer);
  expect((await stored(id)).status).toBe("failed");
  expect((await su.query("select error from app.device_commands where id=$1", [cmd.id])).rows).toEqual([
    { error: "prompt_reference_unavailable" },
  ]);
  const detail = await sessionView(author, sessionId);
  expect(detail.session.lastError).toBe("prompt_reference_unavailable");
  expect(JSON.stringify(detail)).not.toContain(file.path);
}, 30_000);
