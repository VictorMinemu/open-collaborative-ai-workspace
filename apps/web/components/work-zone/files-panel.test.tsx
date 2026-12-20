import type { WorkSessionFileAccess, WorkSessionFileLookupResult } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { SessionEditorInput } from "@/lib/desktop";
import { createSessionFileLookup, type FileLookupState } from "@/lib/work-session-files";
import { FilesView } from "./files-panel";
import { prepareSessionEditors } from "./open-in-editor";
import { panelTabsOf, restoreSessionPanel } from "./session-panels";

const name = "docs/Design 文.md";
const file = { path: name, handle: "p".repeat(64), expiresAt: new Date(Date.now() + 240000).toISOString() };
const access: WorkSessionFileAccess = {
  sessionFiles: true,
  promptFileRefs: true,
  checkoutGeneration: "00a11635-d6e7-7c87-9f17-0000000000c2",
};
const scope = {
  id: "00a11635-d6e7-7c87-9f17-0000000000c1",
  generation: 1,
  login: 1,
  viewer: "member",
  signal: new AbortController().signal,
  current: () => true,
};
const view = (state: FileLookupState, canMention = true) =>
  renderToStaticMarkup(
    <FilesView
      state={state}
      canMention={canMention}
      change={() => {}}
      clear={() => {}}
      select={() => {}}
      retry={() => {}}
    />,
  );
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the checkout Files panel", () => {
  it("offers Share only for one live, authorized host selection with an eligible recipient", () => {
    const recipient = { userId: "00a11635-d6e7-7c87-9f17-0000000000c3", name: "Teammate" };
    const ready = {
      mode: "encrypted_only",
      retentionDays: 30,
      policyRevision: 2,
      checkoutGeneration: access.checkoutGeneration,
      recipientIds: [recipient.userId],
    } as const;
    const publish = vi.fn();
    function selected(
      policy: typeof ready | { mode: "disabled" } | undefined,
      choice = file,
      current = true,
    ) {
      return renderToStaticMarkup(
        <FilesView
          state={{ status: "selected", prefix: "docs/", file: choice }}
          editor={{
            scope: { ...scope, current: () => current },
            checkoutGeneration: access.checkoutGeneration,
          }}
          sharing={{
            policy:
              policy &&
              ("recipientIds" in policy ? { ...policy, recipientIds: [...policy.recipientIds] } : policy),
            participants: [recipient],
            publish,
            pending: false,
          }}
          canMention={false}
          change={() => {}}
          clear={() => {}}
          select={() => {}}
          retry={() => {}}
        />,
      );
    }
    expect(selected(ready)).toContain("Share file");
    expect(selected(ready)).not.toContain(file.handle);
    expect(selected(ready, { ...file, expiresAt: new Date(0).toISOString() })).not.toContain("Share file");
    expect(selected(ready, { ...file, path: "docs/example.html" })).not.toContain("Share file");
    expect(selected(ready, file, false)).not.toContain("Share file");
    expect(selected(undefined)).not.toContain("Share file");
    expect(selected({ mode: "disabled" })).toMatch(/storage is disabled/i);
    expect(publish).not.toHaveBeenCalled();
  });

  it("uses one selector and never persists a Files preference", () => {
    expect(panelTabsOf(undefined, false, false, false, true)).toEqual(["queue", "files"]);
    expect(panelTabsOf(undefined, false, false, false, false)).toEqual(["queue"]);
    expect(restoreSessionPanel("files", ["queue", "files"])).toBeNull();
  });

  it("uses a single debounced search and a fresh exact check for a clean Unicode file", async () => {
    vi.useFakeTimers();
    const response: WorkSessionFileLookupResult = { files: [file], truncated: false };
    const request = vi.spyOn(api, "post").mockResolvedValue(response);
    const lookup = createSessionFileLookup(scope, access.checkoutGeneration);
    const close = lookup.open();
    try {
      const initial = view(lookup.read());
      expect(initial).toContain("Search files");
      expect(request).not.toHaveBeenCalled();
      lookup.change("do");
      lookup.change("docs/");
      expect(view(lookup.read())).toContain("Searching");
      await vi.advanceTimersByTimeAsync(350);
      expect(request).toHaveBeenCalledOnce();
      const path = `/api/v1/work-sessions/${scope.id}/files/lookup`;
      expect(request).toHaveBeenCalledWith(
        path,
        expect.objectContaining({
          body: { kind: "search", prefix: "docs/", checkoutGeneration: access.checkoutGeneration },
          signal: expect.any(AbortSignal),
        }),
      );
      const html = view(lookup.read());
      expect(html).toContain(name);
      expect(html).toContain("1 file");
      expect(html).not.toMatch(/href=|download=|src=|<iframe|<a /);
      expect(html).not.toContain(file.handle);
      expect(html).not.toContain(access.checkoutGeneration);
      await lookup.select(file.handle);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenLastCalledWith(
        path,
        expect.objectContaining({
          body: { kind: "validate", handle: file.handle, checkoutGeneration: access.checkoutGeneration },
        }),
      );
      const chosen = view(lookup.read());
      expect(chosen).toContain("Selected file");
      expect(chosen).toContain(name);
      expect(chosen).toContain("Clear selection");
      expect(chosen).toContain("Available for a prompt reference");
      expect(view(lookup.read(), false)).not.toMatch(/mention|prompt reference|insert|download/i);
      lookup.clear();
      expect(view(lookup.read())).not.toContain(name);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  });
  it("shows a bounded partial list and distinguishes failures without showing stale results", () => {
    const visible = view({ status: "ready", prefix: "docs/", files: [file], truncated: true });
    expect(visible).toContain("Refine your search");
    for (const [status, message] of [
      ["empty", "No matching files"],
      ["expired", "expired"],
      ["refused", "Access denied"],
      ["offline", "offline"],
      ["unavailable", "File lookup is unavailable"],
      ["invalid", "relative path"],
    ] as const) {
      const html = view({ status, prefix: "docs/" });
      expect(html).toContain(message);
      expect(html).not.toContain(name);
      expect(html).not.toContain("1 file");
      if (status === "unavailable") expect(html).toContain("Retry");
    }
  });
});

describe("exact current file editor choices", () => {
  it("checks handlers serially and opens only the selected eligible destination once", async () => {
    const first = Promise.withResolvers<{ status: "available" }>();
    const launched = vi.fn();
    const invoke = vi.fn(async (input: SessionEditorInput) => {
      if (input.kind === "editorOpen") {
        launched(input.editor);
        return { status: "opened" } as const;
      }
      return first.promise;
    });
    const result = prepareSessionEditors(scope, access.checkoutGeneration, file, invoke, () => true);
    expect(invoke).toHaveBeenCalledOnce();
    first.resolve({ status: "available" });
    const choices = await result;
    expect(choices.entries.map((e) => e.editor)).toEqual(["vscode", "cursor"]);
    expect(new Set(choices.entries.map((e) => e.actionId)).size).toBe(2);
    expect(JSON.stringify(choices.entries)).not.toContain(file.handle);
    expect(launched).not.toHaveBeenCalled();
    const cursor = choices.entries[1]!;
    const opened = choices.open(cursor);
    expect(launched.mock.calls).toEqual([["cursor"]]);
    expect(await choices.open(cursor)).toBe(false);
    expect(await choices.open(choices.entries[0]!)).toBe(false);
    expect(await opened).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.map(([input]) => input)).toEqual([
      ...choices.entries.map((entry) => ({
        ...entry,
        handle: file.handle,
        kind: "editorAvailability",
        sessionId: scope.id,
        checkoutGeneration: access.checkoutGeneration,
      })),
      {
        ...cursor,
        handle: file.handle,
        kind: "editorOpen",
        sessionId: scope.id,
        checkoutGeneration: access.checkoutGeneration,
      },
    ]);
  });

  it("hides unavailable handlers and refuses stale, expired, replayed and substituted selections", async () => {
    let current = true;
    const invoke = vi.fn(
      async (input: SessionEditorInput) =>
        ({
          status: input.editor === "cursor" || input.kind === "editorOpen" ? "unavailable" : "available",
        }) as const,
    );
    const prepare = () =>
      prepareSessionEditors(scope, access.checkoutGeneration, file, invoke, () => current);
    const choices = await prepare();
    expect(choices.entries.map((e) => e.editor)).toEqual(["vscode"]);
    expect(await choices.open({ ...choices.entries[0]!, editor: "cursor" })).toBe(false);
    current = false;
    expect(await choices.open(choices.entries[0]!)).toBe(false);
    expect((await prepare()).entries).toEqual([]);
    current = true;
    const expired = { ...file, expiresAt: new Date(0).toISOString() };
    expect(
      (await prepareSessionEditors(scope, access.checkoutGeneration, expired, invoke, () => true)).entries,
    ).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(2);
    const fresh = await prepare();
    expect(await fresh.open(fresh.entries[0]!)).toBe(false);
    expect(await fresh.open(fresh.entries[0]!)).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it("discards an in-flight eligibility check on login loss or an invalid reply", async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<{ status: "available" }>();
    const invoke = vi.fn(() => pending.promise);
    const check = prepareSessionEditors(
      { ...scope, signal: controller.signal },
      access.checkoutGeneration,
      file,
      invoke,
      () => true,
    );
    controller.abort();
    pending.resolve({ status: "available" });
    expect((await check).entries).toEqual([]);
    expect(invoke).toHaveBeenCalledOnce();
    const invalid = vi.fn(async () => ({ status: "available", path: "synthetic" }) as const);
    expect(
      (await prepareSessionEditors(scope, access.checkoutGeneration, file, invalid, () => true)).entries,
    ).toEqual([]);
    expect(view({ status: "selected", file, prefix: "docs/" })).not.toMatch(
      /Open in editor|data-ocw-editor-action/,
    );
  });
});
