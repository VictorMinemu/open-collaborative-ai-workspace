import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkArtifactArgs, claimArtifactRun } from "./artifact-proof.ts";

const organizationId = randomUUID(),
  conversationId = randomUUID(),
  threadRootId = randomUUID(),
  sessionId = randomUUID(),
  initiatorId = randomUUID(),
  messageId = randomUUID(),
  generation = randomUUID();
const binding = { kind: "launch" as const, sessionId, generation, initiatorId };
const source = { kind: "thread" as const, conversationId, threadRootId };
const target = { organizationId, source, sessionId, initiatorId };
const launch = {
  id: messageId,
  authorId: null,
  authorKind: "system",
  body: "Work Zone update",
  status: "sent",
  threadId: threadRootId,
  organizationId,
  conversationId,
  seq: 2,
  replyCount: 0,
  lastReplyAt: null,
  clientKind: null,
  mentions: [],
  createdAt: "2026-12-16T00:00:00.000Z",
  editedAt: null,
  card: {
    kind: "work_zone",
    title: "Work",
    platformOwned: true,
    status: "running",
    statusLabel: "Running",
    fields: [
      { label: "Host", value: "Alpha" },
      { label: "Runtime", value: "Claude Code" },
      { label: "Progress", value: "Running" },
    ],
    decision: null,
    version: 1,
    updatedAt: "2026-12-16T00:00:00.000Z",
    workCard: binding,
    following: false,
    viewerCan: ["follow"],
    actions: [
      { kind: "open", label: "Open session", target: `/work-zone/${sessionId}` },
      { kind: "follow", label: "Follow" },
    ],
  },
};
describe("isolated chat launch proof", () => {
  it("limits the project-only exclusion to the adjacent suite’s known administrator", async () => {
    const { adjacentLaunchAdmin } = await import("./launch-browser.ts");
    const { VICTOR } = await import("./ai-chat.ts");
    const owner = { userId: randomUUID(), email: null, role: "admin", status: "active" } as const;
    const adjacent = { ...owner, userId: randomUUID(), email: VICTOR.email };
    const other = { ...adjacent, userId: randomUUID(), email: "another@ocw.test" };
    expect(adjacentLaunchAdmin([owner], owner.userId, VICTOR.email)).toBeUndefined();
    expect(adjacentLaunchAdmin([owner, adjacent], owner.userId, VICTOR.email)).toBe(adjacent.userId);
    for (const row of [
      { ...adjacent, status: "deactivated" as const },
      { ...adjacent, role: "developer" as const },
    ])
      expect(adjacentLaunchAdmin([owner, row], owner.userId, VICTOR.email)).toBeUndefined();
    for (const roster of [
      [owner, other],
      [owner, adjacent, other],
      [adjacent],
      [owner, { ...adjacent, email: null }],
    ]) {
      expect(() => adjacentLaunchAdmin(roster, owner.userId, VICTOR.email)).toThrow();
    }
  });

  it("rejects unsafe direct selection and missing live TLS readiness before private acquisition", async () => {
    const file = "e2e/tests/chat-work-zone.spec.ts";
    expect(() => checkArtifactArgs("web", {}, [file])).toThrow();
    const { withLaunchProof } = await import("./launch-browser.ts");
    const begin = vi.fn();
    for (const env of [
      {},
      { OCW_ART_PROOF: "1" },
      {
        OCW_ART_PROOF: "1",
        OCW_ART_PROFILE: "web",
        OCW_E2E_API_URL: "https://localhost:3990",
        OCW_E2E_BASE_URL: "https://localhost:3991",
      },
    ]) {
      await expect(withLaunchProof("web", begin, env)).rejects.toThrow(/artifact runner receipt/);
    }
    expect(begin).not.toHaveBeenCalled();
  });
  it("never starts on a claimed private run without the live TLS check", async () => {
    const { withLaunchProof } = await import("./launch-browser.ts");
    const begin = vi.fn();
    const root = mkdtempSync(join(realpathSync(tmpdir()), "launch-proof-"));
    try {
      claimArtifactRun(root);
      const ca = join(root, "proof", "ca.pem");
      const env = {
        OCW_ART_PROOF: "1",
        PRIVATE_RUN_DIR: root,
        OCW_ART_PROFILE: "web",
        OCW_ART_REVISION: randomBytes(32).toString("hex"),
        OCW_ART_BUILD: randomBytes(32).toString("hex"),
        OCW_ART_RUN: randomBytes(16).toString("hex"),
        OCW_ART_PIN: randomBytes(32).toString("base64"),
        NODE_EXTRA_CA_CERTS: ca,
        OCW_SETUP_TOKEN: randomUUID(),
        OCW_CELL_TOKEN: randomUUID(),
        OCW_E2E_ADMIN_EMAIL: "admin@ocw.test",
        OCW_E2E_ADMIN_PASSWORD: randomUUID(),
        OCW_E2E_API_URL: "http://127.0.0.1:6210",
        OCW_E2E_BASE_URL: "http://127.0.0.1:6211",
        OCW_S3_ENDPOINT: "https://127.0.0.1:6244",
        OCW_S3_PUBLIC_URL: "https://127.0.0.1:6244",
      };
      await expect(withLaunchProof("web", begin, env)).rejects.toThrow(/artifact runner receipt/);
      // A CA file, even in the correct location, cannot substitute for the live runner receipt.
      writeFileSync(ca, "synthetic-test-ca", { mode: 0o600, flag: "wx" });
      await expect(withLaunchProof("web", begin, env)).rejects.toThrow(/artifact runner receipt/);
      expect(begin).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("requires exactly one server-owned launch with the current origin, initiator and session", async () => {
    const { soleLaunch } = await import("./launch-browser.ts");
    expect(soleLaunch(target, [launch], []).id).toBe(messageId);
    for (const invalid of [
      { ...launch, threadId: randomUUID() },
      { ...launch, conversationId: randomUUID() },
      { ...launch, organizationId: randomUUID() },
      { ...launch, authorId: initiatorId },
      { ...launch, deletedAt: launch.createdAt },
      { ...launch, card: { ...launch.card, platformOwned: false } },
      { ...launch, card: { ...launch.card, workCard: { ...binding, initiatorId: randomUUID() } } },
      { ...launch, card: { ...launch.card, workCard: { ...binding, sessionId: randomUUID() } } },
    ])
      expect(() => soleLaunch(target, [invalid], [])).toThrow();
    expect(() => soleLaunch(target, [launch, { ...launch, id: randomUUID() }], [])).toThrow();
    expect(() => soleLaunch(target, [launch], [{ ...launch, threadId: null }])).toThrow();
  });
});

it("refuses partial, duplicated, unknown or unauthorised browser receipts", async () => {
  const { LaunchChecks } = await import("./launch-browser.ts");
  const series = new LaunchChecks();
  expect(() => series.record("unknown" as never)).toThrow();
  series.record("thread");
  expect(() => series.record("thread")).toThrow();
  expect(() => series.write("desktop", {})).toThrow(/incomplete/);
  const closed = new LaunchChecks();
  for (const key of LaunchChecks.stages) closed.record(key);
  expect(() => closed.write("desktop", {})).toThrow(/artifact runner receipt/);
  expect(() => closed.write("../web" as never, {})).toThrow();
});

describe("AI handoff", () => {
  it("checks the publisher, source, definitive result and exact version on every fresh projection", async () => {
    const { assertAiReturn } = await import("./launch-browser.ts");
    const artifactId = randomUUID(),
      resultId = randomUUID(),
      resultGeneration = randomUUID();
    const item = {
      artifactId,
      version: 2,
      filename: "report.txt",
      sizeBytes: 123,
      aiOrigin: { conversationId, messageId, generation },
    };
    const receipt = { messageId: resultId, generation: resultGeneration };
    const result = {
      ...launch,
      threadId: null,
      id: resultId,
      card: {
        kind: "artifact",
        platformOwned: true,
        decision: null,
        title: item.filename,
        status: "succeeded",
        actions: [],
        version: 1,
        updatedAt: launch.createdAt,
        fields: [{ label: "Size", value: "123 bytes" }],
        workCard: {
          kind: "result",
          sessionId,
          initiatorId,
          generation: resultGeneration,
          artifactId,
          artifactVersion: item.version,
        },
      },
    };
    const source = { ...launch, threadId: null };
    const expected = { organizationId, conversationId, sessionId, initiatorId, item, receipt };
    expect(assertAiReturn(expected, [source, result])).toBe(resultId);
    for (const wrong of [
      { conversationId: randomUUID() },
      { sessionId: randomUUID() },
      { initiatorId: randomUUID() },
      { item: { ...item, version: 1 } },
      { item: { ...item, artifactId: randomUUID() } },
      { item: { ...item, aiOrigin: { ...item.aiOrigin, messageId: randomUUID() } } },
      { receipt: { ...receipt, generation: randomUUID() } },
    ]) {
      expect(() => assertAiReturn({ ...expected, ...wrong }, [source, result])).toThrow();
    }
    for (const rows of [
      [source],
      [result],
      [source, result, { ...result, id: randomUUID() }],
      [source, { ...result, card: undefined }],
      [source, { ...result, deletedAt: launch.createdAt }],
    ]) {
      expect(() => assertAiReturn(expected, rows)).toThrow();
    }
  });
  it("keeps denied cases distinct from completed review and result delivery", async () => {
    const { LaunchChecks } = await import("./launch-browser.ts");
    for (const stage of [
      "review",
      "approval",
      "return",
      "download",
      "rejected",
      "withdrawn",
      "expired",
      "hostReplaced",
      "actorDisabled",
      "sourceEdited",
      "membershipRemoved",
      "swapped",
      "previewOnly",
      "downloadRuleLost",
      "sourceLost",
    ] as const) {
      expect(LaunchChecks.stages).toContain(stage);
    }
  });
});

it("never treats a launch decision as permission for a new host write", async () => {
  const { pendingWrite } = await import("./launch-browser.ts");
  const write = {
    workSessionId: sessionId,
    status: "pending",
    request: { tool: "Write", paths: ["notes/ocw-change-1.md"] },
    canDecide: true,
  };
  expect(pendingWrite(sessionId, [write])).toBe(true);
  for (const list of [
    [],
    [write, write],
    [{ ...write, workSessionId: randomUUID() }],
    [{ ...write, canDecide: false }],
    [{ ...write, status: "approved" }],
    [{ ...write, request: { ...write.request, tool: "Read" } }],
    [{ ...write, request: { ...write.request, paths: ["report.txt"] } }],
  ]) {
    expect(pendingWrite(sessionId, list)).toBe(false);
  }
});

it("binds a second launch to a thread in that same channel using two independent sessions", async () => {
  const { assertThreadPair } = await import("./launch-browser.ts");
  const threadSession = randomUUID();
  const channel = { ...launch, threadId: null };
  const reply = {
    ...launch,
    id: randomUUID(),
    card: {
      ...launch.card,
      workCard: { ...binding, sessionId: threadSession, generation: randomUUID() },
      actions: [
        { kind: "open", label: "Open session", target: `/work-zone/${threadSession}` },
        { kind: "follow", label: "Follow" },
      ],
    },
  };
  const pair = { ...target, source, threadSession };
  expect(assertThreadPair(pair, [channel], [reply], [])).toBe(reply.id);
  for (const wrong of [
    { ...reply, conversationId: randomUUID() },
    { ...reply, threadId: randomUUID() },
    { ...reply, id: messageId },
    launch,
  ]) {
    expect(() => assertThreadPair(pair, [channel], [wrong], [])).toThrow();
  }
  expect(() => assertThreadPair(pair, [channel], [reply], [reply])).toThrow();
});

it("counts only an acknowledged subscription to the exact launch channel on a replacement socket", async () => {
  const { launchSubscription } = await import("./launch-browser.ts");
  const ack = { op: "subscribed", topic: `conv:${conversationId}`, lastSeq: 2 };
  expect(launchSubscription(JSON.stringify(ack), conversationId)).toBe(true);
  for (const data of [
    Buffer.from(JSON.stringify(ack)),
    "{",
    JSON.stringify({ ...ack, topic: `ws:${conversationId}` }),
    JSON.stringify({ ...ack, topic: `conv:${randomUUID()}` }),
    JSON.stringify({ ...ack, op: "sub" }),
    JSON.stringify({ ...ack, lastSeq: -1 }),
  ])
    expect(launchSubscription(data, conversationId)).toBe(false);
});

it("requires management only on the reviewed AI creator and checks download independently", async () => {
  const { checkAiFileReview } = await import("./launch-browser.ts");
  const { WORK_SESSION_GRAINS: G } = await import("../../packages/contracts/src/permissions.ts");
  const creator = {
    userId: initiatorId,
    creator: true,
    sourceAccess: "owner" as const,
    permissions: [G.FULL_CONTROL, G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE],
  };
  const reader = {
    userId: randomUUID(),
    creator: false,
    sourceAccess: "chat" as const,
    permissions: [G.VIEW, G.PROMPT],
  };
  const ready = { ...creator, permissions: [...creator.permissions, G.FILES_DOWNLOAD] };
  expect(() => checkAiFileReview(initiatorId, [creator, reader], false)).not.toThrow();
  expect(() => checkAiFileReview(initiatorId, [ready, reader], true)).not.toThrow();
  expect(() => checkAiFileReview(initiatorId, [ready, reader], false)).toThrow();
  expect(() => checkAiFileReview(initiatorId, [creator, reader], true)).toThrow();
  expect(() => checkAiFileReview(reader.userId, [ready, reader], true)).toThrow();
  for (const required of creator.permissions) {
    const missing = creator.permissions.filter((p) => p !== required);
    expect(() =>
      checkAiFileReview(initiatorId, [{ ...creator, permissions: missing }, reader], false),
    ).toThrow();
  }
  for (const forbidden of ready.permissions)
    expect(() =>
      checkAiFileReview(initiatorId, [ready, { ...reader, permissions: [G.VIEW, forbidden] }], true),
    ).toThrow();
});

it("keeps the creation marker tied to the exact neutral notice, topic and root", async () => {
  const { launchNoticeId } = await import("./launch-browser.ts");
  const { card: _card, ...message } = launch;
  const data = { message, workCard: { messageId } };
  const event = {
    op: "ev",
    type: "message.created",
    seq: message.seq,
    topic: `conv:${conversationId}`,
    data,
  };
  expect(launchNoticeId(JSON.stringify(event), source)).toBe(messageId);
  const channel = { kind: "channel" as const, conversationId };
  expect(launchNoticeId(JSON.stringify(event), channel)).toBeUndefined();
  const root = { ...message, threadId: null };
  expect(launchNoticeId(JSON.stringify({ ...event, data: { ...data, message: root } }), channel)).toBe(
    messageId,
  );
  for (const other of [
    { ...event, type: "message.updated" },
    { ...event, topic: `conv:${randomUUID()}` },
    { ...event, op: "eph" },
    { ...event, seq: message.seq + 1 },
    { ...event, data: { message } },
    { ...event, data: { ...data, workCard: { messageId: randomUUID() } } },
    { ...event, data: { ...data, workCard: { messageId, title: "Extra" } } },
    ...[
      launch,
      root,
      { ...message, body: "Other" },
      { ...message, conversationId: randomUUID() },
      { ...message, threadId: randomUUID() },
      { ...message, authorId: randomUUID() },
    ].map((row) => ({
      ...event,
      data: { ...data, message: row },
    })),
  ])
    expect(launchNoticeId(JSON.stringify(other), source)).toBeUndefined();
  expect(launchNoticeId("{", source)).toBeUndefined();
  expect(launchNoticeId(Buffer.from(JSON.stringify(event)), source)).toBeUndefined();
});

it("recognizes an interrupted Follow after headers without treating a failed response as success", async () => {
  const { followResponse } = await import("./launch-browser.ts");
  const json = vi.fn(async () => {
    throw new Error("No body");
  });
  const response = { status: () => 200, json };
  expect(await followResponse(response, "net::ERR_ABORTED")).toBeNull();
  expect(json).not.toHaveBeenCalled();
  await expect(followResponse({ ...response, status: () => 403 }, "net::ERR_ABORTED")).rejects.toThrow();
  await expect(followResponse(response, "net::ERR_FAILED")).rejects.toThrow();
  await expect(followResponse(response, null)).rejects.toThrow("No body");
  const data = { sessionId, following: true };
  expect(await followResponse({ ...response, json: async () => data }, null)).toEqual({ status: 200, data });
});

it("checks the exact omission notice for small files and a bounded excerpt for longer files", async () => {
  const { checkCardPreview } = await import("./launch-browser.ts");
  const check = (textContent: string | null, size: number) => checkCardPreview({ textContent }, size);
  for (const n of [1, 25, 40]) {
    expect(check(`Short document (${n} bytes). Contents omitted.`, n)).toBe(true);
    expect(check("x", n)).toBe(false);
    expect(check(null, n)).toBe(false);
    expect(check(`Short document (${n + 1} bytes). Contents omitted.`, n)).toBe(false);
  }
  expect(check("Short document (41 bytes). Contents omitted.", 41)).toBe(false);
  expect(check("A sample\n…", 41)).toBe(true);
  expect(check(`${"a".repeat(37)}\n…`, 41)).toBe(false);
  expect(check(`${"é".repeat(2046)}\n…`, 8192)).toBe(true);
  expect(check(`${"é".repeat(2047)}\n…`, 8192)).toBe(false);
  expect(check("a".repeat(4096), 8192)).toBe(false);
});

it("accepts only a bound Follow or Unfollow after the API and button both change", async () => {
  const { checkFollowReceipt } = await import("./launch-browser.ts");
  const api = "https://127.0.0.1";
  const origin = { messageId, generation, revision: "a".repeat(64), version: 2 };
  const url = `${api}/api/v1/work-sessions/${sessionId}/follow`;
  const body = { origin };
  for (const on of [true, false]) {
    const target = { sessionId, on, api, origin };
    const method = on ? "PUT" : "DELETE";
    const observed = {
      url,
      method,
      body,
      requests: 1,
      before: !on,
      after: on,
      pressed: String(on),
      reply: { status: 200, data: { sessionId, following: on } },
      failure: null,
    };
    const cancelled = { ...observed, reply: null, failure: "net::ERR_ABORTED" };
    expect(checkFollowReceipt(target, observed)).toEqual(body);
    expect(checkFollowReceipt(target, cancelled)).toEqual(body);
    for (const invalid of [
      { ...observed, reply: { ...observed.reply, status: 404 } },
      { ...observed, reply: { status: 200, data: { sessionId, following: !on } } },
      { ...observed, reply: { status: 200, data: { sessionId: randomUUID(), following: on } } },
      { ...observed, reply: null },
      { ...cancelled, failure: "net::ERR_FAILED" },
      { ...cancelled, before: on },
      { ...cancelled, after: !on },
      { ...cancelled, pressed: String(!on) },
      { ...cancelled, requests: 2 },
      { ...cancelled, method: on ? "DELETE" : "PUT" },
      { ...cancelled, url: url.replace(sessionId, randomUUID()) },
      { ...cancelled, url: url.replace(api, "https://localhost") },
      { ...cancelled, url: `${url}?extra=1` },
      { ...cancelled, body: { origin, extra: true } },
      ...[
        { generation: randomUUID() },
        { messageId: randomUUID() },
        { version: 3 },
        { revision: "b".repeat(64) },
      ].map((change) => ({ ...cancelled, body: { origin: { ...origin, ...change } } })),
    ])
      expect(() => checkFollowReceipt(target, invalid)).toThrow();
  }
});

it("uses the phone sheet's own Home and arrow sequence and refuses ambiguous launch controls", async () => {
  const { launchSheetKeys } = await import("./launch-browser.ts");
  const launch = { launch: true, disabled: false };
  const rename = { launch: false, disabled: false };
  const unavailable = { launch: false, disabled: true };
  expect(launchSheetKeys([launch])).toEqual(["Home"]);
  expect(launchSheetKeys([rename, unavailable, launch, rename])).toEqual(["Home", "ArrowDown", "ArrowDown"]);
  for (const rows of [[], [rename], [{ ...launch, disabled: true }], [launch, rename, launch]])
    expect(() => launchSheetKeys(rows)).toThrow();
});

it("only accepts a shortened deadline recovered for the exact expired request and operation", async () => {
  const { checkExpiredReceipt } = await import("./launch-browser.ts");
  const now = Date.parse("2026-12-16T16:00:00Z");
  const stamp = (offset: number) => new Date(now + offset).toISOString();
  const operationId = randomUUID();
  const draft = {
    requestId: randomUUID(),
    sessionId,
    state: "pending" as const,
    revision: 1,
    expiresAt: stamp(90_000),
  };
  const closed = { ...draft, state: "expired" as const, revision: 2, expiresAt: stamp(-1000) };
  const read = { operationId, draft, closed, now };
  const lookup = `/api/v1/work-admissions/by-operation/${operationId}`;
  expect(() => checkExpiredReceipt(read, lookup, closed)).not.toThrow();
  for (const path of [
    `${lookup}?operation=${operationId}`,
    lookup.replace(operationId, randomUUID()),
    lookup.replace("by-operation/", ""),
  ])
    expect(() => checkExpiredReceipt(read, path, closed)).toThrow();
  for (const other of [
    { ...closed, requestId: randomUUID() },
    { ...closed, sessionId: randomUUID() },
    { ...closed, state: "pending" },
    { ...closed, state: "activated", activeSessionId: sessionId },
    { ...closed, revision: 1 },
    { ...closed, revision: 3 },
    { ...closed, expiresAt: stamp(-2000) },
    { ...closed, expiresAt: stamp(1) },
    { ...closed, expiresAt: draft.expiresAt },
    { ...closed, prompt: "extra" },
  ])
    expect(() => checkExpiredReceipt(read, lookup, other)).toThrow();
  for (const changed of [
    { expiresAt: draft.expiresAt },
    { expiresAt: stamp(1) },
    { revision: 1 },
    { state: "rejected" as const },
  ]) {
    const other = { ...closed, ...changed };
    expect(() => checkExpiredReceipt({ ...read, closed: other }, lookup, other)).toThrow();
  }
});
