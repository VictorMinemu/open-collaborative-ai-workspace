import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFileDraft } from "@/lib/memory-draft";
import {
  initialDraftText,
  isNewerVersion,
  refKey,
  resolveSaveError,
  saveDraft,
  type TextFileAdapter,
  TextSaveError,
  type TextWriteInput,
  wordsOf,
} from "@/lib/text-file-adapter";
import { ConflictView, editorEscape, SecretStrip, TextFileEditor } from "./text-file-editor";

/**
 * The shared text editor engine (07.25 D-08, D-26, D-27, D-39; UI-SPEC § 4) driven by a fake adapter: a stale save reads
 * the current text through the adapter (the 409 never has to carry it), warn and refuse differ (Save anyway only when
 * warning), a dirty draft outlives the editor under the same ref key, and leaving with changes asks first. Rendered to
 * static markup in node (the web project's component tests): the dialog renders in place and the diff renders its
 * labels; focus, CodeMirror and real key presses are the e2e's.
 */

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children),
  };
});
// The diff builds its panes in an effect; here it shows the labels it was given.
vi.mock("@/components/memory/memory-diff", async () => {
  const { createElement } = await import("react");
  return {
    MemoryDiff: (p: { label: string; before: { label: string }; after: { label: string } }) =>
      createElement(
        "section",
        { "aria-label": p.label, "data-testid": "memory-diff" },
        createElement("span", null, p.before.label),
        createElement("span", null, p.after.label),
      ),
  };
});

const AGENT = "0b9f6d1e-1c1a-4c55-9d7a-5d8f0f3a0001";
const K = refKey({ root: "sandbox", agentId: AGENT, ref: "notes/a.txt" });
const K2 = refKey({ root: "sandbox", agentId: AGENT, ref: "notes/b.txt" });

function fake(over: Partial<TextFileAdapter> = {}) {
  const read = vi.fn(async () => ({ text: "theirs", version: "b2" }));
  const write = vi.fn(async (input: TextWriteInput) => ({ text: input.text, version: "a2" }));
  const adapter: TextFileAdapter = { key: K, secrets: "warn", read, write, ...over };
  return { adapter, read, write };
}

afterEach(() => {
  useFileDraft.setState({ draft: null, pending: null });
});

describe("a stale save reads the current text through the adapter", () => {
  it("a 409 makes adapter.read() supply the current text for the diff with Keep mine / Use theirs", async () => {
    const { adapter, read } = fake();
    const problem = await resolveSaveError(
      new TextSaveError({ kind: "conflict", currentVersion: "b2" }),
      adapter,
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(problem).toEqual({ kind: "conflict", theirs: { text: "theirs", version: "b2" } });

    if (problem.kind !== "conflict") throw new Error("expected a conflict");
    const html = renderToStaticMarkup(
      <ConflictView
        theirs={problem.theirs}
        mine="mine"
        compact={false}
        words={wordsOf(adapter)}
        testId="file-conflict"
        headingRef={{ current: null }}
        saving={false}
        onKeepMine={() => {}}
        onUseTheirs={() => {}}
      />,
    );
    expect(html).toContain('data-testid="file-conflict"');
    expect(html).toContain("This file changed while you were editing.");
    expect(html).toContain("Choose what to keep");
    expect(html).toContain("Current file");
    expect(html).toContain("Your changes");
    expect(html).toContain("Keep mine");
    expect(html).toContain("Saves your text over the current file.");
    expect(html).toContain("Use theirs");
    expect(html).toContain("Discards your changes and shows the current file.");
  });

  it("a failed read of the current file is a blocking problem with Try again", async () => {
    const { adapter } = fake({ read: vi.fn(async () => Promise.reject(new Error("offline"))) });
    const problem = await resolveSaveError(
      new TextSaveError({ kind: "conflict", currentVersion: "b2" }),
      adapter,
    );
    expect(problem).toMatchObject({ kind: "blocking", retry: true });
  });

  it("too large and invalid block without Try again; network and unknown errors offer it", async () => {
    const { adapter } = fake();
    expect(
      await resolveSaveError(new TextSaveError({ kind: "too_large", message: "Too big." }), adapter),
    ).toEqual({
      kind: "blocking",
      text: "Too big.",
      retry: false,
    });
    expect(await resolveSaveError(new TextSaveError({ kind: "invalid", message: "No." }), adapter)).toEqual({
      kind: "blocking",
      text: "No.",
      retry: false,
    });
    expect(await resolveSaveError(new TextSaveError({ kind: "network", message: "Down." }), adapter)).toEqual(
      {
        kind: "blocking",
        text: "Down.",
        retry: true,
      },
    );
    expect(await resolveSaveError(new Error("boom"), adapter, "notes.txt")).toEqual({
      kind: "blocking",
      text: "Couldn't save “notes.txt”. Try again.",
      retry: true,
    });
  });
});

describe("secrets: warn elsewhere, refuse in memory", () => {
  it("warn mode shows the amber strip with Go to line and Save anyway, which re-sends with acknowledgeSecrets", async () => {
    const html = renderToStaticMarkup(
      <SecretStrip
        secrets="warn"
        lines={[3]}
        samples={["sk-…9f"]}
        acknowledgeable
        showSamples={false}
        compact={false}
        words={wordsOf(fake().adapter)}
        testId="file-secret-notice"
        saveAnywayTestId="file-save-anyway"
        saving={false}
        onGoToLine={() => {}}
        onSaveAnyway={() => {}}
      />,
    );
    expect(html).toContain("bg-amber-50");
    expect(html).not.toContain("bg-red-50");
    expect(html).toContain("This looks like a secret on line 3.");
    expect(html).toContain("Anyone who can open this file can read it. Remove it, or save anyway.");
    expect(html).toContain("Go to line 3");
    expect(html).toContain('data-testid="file-save-anyway"');
    expect(html).not.toContain("sk-…9f");

    const { adapter, write } = fake();
    await saveDraft(adapter, { text: "token", baseVersion: "a1" });
    expect(write).toHaveBeenLastCalledWith({ text: "token", baseVersion: "a1" });
    await saveDraft(adapter, { text: "token", baseVersion: "a1", acknowledgeSecrets: true });
    expect(write).toHaveBeenLastCalledWith({ text: "token", baseVersion: "a1", acknowledgeSecrets: true });
  });

  it("refuse mode shows the red strip and no Save anyway, even when the error says it is acknowledgeable", async () => {
    const html = renderToStaticMarkup(
      <SecretStrip
        secrets="refuse"
        lines={[2]}
        samples={["sk-…9f"]}
        acknowledgeable
        showSamples={false}
        compact={false}
        words={wordsOf(fake({ secrets: "refuse" }).adapter)}
        testId="file-secret-notice"
        saveAnywayTestId="file-save-anyway"
        saving={false}
        onGoToLine={() => {}}
        onSaveAnyway={() => {}}
      />,
    );
    expect(html).toContain("bg-red-50");
    expect(html).not.toContain("bg-amber-50");
    expect(html).toContain("Secrets can&#x27;t be saved here. Remove it and save again.");
    expect(html).not.toContain("file-save-anyway");
    expect(html).not.toContain("Save anyway");

    const { adapter } = fake({ secrets: "refuse" });
    const err = new TextSaveError({
      kind: "secret",
      findings: { lines: [2], samples: ["sk-…9f"] },
      acknowledgeable: true,
    });
    expect(await resolveSaveError(err, adapter)).toEqual({
      kind: "secret",
      lines: [2],
      samples: ["sk-…9f"],
      acknowledgeable: false,
    });
    const warn = await resolveSaveError(err, fake().adapter);
    expect(warn).toMatchObject({ kind: "secret", acknowledgeable: true });
  });

  it("a failed save returns the problem, a good one the result", async () => {
    const { adapter } = fake({
      write: vi.fn(async () => {
        throw new TextSaveError({
          kind: "secret",
          findings: { lines: [1], samples: [] },
          acknowledgeable: true,
        });
      }),
    });
    expect(await saveDraft(adapter, { text: "t", baseVersion: "a1" })).toEqual({
      ok: false,
      problem: { kind: "secret", lines: [1], samples: [], acknowledgeable: true },
    });
    expect(await saveDraft(fake().adapter, { text: "t", baseVersion: "a1" })).toEqual({
      ok: true,
      result: { text: "t", version: "a2" },
    });
  });
});

describe("drafts and leaving", () => {
  it("a dirty draft survives a remount under the same ref key", () => {
    useFileDraft.setState({ draft: { key: K, baseVersion: "a1", original: "x", content: "x!" } });
    const editor = (key: string) =>
      renderToStaticMarkup(
        <TextFileEditor
          adapter={fake({ key }).adapter}
          name="notes.txt"
          text="x"
          version="a1"
          compact
          onLeave={() => {}}
        />,
      );
    expect(editor(K)).toContain("Unsaved changes");
    expect(initialDraftText(K, "x")).toBe("x!");
    expect(editor(K2)).not.toContain("Unsaved changes");
    expect(initialDraftText(K2, "x")).toBe("x");
  });

  it("the ref key is stable and differs per root, agent and ref", () => {
    expect(refKey({ root: "sandbox", agentId: AGENT, ref: "notes/a.txt" })).toBe(K);
    const keys = new Set([
      K,
      K2,
      refKey({ root: "saved", agentId: AGENT, ref: "notes/a.txt" }),
      refKey({ root: "sandbox", agentId: "0b9f6d1e-1c1a-4c55-9d7a-5d8f0f3a0002", ref: "notes/a.txt" }),
      refKey({ root: "saved", ref: "notes/a.txt" }),
    ]);
    expect(keys.size).toBe(5);
  });

  it("the generic editor renders its own test ids and Save", () => {
    const html = renderToStaticMarkup(
      <TextFileEditor
        adapter={fake().adapter}
        name="notes.txt"
        text="x"
        version="a1"
        compact
        onLeave={() => {}}
      />,
    );
    expect(html).toContain('data-testid="text-file-editor"');
    expect(html).toContain('data-testid="file-save"');
    expect(html).not.toContain("memory-editor");
  });

  it("Escape with changes asks the discard question", () => {
    expect(editorEscape({ dirty: true, insideContent: false, enabled: true })).toBe("ask");
    expect(editorEscape({ dirty: false, insideContent: false, enabled: true })).toBe("leave");
    expect(editorEscape({ dirty: true, insideContent: true, enabled: true })).toBe("ignore");
    expect(editorEscape({ dirty: false, insideContent: true, enabled: true })).toBe("ignore");
    expect(editorEscape({ dirty: true, insideContent: false, enabled: false })).toBe("ignore");
    expect(editorEscape({ dirty: false, insideContent: false, enabled: false })).toBe("ignore");

    useFileDraft.setState({
      draft: { key: K, baseVersion: "a1", original: "x", content: "x!" },
      pending: { leave: () => {} },
    });
    const html = renderToStaticMarkup(
      <TextFileEditor
        adapter={fake().adapter}
        name="notes.txt"
        text="x"
        version="a1"
        compact
        onLeave={() => {}}
      />,
    );
    expect(html).toContain('data-testid="file-discard-dialog"');
    expect(html).toContain("Discard your changes to “notes.txt”?");
    expect(html).toContain("Your edits haven&#x27;t been saved.");
    expect(html).toContain("Keep editing");
    expect(html).toContain("Discard");
  });

  it("guard leaves at once when clean and holds the leave when dirty", () => {
    const leave = vi.fn();
    useFileDraft.setState({ draft: { key: K, baseVersion: "a1", original: "x", content: "x" } });
    useFileDraft.getState().guard(leave);
    expect(leave).toHaveBeenCalledTimes(1);

    leave.mockClear();
    useFileDraft.setState({ draft: { key: K, baseVersion: "a1", original: "x", content: "x!" } });
    useFileDraft.getState().guard(leave);
    expect(leave).not.toHaveBeenCalled();
    expect(useFileDraft.getState().pending).not.toBeNull();
    useFileDraft.getState().answer(true);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(useFileDraft.getState().draft).toBeNull();
  });

  it("a newer version is a later number or a different hash", () => {
    expect(isNewerVersion(4, 3)).toBe(true);
    expect(isNewerVersion("b", "a")).toBe(true);
    expect(isNewerVersion(3, 3)).toBe(false);
    expect(isNewerVersion(2, 3)).toBe(false);
    expect(isNewerVersion("a", "a")).toBe(false);
    expect(isNewerVersion(undefined, 3)).toBe(false);
  });
});
