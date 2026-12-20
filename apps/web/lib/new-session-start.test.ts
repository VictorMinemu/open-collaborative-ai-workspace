import { CreatePromptRequest, type CreateWorkSessionRequest, Id } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import {
  type FirstPromptDraft,
  handOverFirstPrompt,
  RESTORED_FIRST_PROMPT_NOTICE,
  restoreDraft,
  takeFirstPromptDraft,
  useFirstPromptDraft,
} from "./first-prompt-draft";
import {
  type NewSessionStartDeps,
  newSessionStartApi,
  startNewSession,
  uploadingText,
} from "./new-session-start";

/**
 * Phase 07.22 (D-10, UI-SPEC R2): the files of a first prompt reach the session's first turn through ADR-0045's
 * prompt-files path (create → upload into the session's conversation → prompt with the ids), or are handed back
 * intact to the session composer. Nothing typed or attached is ever lost.
 */

const PROJECT = "01a11635-d6e7-7c87-9f17-0000000000a1";
const SESSION = "01a11635-d6e7-7c87-9f17-0000000000b1";
const CONVERSATION = "01a11635-d6e7-7c87-9f17-0000000000c1";
const ATT_A = "01a11635-d6e7-7c87-9f17-0000000000d1";
const ATT_B = "01a11635-d6e7-7c87-9f17-0000000000d2";

const request: CreateWorkSessionRequest = { projectId: PROJECT, runtime: "codex" };
const file = (name: string) => new File([`bytes of ${name}`], name, { type: "text/plain" });

function deps() {
  const ids = [ATT_A, ATT_B];
  return {
    create: vi.fn(async (_req: CreateWorkSessionRequest) => ({
      id: SESSION,
      conversationId: CONVERSATION,
    })),
    upload: vi.fn(async (_conversationId: string, _file: File) => ({ id: ids.shift() ?? "" })),
    prompt: vi.fn(async (_sessionId: string, _req: CreatePromptRequest) => undefined),
    handOver: vi.fn((_draft: FirstPromptDraft & { sessionId: string }) => undefined),
  } satisfies NewSessionStartDeps;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useFirstPromptDraft.setState({ drafts: {} });
});

describe("private admission receipts", () => {
  function tab() {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        get length() {
          return values.size;
        },
        key: (i: number) => Array.from(values.keys())[i] ?? null,
        setItem: (k: string, v: string) => values.set(k, v),
        removeItem: (k: string) => values.delete(k),
        getItem: (k: string) => values.get(k) ?? null,
      },
    });
    return values;
  }
  const receipt = {
    requestId: crypto.randomUUID(),
    sessionId: SESSION,
    state: "pending" as const,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revision: 1,
  };
  it("recovers a lost create reply after reload, withdraws at the observed revision, and starts a different intent", async () => {
    const { WorkLaunch, clearAdmissions } = await import("./work-admission");
    const stored = tab();
    stored.set("another.feature", "kept");
    const first = WorkLaunch.begin("viewer");
    const operationId = first.operationId;
    expect([...stored.values()]).toEqual(["kept", operationId]);
    const recovered = WorkLaunch.resume("viewer")!;
    const read = vi.spyOn(api, "get").mockResolvedValueOnce(receipt);
    expect(await recovered.status(new AbortController().signal)).toEqual(receipt);
    expect(read.mock.calls[0]?.[0]).toBe(`/api/v1/work-admissions/by-operation/${operationId}`);
    const cancel = vi.spyOn(api, "del").mockResolvedValue({ ok: true });
    await recovered.withdraw(1);
    expect(cancel).toHaveBeenCalledWith(
      `/api/v1/work-admissions/${receipt.requestId}`,
      expect.objectContaining({ body: { expectedRevision: 1 } }),
    );
    expect(WorkLaunch.resume("viewer")).toBeNull();
    const second = WorkLaunch.begin("viewer");
    expect(second.operationId).not.toEqual(operationId);
    first.forget();
    expect(WorkLaunch.resume("viewer")?.operationId).toBe(second.operationId);
    clearAdmissions();
    expect([...stored.entries()]).toEqual([["another.feature", "kept"]]);
  });
  it("reads by request after reconnect, rejects stale and mismatched receipts, and exposes only confirmed activation", async () => {
    const { WorkLaunch } = await import("./work-admission");
    const stored = tab();
    const launch = WorkLaunch.begin("viewer");
    launch.track(receipt);
    const accepted = { ...receipt, state: "accepted", revision: 2 };
    const approved = { ...receipt, state: "activated", revision: 4, activeSessionId: SESSION };
    const read = vi
      .spyOn(api, "get")
      .mockResolvedValueOnce(accepted)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ ...approved, requestId: crypto.randomUUID() })
      .mockResolvedValueOnce({ ...approved, sessionId: crypto.randomUUID() })
      .mockResolvedValueOnce({ ...approved, activeSessionId: crypto.randomUUID() })
      .mockResolvedValueOnce({ ...receipt, revision: 3, state: "promoting" })
      .mockResolvedValueOnce(approved);
    const status = () => launch.status(new AbortController().signal);
    await expect(status()).resolves.toEqual(accepted);
    expect(read.mock.calls[0]?.[0]).toBe(`/api/v1/work-admissions/${receipt.requestId}`);
    for (let i = 0; i < 4; i++) await expect(status()).rejects.toThrow();
    expect(stored.size).toBe(1);
    await expect(status()).resolves.toMatchObject({ state: "promoting" });
    await expect(status()).resolves.toEqual(approved);
    expect(stored.size).toBe(0);
  });
  it.each(["rejected", "withdrawn", "expired", "failed", "activated"])(
    "clears %s without a navigation target",
    async (state) => {
      const { WorkLaunch } = await import("./work-admission");
      tab();
      const launch = WorkLaunch.begin("viewer");
      vi.spyOn(api, "get").mockResolvedValue({ ...receipt, state });
      const result = await launch.status(new AbortController().signal);
      expect(result.activeSessionId).toBeUndefined();
      expect(WorkLaunch.resume("viewer")).toBeNull();
    },
  );
  it("discards an old viewer's response and never moves its operation to another workspace", async () => {
    const { WorkLaunch } = await import("./work-admission");
    tab();
    const launch = WorkLaunch.begin("viewer");
    const controller = new AbortController();
    vi.spyOn(api, "get").mockResolvedValue({ ...receipt, state: "activated", activeSessionId: SESSION });
    const reply = launch.status(controller.signal);
    controller.abort();
    await expect(reply).rejects.toThrow();
    expect(WorkLaunch.resume("other")).toBeNull();
    expect(WorkLaunch.resume("viewer")).toBeNull();
  });
});

describe("startNewSession", () => {
  const operationId = crypto.randomUUID();
  const reviewed: CreateWorkSessionRequest = {
    operationId,
    origin: {
      reviewId: crypto.randomUUID(),
      operationId,
      revision: 1,
      fingerprint: "a".repeat(64),
      confirmed: true,
    },
  };

  it("submits only the confirmed review and preserves its operation on retry", async () => {
    const d = deps();
    const input = { request: reviewed, body: "", files: [] };
    await expect(startNewSession(input, d)).resolves.toEqual({ sessionId: SESSION, restored: false });
    await startNewSession(input, d);
    expect(d.create.mock.calls).toEqual([[reviewed], [reviewed]]);
    expect(d.prompt).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
  });

  it.each([
    { body: "Different instructions", files: [] },
    { body: "Different instructions", files: [file("extra.txt")] },
    { body: "", files: [file("extra.txt")] },
  ])("requires a new review before adding a prompt or file to a reviewed start", async (extra) => {
    const d = deps();
    await expect(startNewSession({ request: reviewed, ...extra }, d)).rejects.toThrow("Review");
    expect(d.create).not.toHaveBeenCalled();
    expect(d.prompt).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
    expect(d.handOver).not.toHaveBeenCalled();
  });

  it("rejects a launch operation that no longer matches the confirmed review", async () => {
    const d = deps();
    const changed = { ...reviewed, operationId: crypto.randomUUID() };
    await expect(startNewSession({ request: changed, body: "", files: [] }, d)).rejects.toThrow("Review");
    expect(d.create).not.toHaveBeenCalled();
  });

  it("202 stays pending until the same session is admitted", async () => {
    const operationId = crypto.randomUUID();
    const receipt = {
      requestId: crypto.randomUUID(),
      sessionId: SESSION,
      revision: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      state: "pending" as const,
    };
    const attempt = { ...request, operationId };
    const d = { ...deps(), create: vi.fn(async () => receipt) };
    const result = await startNewSession({ request: attempt, body: "Review this", files: [] }, d);
    expect(result).toEqual({ pending: receipt, restored: false });
    expect(result).not.toHaveProperty("sessionId");
    expect(d.create).toHaveBeenCalledExactlyOnceWith({ ...attempt, prompt: "Review this" });
    expect(d.prompt).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
    const withFiles = await startNewSession(
      { request: attempt, body: "Review this", files: [file("private.txt")] },
      d,
    );
    expect(withFiles).toEqual(result);
    expect(d.create).toHaveBeenLastCalledWith(attempt);
    expect(d.upload).not.toHaveBeenCalled();
    expect(d.handOver).not.toHaveBeenCalled();
  });
  it("without files keeps today's single create request with the prompt", async () => {
    const d = deps();
    const onProgress = vi.fn();
    const result = await startNewSession(
      { request, body: "  Fix the login bug  ", files: [], onProgress },
      d,
    );
    expect(result).toEqual({ sessionId: SESSION, restored: false });
    expect(d.create).toHaveBeenCalledTimes(1);
    expect(d.create).toHaveBeenCalledWith({ ...request, prompt: "Fix the login bug" });
    expect(d.upload).not.toHaveBeenCalled();
    expect(d.prompt).not.toHaveBeenCalled();
    expect(d.handOver).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("without files and without text creates the session with no prompt", async () => {
    const d = deps();
    await startNewSession({ request: { ...request, prompt: "stale" }, body: "   ", files: [] }, d);
    expect(d.create).toHaveBeenCalledWith(request);
  });

  it("with files creates without the prompt, uploads each file to the session's conversation, then prompts", async () => {
    const order: string[] = [];
    const d = deps();
    d.create.mockImplementation(async () => {
      order.push("create");
      return { id: SESSION, conversationId: CONVERSATION };
    });
    const ids = [ATT_A, ATT_B];
    d.upload.mockImplementation(async (_c: string, f: File) => {
      order.push(`upload ${f.name}`);
      return { id: ids.shift() ?? "" };
    });
    d.prompt.mockImplementation(async () => {
      order.push("prompt");
    });
    const onProgress = vi.fn();
    const a = file("a.txt");
    const b = file("b.txt");
    const result = await startNewSession(
      { request: { ...request, prompt: "ignored" }, body: "Read these", files: [a, b], onProgress },
      d,
    );
    expect(result).toEqual({ sessionId: SESSION, restored: false });
    expect(order).toEqual(["create", "upload a.txt", "upload b.txt", "prompt"]);
    expect(d.create).toHaveBeenCalledWith(request);
    expect(d.upload).toHaveBeenNthCalledWith(1, CONVERSATION, a);
    expect(d.upload).toHaveBeenNthCalledWith(2, CONVERSATION, b);
    const operationId = Id.parse(d.prompt.mock.calls[0]?.[1].operationId);
    expect(d.prompt).toHaveBeenCalledExactlyOnceWith(SESSION, {
      body: "Read these",
      attachmentIds: [ATT_A, ATT_B],
      operationId,
    });
    expect(onProgress).toHaveBeenCalledWith("Uploading 2 files…");
    expect(d.handOver).not.toHaveBeenCalled();
  });

  it("keeps each attached prompt distinct from its admission and the next identical submission", async () => {
    const d = deps();
    const input = {
      request: { ...request, operationId: crypto.randomUUID() },
      body: "Read",
      files: [file("a.txt")],
    };
    await startNewSession(input, d);
    await startNewSession({ ...input, request: { ...request, operationId: crypto.randomUUID() } }, d);
    const keys = d.prompt.mock.calls.map(([, body]) => Id.parse(body.operationId));
    expect(keys).toHaveLength(2);
    expect(new Set([...keys, ...d.create.mock.calls.map(([body]) => body.operationId)]).size).toBe(4);
  });

  it("confirms a lost first-prompt response by operation without uploading or submitting twice", async () => {
    const d = deps();
    const write = vi.spyOn(api, "post").mockRejectedValue(new ApiRequestError(0, "network_error", "Lost"));
    const read = vi.spyOn(api, "get").mockImplementation(async () => {
      const { operationId } = CreatePromptRequest.parse(write.mock.calls[0]?.[1]?.body);
      return { session: { id: SESSION }, prompts: [{ workSessionId: SESSION, operationId }] };
    });
    const result = await startNewSession(
      { request, body: "Read these", files: [file("a.txt")] },
      { ...d, prompt: newSessionStartApi.prompt },
    );
    expect(result).toEqual({ sessionId: SESSION, restored: false });
    expect(write).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/work-sessions/${SESSION}`,
      expect.objectContaining({ schema: expect.anything() }),
    );
    expect(d.upload).toHaveBeenCalledTimes(1);
    expect(d.handOver).not.toHaveBeenCalled();
  });

  it.each([0, 409])("keeps the draft after an unconfirmed first prompt (%i)", async (status) => {
    const d = deps();
    const write = vi
      .spyOn(api, "post")
      .mockRejectedValue(new ApiRequestError(status, "conflict", "Not confirmed"));
    const read = vi.spyOn(api, "get").mockResolvedValue({
      session: { id: SESSION },
      prompts: [{ workSessionId: SESSION, operationId: crypto.randomUUID(), body: "Read these" }],
    });
    const result = await startNewSession(
      { request, body: "Read these", files: [file("a.txt")] },
      { ...d, prompt: newSessionStartApi.prompt },
    );
    expect(result).toEqual({ sessionId: SESSION, restored: true });
    expect(write).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(status === 409 ? 0 : 1);
    expect(d.handOver).toHaveBeenCalledTimes(1);
  });

  it("says 'Uploading 1 file…' for one file", async () => {
    const onProgress = vi.fn();
    await startNewSession({ request, body: "One", files: [file("a.txt")], onProgress }, deps());
    expect(onProgress).toHaveBeenCalledWith("Uploading 1 file…");
    expect(uploadingText(1)).toBe("Uploading 1 file…");
    expect(uploadingText(3)).toBe("Uploading 3 files…");
  });

  it("hands the text and every file back when an upload fails after the session exists", async () => {
    const d = deps();
    let n = 0;
    d.upload.mockImplementation(async () => {
      n++;
      if (n === 2) throw new ApiRequestError(0, "network_error", "Upload failed");
      return { id: ATT_A };
    });
    const a = file("a.txt");
    const b = file("b.txt");
    const result = await startNewSession({ request, body: "Read these", files: [a, b] }, d);
    expect(result).toEqual({ sessionId: SESSION, restored: true });
    expect(d.prompt).not.toHaveBeenCalled();
    expect(d.handOver).toHaveBeenCalledTimes(1);
    const draft = d.handOver.mock.calls[0]?.[0];
    expect(draft?.sessionId).toBe(SESSION);
    expect(draft?.body).toBe("Read these");
    expect(draft?.files).toEqual([a, b]);
    expect(draft?.reason).toBe("Can't reach the server. Check that the API is running.");
  });

  it("hands everything back with the API's reason when the prompt is refused (409 runtime_too_old)", async () => {
    const d = deps();
    d.prompt.mockRejectedValue(
      new ApiRequestError(409, "runtime_too_old", "Update the runtime on this device to send files."),
    );
    const a = file("a.txt");
    const b = file("b.txt");
    const result = await startNewSession({ request, body: "Read these", files: [a, b] }, d);
    expect(result).toEqual({ sessionId: SESSION, restored: true });
    expect(d.handOver).toHaveBeenCalledWith({
      sessionId: SESSION,
      body: "Read these",
      files: [a, b],
      reason: "Update the runtime on this device to send files.",
    });
  });

  it("throws when the create fails and hands nothing over, so the dialog keeps its state", async () => {
    const d = deps();
    d.create.mockRejectedValue(new ApiRequestError(403, "forbidden", "You can't start a session here."));
    await expect(startNewSession({ request, body: "Read", files: [file("a.txt")] }, d)).rejects.toThrow(
      "You can't start a session here.",
    );
    expect(d.upload).not.toHaveBeenCalled();
    expect(d.prompt).not.toHaveBeenCalled();
    expect(d.handOver).not.toHaveBeenCalled();
  });

  it("refuses files without a message before creating anything (a prompt needs its text)", async () => {
    const d = deps();
    await expect(startNewSession({ request, body: "  ", files: [file("a.txt")] }, d)).rejects.toThrow(
      "Write a message to send with the files",
    );
    expect(d.create).not.toHaveBeenCalled();
  });

  it("hands over through the draft store by default", async () => {
    const { handOver: _unused, ...rest } = deps();
    rest.prompt.mockRejectedValue(new Error("boom"));
    const a = file("a.txt");
    const result = await startNewSession({ request, body: "Read", files: [a] }, rest);
    expect(result.restored).toBe(true);
    expect(takeFirstPromptDraft(SESSION)).toEqual({ body: "Read", files: [a], reason: "boom" });
  });
});

describe("first prompt draft store", () => {
  it("returns a handed-over draft once, then undefined", () => {
    const a = file("a.txt");
    handOverFirstPrompt({ sessionId: SESSION, body: "Hello", files: [a], reason: "Upload failed" });
    expect(takeFirstPromptDraft("01a11635-d6e7-7c87-9f17-0000000000ff")).toBeUndefined();
    expect(takeFirstPromptDraft(SESSION)).toEqual({ body: "Hello", files: [a], reason: "Upload failed" });
    expect(takeFirstPromptDraft(SESSION)).toBeUndefined();
  });

  it("omits the reason when none was given", () => {
    handOverFirstPrompt({ sessionId: SESSION, body: "Hello", files: [] });
    expect(takeFirstPromptDraft(SESSION)).toEqual({ body: "Hello", files: [] });
  });
});

describe("restoreDraft (the session composer's one-time restore)", () => {
  const sinks = () => ({ setText: vi.fn(), queueFiles: vi.fn(), toast: vi.fn() });

  it("puts the text in the editor, queues every file and says so once", () => {
    const a = file("a.txt");
    const b = file("b.txt");
    const s = sinks();
    restoreDraft({ body: "Read these", files: [a, b], reason: "Upload failed" }, s);
    expect(s.setText).toHaveBeenCalledExactlyOnceWith("Read these");
    expect(s.queueFiles).toHaveBeenCalledExactlyOnceWith([a, b]);
    expect(s.toast).toHaveBeenCalledExactlyOnceWith(RESTORED_FIRST_PROMPT_NOTICE, "Upload failed");
    expect(RESTORED_FIRST_PROMPT_NOTICE).toBe("Your files didn't upload. They're back in the message box.");
  });

  it("does nothing without a draft", () => {
    const s = sinks();
    restoreDraft(undefined, s);
    expect(s.setText).not.toHaveBeenCalled();
    expect(s.queueFiles).not.toHaveBeenCalled();
    expect(s.toast).not.toHaveBeenCalled();
  });

  it("restores a handed-over draft exactly once through the store", () => {
    const a = file("a.txt");
    handOverFirstPrompt({ sessionId: SESSION, body: "Hello", files: [a] });
    const s = sinks();
    restoreDraft(takeFirstPromptDraft(SESSION), s);
    restoreDraft(takeFirstPromptDraft(SESSION), s);
    expect(s.setText).toHaveBeenCalledTimes(1);
    expect(s.queueFiles).toHaveBeenCalledTimes(1);
    expect(s.toast).toHaveBeenCalledExactlyOnceWith(RESTORED_FIRST_PROMPT_NOTICE, undefined);
  });
});
