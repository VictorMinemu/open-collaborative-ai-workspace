import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import { SessionEvent } from "../../packages/contracts/src/session-events";
import { createRecordingAdapter, waitForFirstWriter, withComposeHost } from "./artifact-desktop";
import { assertDelivery, assertLiveQueue, runScenarioA } from "./scenario-a";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("refuses a direct selection before opening a desktop, account or recording host", async () => {
  vi.stubEnv("OCW_ART_PROOF", undefined);
  const touch = vi.fn();
  await expect(runScenarioA({ newContext: touch } as unknown as Browser, 1440)).rejects.toThrow(
    "Invalid or expired artifact runner receipt",
  );
  await expect(withComposeHost({ runtime: touch } as never, touch)).rejects.toThrow(
    "Invalid or expired artifact runner receipt",
  );
  expect(touch).not.toHaveBeenCalled();
});

it("guards the Compose entry before registration or actor setup", async () => {
  vi.stubEnv("OCW_ART_PROOF", undefined);
  const register = vi.fn();
  vi.doMock("@playwright/test", () => ({ test: register }));
  try {
    await expect(import("../compose/scenario-a.spec")).rejects.toThrow(
      "Invalid or expired artifact runner receipt",
    );
    expect(register).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock("@playwright/test");
  }
});

it("streams once to joined readers and refuses a competing dispatch during the held turn", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "live-"));
  try {
    const recorder = await createRecordingAdapter(cwd);
    const events: SessionEvent[] = [];
    const sessionId = randomUUID();
    const first = { promptId: randomUUID(), text: "Review." };
    const next = { promptId: randomUUID(), text: "Check." };
    await recorder.start({ sessionId, cwd, permissionMode: "default" }, (event) =>
      events.push(SessionEvent.parse(event)),
    );
    expect(() => recorder.startSharedStream(first.promptId)).toThrow();
    await recorder.prompt(sessionId, first);
    expect(() => recorder.startSharedStream(next.promptId)).toThrow();
    const message = recorder.startSharedStream(first.promptId);
    expect(events.at(-1)).toMatchObject({ type: "assistant.delta", messageId: message });
    expect(() => recorder.startSharedStream(first.promptId)).toThrow();
    await expect(recorder.prompt(sessionId, next)).rejects.toThrow();
    expect(recorder.activeTurns()).toBe(1);
    expect(recorder.dispatches).toEqual([first.promptId]);
    expect(() => recorder.finishSharedStream(next.promptId)).toThrow();
    recorder.finishSharedStream(first.promptId);
    expect(events.at(-1)).toMatchObject({ type: "assistant.message", messageId: message });
    expect(() => recorder.finishSharedStream(first.promptId)).toThrow();
    expect(() => recorder.startSharedStream(first.promptId)).toThrow();
    expect(recorder.resultDigest).toBeUndefined();
    await recorder.stop(sessionId);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

it("waits for the signed host and the matching prompt start when the session reports running first", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "dispatch-"));
  try {
    const session = randomUUID(),
      owner = randomUUID(),
      id = randomUUID(),
      attemptId = randomUUID();
    const recorder = await createRecordingAdapter(cwd);
    await recorder.start({ sessionId: session, cwd, permissionMode: "default" }, () => {});
    const verify = vi.fn(async () => {});
    let reads = 0;
    const started = await waitForFirstWriter(
      { recorder, verify },
      async () => {
        reads++;
        if (reads === 2) await recorder.prompt(session, { promptId: id, text: "Review." });
        return {
          session: { id: session, status: "running" },
          prompts: [
            {
              id,
              authorUserId: owner,
              workSessionId: session,
              status: reads < 3 ? "dispatched" : "running",
              attemptId: reads < 3 ? undefined : attemptId,
            },
          ],
        };
      },
      session,
      owner,
    );
    expect(started).toEqual({ firstId: id, attempt: attemptId });
    expect(reads).toBe(3);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(recorder.activeTurns()).toBe(1);
    expect(recorder.dispatches).toEqual([id]);
    await recorder.stop(session);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

it("refuses a different session, author, dispatch or competing writer at startup", async () => {
  const session = randomUUID(),
    owner = randomUUID(),
    id = randomUUID(),
    attemptId = randomUUID();
  const recorder = { session, dispatches: [id], activeTurns: () => 1, stopped: false, finished: false };
  const verify = vi.fn(async () => {});
  const first = { id, authorUserId: owner, workSessionId: session, attemptId, status: "running" as const };
  const view = { session: { id: session, status: "running" as const }, prompts: [first] };
  for (const change of [
    { session: randomUUID() },
    { dispatches: [randomUUID()] },
    { dispatches: [id, id] },
    { activeTurns: () => 2 },
    { stopped: true },
  ]) {
    await expect(
      waitForFirstWriter({ recorder: { ...recorder, ...change }, verify }, async () => view, session, owner),
    ).rejects.toThrow("Invalid private desktop rehearsal");
  }
  for (const prompts of [
    [{ ...first, authorUserId: randomUUID() }],
    [{ ...first, workSessionId: randomUUID() }],
    [first, first],
  ]) {
    await expect(
      waitForFirstWriter({ recorder, verify }, async () => ({ ...view, prompts }), session, owner),
    ).rejects.toThrow("Invalid private desktop rehearsal");
  }
});

function live() {
  const owner = randomUUID();
  const controller = randomUUID();
  const first = randomUUID();
  const next = randomUUID();
  const shared = {
    session: randomUUID(),
    device: randomUUID(),
    attempt: randomUUID(),
    first,
    next,
    firstAuthor: owner,
    nextAuthor: controller,
    queued: 1,
    dispatched: false,
    messageSeq: 7,
    firstSeq: 3,
  };
  return { owner, controller, desktop: shared, web: { ...shared }, dispatches: [first], writers: 1 };
}
it("binds the same live attempt, answer and pending order to one writer and two authors", () => {
  const state = live();
  expect(() => assertLiveQueue(state)).not.toThrow();
  for (const patch of [
    { session: randomUUID() },
    { device: randomUUID() },
    { attempt: randomUUID() },
    { first: randomUUID() },
    { next: randomUUID() },
    { firstAuthor: state.controller },
    { nextAuthor: state.owner },
    { queued: 0 },
    { queued: 2 },
    { dispatched: true },
    { messageSeq: 9 },
    { firstSeq: 1 },
  ]) {
    for (const client of ["web", "desktop"] as const)
      expect(() => assertLiveQueue({ ...state, [client]: { ...state[client], ...patch } })).toThrow();
  }
  for (const patch of [
    { writers: 0 },
    { writers: 2 },
    { controller: state.owner },
    { dispatches: [state.desktop.next] },
    { dispatches: [state.desktop.first, state.desktop.next] },
  ])
    expect(() => assertLiveQueue({ ...state, ...patch })).toThrow();
});

it("binds one web decision, the two dispatched prompts and the posted result to the same live turn", () => {
  const turn = live();
  const receipt = {
    steps: Array.from({ length: 10 }, (_, n) => `A${n + 1}`),
    approver: turn.owner,
    decision: turn.owner,
    denied: 403,
    stale: 409,
    dispatches: [turn.desktop.first, turn.desktop.next],
    hostDigest: "a".repeat(64),
    ownerDigest: "a".repeat(64),
    controllerDigest: "a".repeat(64),
    channel: randomUUID(),
    artifact: randomUUID(),
    version: 1,
    nonReaderStatus: 404,
    revocationStatus: 404,
    revokedBytes: 0,
  };
  const result = {
    session: turn.desktop.session,
    channel: receipt.channel,
    artifact: receipt.artifact,
    version: receipt.version,
  };
  expect(assertDelivery(turn, receipt, result)).toMatchObject({
    caseId: "A",
    steps: receipt.steps,
    ownerId: turn.owner,
    controllerId: turn.controller,
    approverId: turn.owner,
    approvalClient: "web",
    sessionId: turn.desktop.session,
    revokedBytes: 0,
  });
  for (const patch of [
    { steps: receipt.steps.slice(1) },
    { steps: [...receipt.steps, "A10"] },
    { steps: [...receipt.steps].reverse() },
    { approver: turn.controller },
    { decision: turn.controller },
    { denied: 200 },
    { stale: 200 },
    { dispatches: [turn.desktop.next, turn.desktop.first] },
    { dispatches: [...receipt.dispatches, turn.desktop.next] },
    { hostDigest: "b".repeat(64) },
    { ownerDigest: "b".repeat(64) },
    { controllerDigest: "b".repeat(64) },
    { nonReaderStatus: 200 },
    { revocationStatus: 200 },
    { revokedBytes: 1 },
  ])
    expect(() => assertDelivery(turn, { ...receipt, ...patch }, result)).toThrow();
  for (const patch of [
    { channel: randomUUID() },
    { session: randomUUID() },
    { artifact: randomUUID() },
    { version: 2 },
  ])
    expect(() => assertDelivery(turn, receipt, { ...result, ...patch })).toThrow();
});

it("decides a separate control turn once and leaves no denied file behind", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "decision-"));
  try {
    const recorder = await createRecordingAdapter(cwd);
    const session = randomUUID();
    const first = randomUUID();
    const next = randomUUID();
    const probe = randomUUID();
    const events: SessionEvent[] = [];
    await recorder.start({ sessionId: session, cwd, permissionMode: "default" }, (event) =>
      events.push(SessionEvent.parse(event)),
    );
    expect(() => recorder.armDenial()).toThrow();
    await recorder.prompt(session, { promptId: first, text: "Review." });
    const approval = recorder.requestApproval(first, next);
    expect(recorder.resolveApproval(session, approval, "once")).toBe(true);
    await recorder.prompt(session, { promptId: next, text: "Check." });
    const digest = recorder.resultDigest;
    recorder.armDenial();
    expect(() => recorder.armDenial()).toThrow();
    await expect(recorder.prompt(session, { promptId: next, text: "Again." })).rejects.toThrow();
    await recorder.prompt(session, { promptId: probe, text: "Control." });
    const control = recorder.denialRequest;
    expect(control).toBeTruthy();
    if (!control) throw Error("Missing control");
    expect(control).not.toBe(approval);
    expect(recorder.resolveApproval(session, approval, "once")).toBe(false);
    expect(recorder.resolveApproval(session, control, "deny")).toBe(true);
    expect(recorder.resolveApproval(session, control, "once")).toBe(false);
    recorder.verifyDenial(probe, control);
    expect(() => recorder.verifyDenial(next, control)).toThrow();
    expect(recorder.resultDigest).toBe(digest);
    expect(recorder.dispatches).toEqual([first, next, probe]);
    expect(events.filter((e) => e.type === "approval.resolved" && e.decision === "deny")).toHaveLength(1);
    await recorder.stop(session);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});
