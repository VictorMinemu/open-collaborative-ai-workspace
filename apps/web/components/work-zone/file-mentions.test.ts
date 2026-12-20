import { CreatePromptRequest, type WorkPrompt, type WorkPromptFileSelection } from "@ocw/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { preparePrompt, queuePromptOptions, workSessionScope, wzKeys } from "@/lib/workzone-queries";
import {
  composerActions,
  createFileMentionDraft,
  fileMentionAt,
  insertFileMention,
  suggestionKey,
  validateFileMentions,
} from "./file-mentions";
import { composerShortcut, firstSteerable, steerAvailability } from "./steer";

const generation = "80207978-1537-4586-9536-6f53b5119629";
const second = "90207978-1537-4586-9536-6f53b5119629";
const handle = "x".repeat(64);
const other = "y".repeat(64);
const refs = { checkoutGeneration: generation, handles: [handle, other] };
describe("file prompt intent", () => {
  it("sends only an eligible exact reference and never downgrades it to text", async () => {
    const qc = new QueryClient();
    const key = wzKeys.session(second);
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "author" },
      sessionId: "login",
    });
    const detail = {
      session: { id: second, projectId: "project", deviceId: "device", status: "idle", deviceOnline: true },
      viewerCan: ["work_session.prompt"],
      fileAccess: { sessionFiles: true, promptFileRefs: true, checkoutGeneration: generation },
    };
    const post = vi.spyOn(api, "post").mockResolvedValue({ id: second });
    const mutation = new MutationObserver(qc, queuePromptOptions(qc, second));
    const message = preparePrompt({
      body: "Review",
      hostFileRefs: refs,
      learningInput: { kind: "excluded" },
    });
    try {
      for (const replacement of [
        { fileAccess: undefined },
        { fileAccess: { ...detail.fileAccess, promptFileRefs: false } },
        { fileAccess: { ...detail.fileAccess, checkoutGeneration: second } },
        { session: { ...detail.session, deviceOnline: false } },
        { viewerCan: [] },
        { viewerState: "left_project" },
        { rightsPending: true },
      ]) {
        qc.setQueryData(key, { ...detail, ...replacement });
        await expect(mutation.mutate(message)).rejects.toThrow("Session unavailable");
      }
      expect(post).not.toHaveBeenCalled();
      qc.setQueryData(key, detail);
      await mutation.mutate(message);
      expect(post).toHaveBeenCalledOnce();
      expect(post).toHaveBeenCalledWith(
        `/api/v1/work-sessions/${second}/prompts`,
        expect.objectContaining({ body: message }),
      );
    } finally {
      qc.clear();
    }
  });

  it("binds one operation to the ordered handles, lease and ordinary text independently", () => {
    const input = { body: "Summarize this", learningInput: { kind: "excluded" } as const };
    const initial = preparePrompt({ ...input, hostFileRefs: refs });
    expect(CreatePromptRequest.parse(initial)).toEqual(initial);
    expect(preparePrompt({ ...input, hostFileRefs: { ...refs } }, initial)).toBe(initial);
    for (const replacement of [
      undefined,
      { ...refs, handles: [other, handle] },
      { ...refs, checkoutGeneration: second },
      { ...refs, handles: [handle] },
    ] as Array<WorkPromptFileSelection | undefined>) {
      const pending = preparePrompt(
        { ...input, ...(replacement ? { hostFileRefs: replacement } : {}) },
        initial,
      );
      expect(pending.operationId).not.toBe(initial.operationId);
      expect(pending.hostFileRefs).toEqual(replacement);
    }
    const text = preparePrompt({ body: "@docs/name.md hi@example.test" });
    expect(text).not.toHaveProperty("hostFileRefs");
  });
});

const picked = { path: "docs/Design 文.md", handle, expiresAt: "2050-01-01T00:00:00.000Z" };
afterEach(() => {
  vi.restoreAllMocks();
});
describe("a host file mention", () => {
  it("recognizes one active relative token at the caret and preserves the rest of the draft", () => {
    const text = "Keep\n@docs/De  the suffix";
    const end = text.indexOf("  ");
    const token = fileMentionAt(text, end, end);
    expect(token).toEqual({ start: 5, end, prefix: "docs/De" });
    expect(insertFileMention(text, token!)).toEqual({ text: "Keep\n  the suffix", caret: 5 });
    expect(insertFileMention(text.toUpperCase(), token!)).toBeUndefined();
    expect(fileMentionAt(text, end - 1, end)).toBeUndefined();
    for (const sample of [
      "mail@example.test",
      "@",
      "/model @docs",
      "see @/private",
      "@../docs",
      "docs/@foo",
      "@d@file",
      "@C:\\tmp",
      "@name\n",
    ]) {
      expect(fileMentionAt(sample, sample.length, sample.length)).toBeUndefined();
    }
  });
  it("revalidates at submit, sending only handles and excluding learning and hidden text", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({ files: [picked], truncated: false });
    const proof = await validateFileMentions(second, generation, [picked], new AbortController().signal);
    expect(proof).toEqual({ checkoutGeneration: generation, handles: [handle] });
    expect(post).toHaveBeenCalledWith(
      `/api/v1/work-sessions/${second}/files/lookup`,
      expect.objectContaining({ body: { kind: "validate", checkoutGeneration: generation, handle } }),
    );
    const input = preparePrompt({ body: "Read", hostFileRefs: proof, learningInput: { kind: "excluded" } });
    expect(CreatePromptRequest.parse(input)).toEqual(input);
    expect(JSON.stringify(input)).not.toContain(picked.path);
    expect(post).toHaveBeenCalledOnce();
  });
  it("refuses duplicate, expired or substituted targets and aborts a pending read", async () => {
    const post = vi.spyOn(api, "post");
    const validate = (files: (typeof picked)[], controller = new AbortController()) =>
      validateFileMentions(second, generation, files, controller.signal);
    for (const files of [
      [picked, picked],
      [picked, { ...picked, handle: other }],
      [{ ...picked, expiresAt: "2020-01-01T00:00:00.000Z" }],
    ]) {
      await expect(validate(files)).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ files: [{ ...picked, path: "docs/new.md" }], truncated: false });
    await expect(validate([picked])).rejects.toThrow();
    const pending = Promise.withResolvers<unknown>();
    post.mockReturnValueOnce(pending.promise);
    const controller = new AbortController();
    const late = validate([picked], controller);
    controller.abort();
    pending.resolve({ files: [picked], truncated: false });
    await expect(late).rejects.toThrow();
  });
});

describe("the composer keeps input paths separate", () => {
  const running = {
    status: "running" as const,
    steerable: true,
    deviceOnline: true,
    runtime: "claude-code" as const,
  };
  const base = {
    session: running,
    canPrompt: true,
    canConfigure: true,
    canQueue: true,
    canSteer: true,
    canReplace: true,
    current: true,
    canUpload: true,
    waiting: true,
    leftProject: false,
    text: "Review",
    folder: false,
  };
  it("keeps an authorized reference out of direct and empty-composer steering", () => {
    const prompt = {
      id: "q",
      status: "queued",
      attachments: [],
      authorAgent: null,
      hostFileRefs: {
        checkoutGeneration: generation,
        files: [{ path: picked.path, expiresAt: picked.expiresAt }],
      },
    } as unknown as WorkPrompt;
    expect(steerAvailability({ session: running, prompt, canPrompt: true })).toBe("files");
    expect(firstSteerable({ session: running, prompts: [prompt], canPrompt: true })).toBeNull();
    expect(composerShortcut({ mode: "ready", text: "", first: prompt })).toBe("none");
  });
  it("closes input, dictation, upload and shortcut paths on a read-only or pending session", () => {
    for (const denied of [
      { canPrompt: false, canConfigure: false },
      { current: false },
      { leftProject: true },
      { folder: true, folderActive: false },
      { session: { ...running, status: "archived" as const } },
    ]) {
      expect(composerActions({ ...base, ...denied })).toMatchObject({
        editable: false,
        send: false,
        dictate: false,
        attach: false,
        steer: false,
        replace: false,
        mention: false,
      });
    }
  });
  it("requires the matching grant for slash, queue, uploads, dictation and live control", () => {
    expect(composerActions({ ...base, canConfigure: false, text: " /model sonnet" }).send).toBe(false);
    expect(composerActions({ ...base, canPrompt: false, text: " /model sonnet" })).toMatchObject({
      send: true,
      dictate: false,
      attach: false,
      mention: false,
      steer: false,
    });
    expect(composerActions({ ...base, canPrompt: false, text: "/compact" }).send).toBe(false);
    expect(composerActions({ ...base, canQueue: false })).toMatchObject({
      send: false,
      steer: true,
      replace: false,
    });
    expect(composerActions({ ...base, canSteer: false, canUpload: false })).toMatchObject({
      send: true,
      attach: false,
      steer: false,
      dictate: true,
    });
    expect(
      composerActions({ ...base, session: { ...running, status: "host_offline", deviceOnline: false } }),
    ).toMatchObject({ editable: true, send: true, mention: false, steer: false, attach: false });
    expect(composerActions({ ...base, folder: true, folderActive: true })).toMatchObject({
      editable: true,
      send: true,
      mention: false,
      attach: false,
    });
  });
  it("handles suggestion navigation without taking over unmodified text editing", () => {
    const key = (key: string, extra: Partial<KeyboardEvent> = {}) => ({ key, ...extra }) as KeyboardEvent;
    expect(suggestionKey(key("ArrowUp"), 2, 0)).toEqual({ kind: "move", index: 1 });
    expect(suggestionKey(key("ArrowDown"), 2, 1)).toEqual({ kind: "move", index: 0 });
    expect(suggestionKey(key("Enter"), 2, 1)).toEqual({ kind: "select", index: 1 });
    expect(suggestionKey(key("Escape"), 2, 0)).toEqual({ kind: "dismiss" });
    expect(suggestionKey(key("Tab"), 2, 0)).toEqual({ kind: "leave" });
    for (const mod of [
      { shiftKey: true },
      { ctrlKey: true, shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { repeat: true },
      { defaultPrevented: true },
    ]) {
      expect(suggestionKey(key("Enter", mod), 2, 0)).toBeUndefined();
    }
    expect(suggestionKey(key("ArrowUp"), 0, 0)).toBeUndefined();
  });
});

describe("active draft checks", () => {
  it.each(["downgrade", "replacement", "expiry", "offline", "disconnect", "dismissal", "removal"])(
    "cancels validation on %s and never sends the remaining text by itself",
    async (reason) => {
      vi.useFakeTimers();
      const qc = new QueryClient();
      const key = wzKeys.session(second);
      const session = {
        id: second,
        projectId: "project",
        deviceId: "device",
        status: "idle",
        deviceOnline: true,
      };
      const fileAccess = { sessionFiles: true, promptFileRefs: true, checkoutGeneration: generation };
      const detail = { session, viewerCan: ["work_session.prompt"], fileAccess };
      qc.setQueryData(queryKeys.me, {
        organization: { id: "org" },
        user: { id: "author" },
        sessionId: "login",
      });
      qc.setQueryData(key, detail);
      const draft = createFileMentionDraft(qc, workSessionScope(qc, second), generation);
      const close = draft.mount();
      const hold = Promise.withResolvers<unknown>();
      const post = vi.spyOn(api, "post").mockReturnValueOnce(hold.promise);
      try {
        const candidate = { ...picked, expiresAt: new Date(Date.now() + 1000).toISOString() };
        expect(draft.add(candidate)).toBe(true);
        expect(draft.add(candidate)).toBe(false);
        const preflight = draft.validate(draft.read());
        if (reason === "replacement")
          qc.setQueryData(key, { ...detail, fileAccess: { ...fileAccess, checkoutGeneration: second } });
        if (reason === "downgrade")
          qc.setQueryData(key, { ...detail, fileAccess: { ...fileAccess, promptFileRefs: false } });
        if (reason === "expiry") await vi.advanceTimersByTimeAsync(1010);
        if (reason === "offline")
          qc.setQueryData(key, { ...detail, session: { ...session, deviceOnline: false } });
        if (reason === "disconnect") qc.setQueryData(key, { ...detail, rightsPending: true });
        if (reason === "dismissal") close?.();
        if (reason === "removal") draft.remove(handle);
        expect(draft.read()).toEqual([]);
        expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        hold.resolve({ files: [candidate], truncated: false });
        await expect(preflight).rejects.toThrow("Choose it again");
        qc.setQueryData(key, detail);
        expect(draft.read()).toEqual([]);
        expect(post).toHaveBeenCalledOnce();
        expect(post.mock.calls[0]?.[0]).toMatch(/\/files\/lookup$/u);
      } finally {
        hold.resolve(undefined);
        close?.();
        qc.clear();
        vi.useRealTimers();
      }
    },
  );
});
