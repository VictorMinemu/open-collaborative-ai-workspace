import { randomUUID } from "node:crypto";
import {
  WorkLaunchReview,
  WorkLaunchReviewRef,
  type WorkLaunchReviewRequest,
  type WorkSessionDraft,
} from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import { startNewSession } from "./new-session-start";
import { WorkLaunch } from "./work-admission";

const source = { kind: "ai_chat", conversationId: randomUUID() } as const;
const choice = {
  viewerId: randomUUID(),
  hostId: randomUUID(),
  deviceId: randomUUID(),
  projectId: randomUUID(),
  deviceName: "Lab",
  projectName: "Letters",
  runtime: "codex",
  settings: { model: "gpt", permissionMode: "default" },
  task: "Write a release plan",
  extraReaders: [],
} as const;
const bystander = randomUUID();
const proposed = "Summarize the release.";
const edited = "Only the last two changes.\nKeep trailing whitespace. ";
const answer = (input: WorkLaunchReviewRequest) =>
  WorkLaunchReview.parse({
    operationId: input.operationId,
    reviewId: randomUUID(),
    revision: 1,
    fingerprint: "a".repeat(64),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    source: input.source,
    projectId: input.projectId,
    deviceId: input.deviceId,
    task: input.task,
    runtime: input.runtime,
    settings: { ...input.settings, contextWindow: null, effort: null, fastMode: false },
    readers: [
      {
        userId: choice.viewerId,
        displayName: "Sam Lee",
        creator: true,
        host: false,
        administrator: true,
        reason: "owner",
        sourceAccess: "owner",
        template: "owner",
        permissions: ["work_session.read", "work_session.prompt"],
      },
      {
        userId: choice.hostId,
        displayName: "Sam Lee",
        creator: false,
        host: true,
        administrator: false,
        reason: "device_owner",
        sourceAccess: "view",
        template: "viewer",
        permissions: ["work_session.read"],
      },
    ],
    adminAccess: true,
    requiresHostConsent: true,
    summary: input.summary ?? proposed,
    attribution: [
      { messageId: randomUUID(), author: { kind: "user", userId: bystander }, revision: "b".repeat(64) },
    ],
    omitted: [{ userId: bystander, displayName: "Sam Lee", access: "chat" }],
    tainted: true,
  });
const receipt: WorkSessionDraft = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  state: "pending",
  revision: 1,
  expiresAt: new Date(Date.now() + 60000).toISOString(),
};
function setup() {
  const calls: WorkLaunchReviewRequest[] = [];
  const post = vi.spyOn(api, "post").mockImplementation(async (_url, opts) => {
    const body = opts?.body as WorkLaunchReviewRequest;
    calls.push(body);
    return answer(body);
  });
  return { calls, post };
}
async function getIntent() {
  const { LaunchIntent } = await import("./work-launch");
  return new LaunchIntent(source);
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("requires a fresh review of the exact changed summary and binds the old reference once", async () => {
  const { calls } = setup();
  const intent = await getIntent();
  const first = await intent.review(choice);
  intent.edit();
  expect(() => intent.confirm(choice, first)).toThrow();
  const changed = await intent.review(choice, edited);
  const { reviewId, revision, operationId, fingerprint } = first;
  expect(calls[1]).toMatchObject({
    summary: edited,
    previousReview: WorkLaunchReviewRef.parse({ reviewId, revision, operationId, fingerprint }),
  });
  expect(changed.operationId).not.toBe(first.operationId);
  expect(changed.summary).toBe(edited);
  expect(() => intent.confirm(choice, first)).toThrow();
  expect(() => intent.confirm({ ...choice, extraReaders: [bystander] }, changed)).toThrow();
  expect(() => intent.confirm({ ...choice, hostId: bystander }, changed)).toThrow();
  expect(() => intent.confirm({ ...choice, viewerId: bystander }, changed)).toThrow();
  expect(() =>
    intent.confirm({ ...choice, settings: { ...choice.settings, model: "other" } }, changed),
  ).toThrow();
  const request = intent.confirm(choice, changed);
  expect(request.origin).toMatchObject({
    reviewId: changed.reviewId,
    operationId: changed.operationId,
    confirmed: true,
  });
  expect(Object.keys(request).sort()).toEqual(["operationId", "origin"]);
});

it.each(["", "   ", `read ${"a".repeat(4001)}`, "Go to https://example.org", "<p>plain text only</p>"])(
  "refuses invalid summary edits before any mutation %#",
  async (text) => {
    const { post } = setup();
    const intent = await getIntent();
    const first = await intent.review(choice);
    await expect(intent.review(choice, text)).rejects.toThrow();
    expect(() => intent.confirm(choice, first)).toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  },
);
it("requires a current proposal before reviewing an edit and refuses full access and empty tasks", async () => {
  const { post } = setup();
  const intent = await getIntent();
  await expect(intent.review(choice, edited)).rejects.toThrow();
  await expect(
    intent.review({ ...choice, settings: { ...choice.settings, permissionMode: "fullAccess" } }),
  ).rejects.toThrow();
  await expect(intent.review({ ...choice, task: " " })).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});
it("reuses the same operation and predecessor after a lost response", async () => {
  const { post } = setup();
  const intent = await getIntent();
  const first = await intent.review(choice);
  post.mockRejectedValueOnce(new ApiRequestError(0, "offline", "Connection lost"));
  await expect(intent.review(choice, edited)).rejects.toThrow();
  expect(() => intent.confirm(choice, first)).toThrow();
  const second = await intent.review(choice, edited);
  expect(post.mock.calls[2]?.[1]?.body).toEqual(post.mock.calls[1]?.[1]?.body);
  expect(intent.confirm(choice, second).operationId).toBe(second.operationId);
});
it.each(["summary", "fingerprint", "revision", "permissions", "source", "task", "reader"] as const)(
  "discards a mutated %s before creation",
  async (key) => {
    setup();
    const intent = await getIntent();
    const r = await intent.review(choice);
    if (key === "summary") r.summary = edited;
    if (key === "fingerprint") r.fingerprint = "c".repeat(64);
    if (key === "revision") r.revision++;
    if (key === "permissions") r.readers[0]?.permissions.push("work_session.cancel");
    if (key === "source") r.source.conversationId = randomUUID();
    if (key === "task") r.task = "Altered";
    if (key === "reader") r.readers[0]!.displayName = "Someone else";
    expect(() => intent.confirm(choice, r)).toThrow();
  },
);
it("ignores a late review if the workspace, login or conversation disappears", async () => {
  const { post } = setup();
  const intent = await getIntent();
  const promise = intent.review(choice);
  intent.discard();
  await expect(promise).rejects.toThrow();
  expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await expect(intent.review(choice, edited)).rejects.toThrow();
});
it("invalidates expired reviews even if the visible timer has not fired", async () => {
  vi.useFakeTimers();
  setup();
  const intent = await getIntent();
  const r = await intent.review(choice);
  vi.advanceTimersByTime(61000);
  expect(() => intent.confirm(choice, r)).toThrow();
  await expect(intent.review(choice, edited)).rejects.toThrow();
  const next = await intent.review(choice);
  expect(next.operationId).not.toBe(r.operationId);
});
it("does not accept a replacement summary from a stale server response", async () => {
  const { post } = setup();
  const intent = await getIntent();
  const first = await intent.review(choice);
  post.mockImplementationOnce(async (_url, opts) => ({
    ...answer(opts?.body as WorkLaunchReviewRequest),
    summary: "Different work",
  }));
  await expect(intent.review(choice, edited)).rejects.toThrow();
  expect(() => intent.confirm(choice, first)).toThrow();
});
it.each(["rejected", "expired", "failed", "withdrawn"] as const)(
  "never opens a reserved session when %s",
  async (state) => {
    setup();
    const intent = await getIntent();
    const r = await intent.review(choice);
    const request = intent.confirm(choice, r);
    const launch = WorkLaunch.begin("viewer", request.operationId);
    const create = vi.fn().mockResolvedValue(receipt);
    const prompt = vi.fn();
    const started = await startNewSession(
      { request, files: [], body: "" },
      { create, upload: vi.fn(), prompt },
    );
    expect(started).toEqual({ pending: receipt, restored: false });
    launch.track(receipt);
    vi.spyOn(api, "get").mockResolvedValue({ ...receipt, state, revision: 2 });
    const result = await launch.status(new AbortController().signal);
    expect(result.activeSessionId).toBeUndefined();
    expect(launch.settled).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveBeenCalled();
  },
);
it("checks by operation after a lost create and only opens a live activation", async () => {
  setup();
  const intent = await getIntent();
  const request = intent.confirm(choice, await intent.review(choice));
  const launch = WorkLaunch.begin("viewer", request.operationId);
  const create = vi.fn().mockRejectedValue(new ApiRequestError(0, "network", "Connection lost"));
  await expect(
    startNewSession({ request, files: [], body: "" }, { create, prompt: vi.fn(), upload: vi.fn() }),
  ).rejects.toThrow();
  const read = vi
    .spyOn(api, "get")
    .mockResolvedValueOnce(receipt)
    .mockResolvedValueOnce({ ...receipt, state: "accepted", revision: 2 })
    .mockResolvedValueOnce({ ...receipt, state: "promoting", revision: 3 })
    .mockResolvedValueOnce({
      ...receipt,
      state: "activated",
      revision: 4,
      activeSessionId: receipt.sessionId,
    });
  const check = () => launch.status(new AbortController().signal);
  for (let i = 0; i < 3; i++) expect((await check()).activeSessionId).toBeUndefined();
  expect((await check()).activeSessionId).toBe(receipt.sessionId);
  expect(read.mock.calls[0]?.[0]).toBe(`/api/v1/work-admissions/by-operation/${request.operationId}`);
  expect(create).toHaveBeenCalledTimes(1);
});
it("withdraws a pending review only at its current version", async () => {
  setup();
  const intent = await getIntent();
  const { operationId } = intent.confirm(choice, await intent.review(choice));
  const launch = WorkLaunch.begin("viewer", operationId);
  launch.track(receipt);
  const del = vi.spyOn(api, "del").mockResolvedValue({ ok: true });
  await expect(launch.withdraw(2)).rejects.toThrow();
  await launch.withdraw(1);
  expect(del).toHaveBeenCalledWith(
    `/api/v1/work-admissions/${receipt.requestId}`,
    expect.objectContaining({ body: { expectedRevision: 1 } }),
  );
  expect(launch.settled).toBe(true);
});

it("requires each contributing person to resolve to a current named participant", async () => {
  const { post } = setup();
  const intent = await getIntent();
  post.mockImplementationOnce(async (_url, opts) => ({
    ...answer(opts?.body as WorkLaunchReviewRequest),
    omitted: [],
  }));
  await expect(intent.review(choice)).rejects.toThrow();
});
