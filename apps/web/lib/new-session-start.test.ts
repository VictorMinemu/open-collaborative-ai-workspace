import type { CreatePromptRequest, CreateWorkSessionRequest } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import {
  type FirstPromptDraft,
  handOverFirstPrompt,
  RESTORED_FIRST_PROMPT_NOTICE,
  restoreDraft,
  takeFirstPromptDraft,
  useFirstPromptDraft,
} from "./first-prompt-draft";
import { type NewSessionStartDeps, startNewSession, uploadingText } from "./new-session-start";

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
  useFirstPromptDraft.setState({ drafts: {} });
});

describe("startNewSession", () => {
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
    expect(d.prompt).toHaveBeenCalledWith(SESSION, { body: "Read these", attachmentIds: [ATT_A, ATT_B] });
    expect(onProgress).toHaveBeenCalledWith("Uploading 2 files…");
    expect(d.handOver).not.toHaveBeenCalled();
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
