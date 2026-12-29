import {
  type AgentCardProfileView,
  type MemoryFile,
  type MemoryScopeList,
  type ProfileSaveResponse,
  renderProfileMarkdown,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ProfileEditDialog } from "@/components/chat/profile-edit-dialog";
import type * as DialogModule from "@/components/ui/dialog";
import type * as InputModule from "@/components/ui/input";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import { skillFileRef } from "./file-refs";
import { useFileDraft, useMemoryDraft } from "./memory-draft";
import { memoryKeys } from "./memory-queries";
import { profileEditKeys } from "./onboarding-queries";
import { skillQueryKeys } from "./skills-queries";
import {
  draftsOf,
  initialDraftText,
  memoryAdapter,
  profileCardAdapter,
  refKey,
  skillFileAdapter,
  TextSaveError,
  testIdsOf,
  wordsOf,
} from "./text-file-adapter";

/**
 * Memory on the shared editor (07.25 D-08, D-26; UI-SPEC R8, R9): its adapter refuses secrets as a literal (never Save
 * anyway, T-0725-08-T), maps memory's 409 and 422 to the engine's conflict and secret, keeps memory's own sentences for
 * every other failure, reads the current file for the conflict diff into the query cache, and carries memory's words
 * and test ids so the editor looks exactly as before.
 */

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

// ---- the profile Edit dialog's static markup (07.26-18): the dialog in place, the editor and the conflict view recorded

type Props = Record<string, unknown>;
const h = vi.hoisted(() => ({
  loads: [] as Promise<unknown>[],
  dialog: null as Record<string, unknown> | null,
  editor: [] as Record<string, unknown>[],
  conflict: [] as Record<string, unknown>[],
  inputs: new Map<string, Record<string, unknown>>(),
}));

// The real loader runs (against the recorders below) before the first render.
vi.mock("next/dynamic", async () => {
  const { createElement } = await import("react");
  type Loaded = { default: (p: Props) => ReactElement } | ((p: Props) => ReactElement);
  return {
    default: (loader: () => Promise<Loaded>, options?: { loading?: () => ReactElement }) => {
      const state: { C: ((p: Props) => ReactElement) | null } = { C: null };
      h.loads.push(
        loader().then((m) => {
          state.C = typeof m === "function" ? m : m.default;
        }),
      );
      return function Dynamic(props: Props) {
        if (state.C) return createElement(state.C, props);
        return options?.loading ? createElement(options.loading) : null;
      };
    },
  };
});
vi.mock("@/components/editor/text-file-editor", async () => {
  const { createElement } = await import("react");
  return {
    TextFileEditor: (p: Props) => {
      h.editor.push(p);
      return createElement("div", { "data-testid": "text-file-editor-stub" }, String(p.text));
    },
    ConflictView: (p: Props) => {
      h.conflict.push(p);
      const words = p.words as { diffBefore: (t: unknown) => string; diffAfter: string };
      return createElement(
        "section",
        { "data-testid": p.testId },
        createElement("span", null, words.diffBefore(p.theirs)),
        createElement("span", null, words.diffAfter),
      );
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof InputModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      const testId = (props as Props)["data-testid"];
      if (typeof testId === "string") h.inputs.set(testId, props as Props);
      return createElement(actual.Input, props);
    },
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof DialogModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) => {
      h.dialog = p;
      return createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children);
    },
  };
});

const FILE_ID = "5d0c9b1e-2a3f-4b6c-8d7e-000000000001";
const SCOPE_ID = "5d0c9b1e-2a3f-4b6c-8d7e-000000000002";
const ANA = "5d0c9b1e-2a3f-4b6c-8d7e-000000000003";

function memoryFile(over: Partial<MemoryFile> = {}): MemoryFile {
  return {
    id: FILE_ID,
    scopeId: SCOPE_ID,
    path: "clients/acme.md",
    version: 3,
    bytes: 12,
    updatedAt: "2026-12-01T10:00:00.000Z",
    updatedBy: { kind: "user", id: ANA, displayName: "Ana", onBehalfOf: null },
    content: "# Acme\n",
    viewerCan: ["read", "write"],
    ...over,
  };
}

function setup(update = vi.fn(async (v: { fileId: string; content: string; expectedVersion: number }) => v)) {
  const queryClient = new QueryClient();
  const file = memoryFile();
  const adapter = memoryAdapter({
    file,
    update: update as unknown as (v: {
      fileId: string;
      content: string;
      expectedVersion: number;
    }) => Promise<MemoryFile>,
    queryClient,
  });
  return { adapter, queryClient, file, update };
}

async function writeError(err: unknown) {
  const { adapter } = setup(
    vi.fn(async () => {
      throw err;
    }),
  );
  try {
    await adapter.write({ text: "x", baseVersion: 3 });
  } catch (e) {
    return e;
  }
  throw new Error("expected write to throw");
}

afterEach(() => {
  vi.mocked(api.get).mockReset();
  useMemoryDraft.setState({ draft: null, pending: null });
});

describe("memoryAdapter", () => {
  it("maps the memory 409 to conflict with currentVersion and its 422 to a refused secret", async () => {
    const conflict = await writeError(
      new ApiRequestError(409, "memory_version_conflict", "stale", { currentVersion: 5 }),
    );
    expect(conflict).toBeInstanceOf(TextSaveError);
    expect((conflict as TextSaveError).detail).toEqual({ kind: "conflict", currentVersion: 5 });

    const secret = await writeError(
      new ApiRequestError(422, "secret_detected", "secret", {
        findings: [
          { kind: "secret", severity: "block", source: "builtin", count: 1, lines: [2], samples: ["sk-…9f"] },
        ],
        acknowledgeable: true,
      }),
    );
    expect((secret as TextSaveError).detail).toEqual({
      kind: "secret",
      findings: { lines: [2], samples: ["sk-…9f"] },
      acknowledgeable: false,
    });
  });

  it("refuses secrets and edits Markdown", () => {
    const { adapter } = setup();
    expect(adapter.secrets).toBe("refuse");
    expect(adapter.language).toBe("markdown");
    expect(adapter.showSamples).toBe(true);
    expect(adapter.key).toBe(refKey({ root: "memory", ref: FILE_ID }));
  });

  it("keeps memory's sentences for every other failure", async () => {
    const tooLarge = await writeError(new ApiRequestError(413, "memory_file_too_large", "big"));
    expect((tooLarge as TextSaveError).detail).toEqual({
      kind: "too_large",
      message: "This file is over 256 KB. Split it into smaller files.",
    });
    const forbidden = await writeError(new ApiRequestError(403, "forbidden", "no"));
    expect((forbidden as TextSaveError).detail).toEqual({
      kind: "invalid",
      message: "You can't change this file.",
    });
    const offline = await writeError(new ApiRequestError(0, "network", "down"));
    expect((offline as TextSaveError).detail).toEqual({
      kind: "network",
      message: "Couldn't save. Your changes are still here.",
    });
    const server = await writeError(new ApiRequestError(500, "internal", "oops"));
    expect((server as TextSaveError).detail).toEqual({
      kind: "network",
      message: "Couldn't save. Your changes are still here.",
    });
    const other = await writeError(new Error("boom"));
    expect((other as TextSaveError).detail).toEqual({
      kind: "network",
      message: "Couldn't save. Your changes are still here.",
    });
  });

  it("reads the current file into the cache and names who saved it", async () => {
    const theirs = memoryFile({ version: 4, content: "# Acme v4\n" });
    vi.mocked(api.get).mockResolvedValue(theirs);
    const { adapter, queryClient } = setup();
    await expect(adapter.read()).resolves.toEqual({ text: "# Acme v4\n", version: 4, by: "Ana" });
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(`/api/v1/memory/files/${FILE_ID}`);
    expect(vi.mocked(api.get).mock.calls[0]?.[1]).toHaveProperty("schema");
    expect(queryClient.getQueryData(memoryKeys.file(SCOPE_ID, "clients/acme.md"))).toEqual(theirs);
  });

  it("a failed read keeps memory's sentence", async () => {
    vi.mocked(api.get).mockRejectedValue(new ApiRequestError(0, "network", "down"));
    const { adapter } = setup();
    const err = await adapter.read().catch((e: unknown) => e);
    expect((err as TextSaveError).detail).toEqual({
      kind: "network",
      message: "Couldn't save. Your changes are still here.",
    });
  });

  it("writes through the injected update with the numeric expected version", async () => {
    const saved = memoryFile({ version: 4, content: "# Acme!\n" });
    const update = vi.fn(async () => saved);
    const { adapter } = setup(update as never);
    await expect(adapter.write({ text: "# Acme!\n", baseVersion: 3 })).resolves.toEqual({
      text: "# Acme!\n",
      version: 4,
      value: saved,
    });
    expect(update).toHaveBeenCalledWith({ fileId: FILE_ID, content: "# Acme!\n", expectedVersion: 3 });
  });

  it("keeps a Files preview and its discard question with that viewer even when the Memory page has a draft", () => {
    const file = memoryFile({ path: "MEMORY.md" });
    const opts = { file, queryClient: new QueryClient(), update: vi.fn() };
    const shell = memoryAdapter(opts);
    const viewer = memoryAdapter({ ...opts, host: "files" });
    const start = { key: viewer.key, baseVersion: file.version, original: file.content };
    const memory = draftsOf(shell);
    const files = draftsOf(viewer);
    try {
      memory.start(start);
      memory.getState().update("Unrelated browser edit");
      expect(viewer.drafts).toBeUndefined();
      files.start(start);
      const draft = "m".repeat(8193);
      files.getState().update(draft);
      files.getState().setPreview(viewer.key, true);
      expect(useFileDraft.getState().draft?.movePreview).toBe(true);
      expect(useMemoryDraft.getState().draft?.movePreview).toBeFalsy();
      files.getState().setPreview(viewer.key, false);
      const leave = vi.fn();
      files.getState().guard(leave);
      expect(useFileDraft.getState().pending).not.toBeNull();
      expect(useMemoryDraft.getState().pending).toBeNull();
      files.getState().answer(false);
      expect(leave).not.toHaveBeenCalled();
      expect(initialDraftText(viewer.key, file.content, files)).toBe(draft);
      files.getState().guard(leave);
      files.getState().answer(true);
      expect(leave).toHaveBeenCalledOnce();
      expect(useFileDraft.getState().draft).toBeNull();
      expect(useMemoryDraft.getState().draft?.content).toBe("Unrelated browser edit");
    } finally {
      files.getState().clear();
      memory.getState().clear();
    }
  });

  it("starts memory drafts with the file's scope, path and id", () => {
    const { adapter } = setup();
    adapter.drafts?.start({ key: adapter.key, baseVersion: 3, original: "# Acme\n" });
    expect(useMemoryDraft.getState().draft).toEqual({
      key: adapter.key,
      scopeId: SCOPE_ID,
      path: "clients/acme.md",
      fileId: FILE_ID,
      baseVersion: 3,
      original: "# Acme\n",
      content: "# Acme\n",
    });
  });

  it("speaks memory's words and uses memory's test ids", () => {
    const { adapter } = setup();
    const w = wordsOf(adapter);
    const theirs = { text: "", version: 4, by: "Ana" };
    expect(w.editorLabel("clients/acme.md")).toBe("Markdown source of clients/acme.md");
    expect(w.savedToast?.({ name: "clients/acme.md", result: { text: "", version: 3 } })).toBe(
      "Saved version 3",
    );
    expect(w.conflictStrip(theirs)).toBe("Ana saved version 4 while you were editing.");
    expect(w.diffBefore(theirs)).toBe("Version 4 (saved)");
    expect(w.diffAfter).toBe("Your changes");
    expect(w.diffLabel(theirs)).toBe("Changes from version 4 to your changes");
    expect(w.keepMineHint(theirs)).toBe("Saves your text as version 5. Version 4 stays in History.");
    expect(w.useTheirsHint(theirs)).toBe("Discards your changes and shows version 4.");
    expect(w.newerStrip(4)).toBe(
      "Version 4 was saved while you were editing. You'll choose what to keep when you save.",
    );
    expect(w.refuseBody).toBe("Secrets can't be stored in memory. Remove it and save again.");
    expect(w.languageName).toBe("Markdown");
    expect(w.size(12 * 1024)).toBe("12 KB of 256 KB");

    expect(testIdsOf(adapter)).toMatchObject({
      root: "memory-editor",
      actions: "memory-editor-actions",
      secret: "memory-secret-notice",
      saveError: "memory-save-error",
      conflict: "memory-conflict",
      size: "memory-editor-size",
      save: null,
    });
  });
});

// ---------------------------------------------------------------- the profile card's Edit (07.26-18)

const APPROVAL_ID = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000a1";
const NOVA_ID = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b1";
const PROFILE_PATH = `/api/v1/memory/profile-proposals/${APPROVAL_ID}/save`;
const CARD_TEXT = "## Who you are\nAna García, sales lead for Iberia.\n";

function profileSetup(scopeId: string | null = SCOPE_ID, cardBaseVersion: number | null = null) {
  const queryClient = new QueryClient();
  const adapter = profileCardAdapter({
    approvalId: APPROVAL_ID,
    scopeId,
    cardText: CARD_TEXT,
    cardBaseVersion,
    agentName: "Nova",
    queryClient,
  });
  return { adapter, queryClient };
}

const saved = (version: number): ProfileSaveResponse => ({ scopeId: SCOPE_ID, path: "PROFILE.md", version });

async function profileWriteError(err: unknown) {
  vi.mocked(api.post).mockRejectedValueOnce(err);
  const { adapter } = profileSetup();
  return adapter.write({ text: "## Goals\nShip it\n", baseVersion: 1 }).catch((e: unknown) => e);
}

describe("profileCardAdapter", () => {
  afterEach(() => vi.mocked(api.post).mockReset());

  it("WR-02: on a tainted card, text with hidden characters is refused before anything is sent (Save profile, Keep mine)", async () => {
    const adapter = profileCardAdapter({
      approvalId: APPROVAL_ID,
      scopeId: SCOPE_ID,
      cardText: CARD_TEXT,
      cardBaseVersion: null,
      agentName: "Nova",
      queryClient: new QueryClient(),
      refuseInvisible: true,
    });
    const err = await adapter
      .write({ text: "## Goals\nShip\u202E it\n", baseVersion: 0 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TextSaveError);
    expect((err as TextSaveError).detail).toEqual({
      kind: "invalid",
      message: "This text has hidden characters from outside content. Delete them, then save.",
    });
    expect(api.post).not.toHaveBeenCalled();
    // Without the flag (an untainted card) the same text goes to the server as before.
    vi.mocked(api.post).mockResolvedValueOnce(saved(1));
    await profileSetup().adapter.write({ text: "## Goals\nShip\u202E it\n", baseVersion: 0 });
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("refuses secrets without samples, edits Markdown and keys the draft to the request", () => {
    const { adapter } = profileSetup();
    expect(adapter.secrets).toBe("refuse");
    expect(adapter.showSamples).toBe(false);
    expect(adapter.language).toBe("markdown");
    expect(adapter.key).toBe(`profile::${APPROVAL_ID}`);
    expect(adapter.key).toBe(refKey({ root: "profile", ref: APPROVAL_ID }));
    // The shared file draft store (the editor asks its own discard question).
    expect(adapter.drafts).toBeUndefined();
  });

  it("keeps an out-of-date style draft local and never offers to replace the whole profile", async () => {
    const adapter = profileCardAdapter({
      approvalId: APPROVAL_ID,
      scopeId: SCOPE_ID,
      cardText: "## How to talk to you\nUse examples.\n",
      cardBaseVersion: 1,
      agentName: "Nova",
      queryClient: new QueryClient(),
      styleOnly: true,
    });
    for (const [status, code, message] of [
      [404, "not_found", "This suggestion is unavailable. Keep your edits and check for a new review."],
      [
        409,
        "memory_version_conflict",
        "This suggestion is unavailable. Keep your edits and check for a new review.",
      ],
      [422, "invalid_review", "Keep the How to talk to you heading and edit only the text below it."],
    ] as const) {
      vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(status, code, "no private server text"));
      const err = await adapter
        .write({ text: "## How to talk to you\nUse examples first.", baseVersion: 1 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TextSaveError);
      expect((err as TextSaveError).detail).toEqual({ kind: "invalid", message });
    }
  });

  it("speaks the profile's words of UI-SPEC § 2.4 and names Save profile", () => {
    const { adapter } = profileSetup();
    const w = wordsOf(adapter);
    const theirs = { text: "", version: 2 };
    expect(w.save).toBe("Save profile");
    expect(w.editorLabel("PROFILE.md")).toBe("Your profile, Markdown");
    expect(w.conflictStrip(theirs)).toBe("Your profile changed since Nova wrote this.");
    expect(w.diffBefore(theirs)).toBe("Current profile");
    expect(w.diffAfter).toBe("This card");
    expect(w.keepMineHint(theirs)).toBe("Saves this card's text, with your edits, as your profile.");
    expect(w.useTheirsHint(theirs)).toBe("Keeps your current profile and shows it here to edit.");
    expect(w.refuseBody).toBe("Secrets can't be stored in memory. Remove it and save again.");
    expect(w.saveFailed("PROFILE.md")).toBe("Couldn't save your profile. Try again.");
    expect(w.savedToast).toBeNull();
    // Phase 33 (D-03): 6 KB from MEMORY_LIMITS.profileBytes; red above 90 % (5,529.6 bytes).
    expect(w.size(2150)).toBe("2.1 KB of 6 KB");
    expect(w.nearFull(5529)).toBe(false);
    expect(w.nearFull(5530)).toBe(true);
    expect(w.discardTitle("PROFILE.md")).toBe("Discard your changes to “PROFILE.md”?");
    expect(testIdsOf(adapter).save).toBe("profile-edit-save");
  });

  it("refuses more than 6 KB before any request; 6,144 bytes pass the guard", async () => {
    const { adapter } = profileSetup();
    const err = await adapter.write({ text: "a".repeat(6_145), baseVersion: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TextSaveError);
    expect((err as TextSaveError).detail).toEqual({
      kind: "too_large",
      message: "Profiles can be up to 6 KB. Shorten it and save again.",
    });
    // Multi-byte characters count as bytes: 3,073 × "é" (6,146 bytes) is over 6 KB too.
    const accents = await adapter.write({ text: "é".repeat(3_073), baseVersion: 1 }).catch((e: unknown) => e);
    expect((accents as TextSaveError).detail).toEqual({
      kind: "too_large",
      message: "Profiles can be up to 6 KB. Shorten it and save again.",
    });
    expect(api.post).not.toHaveBeenCalled();

    vi.mocked(api.post).mockResolvedValueOnce(saved(2));
    const full = "a".repeat(6_144);
    await expect(adapter.write({ text: full, baseVersion: 1 })).resolves.toMatchObject({ version: 2 });
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({ body: { content: full, baseVersion: 1 } });
  });

  it("refuses a section heading typed twice before any request, so no text moves into another section", async () => {
    const { adapter } = profileSetup();
    // A second "## Goals" (here typed inside Who you are) would make the parser take the first as Goals and turn
    // the real Goals block into other text: the card would no longer show what the person wrote there.
    const text = "## Who you are\nVíctor\n## Goals\nnot really\n\n## Goals\nShip it\n";
    const err = await adapter.write({ text, baseVersion: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TextSaveError);
    expect((err as TextSaveError).detail).toEqual({
      kind: "invalid",
      message: "“## Goals” appears more than once. Keep one heading per section and save again.",
    });
    // Indented and CRLF forms are the same heading to the parser.
    const crlf = await adapter
      .write({ text: "## Goals\r\nA\r\n  ## Goals  \r\nB\r\n", baseVersion: 1 })
      .catch((e: unknown) => e);
    expect((crlf as TextSaveError).detail.kind).toBe("invalid");
    expect(api.post).not.toHaveBeenCalled();

    // Each heading once, an unknown "## " heading and a "###" line are the person's own text and save as written.
    vi.mocked(api.post).mockResolvedValueOnce(saved(2));
    const fine = "## Who you are\nVíctor\n### Notes\n## Something else\nx\n\n## Goals\nShip it\n";
    await expect(adapter.write({ text: fine, baseVersion: 1 })).resolves.toMatchObject({ version: 2 });
  });

  it("posts the edited text with the version the person saw; none yet is null", async () => {
    vi.mocked(api.post).mockResolvedValue(saved(3));
    const { adapter, queryClient } = profileSetup();
    const text = "## Goals\nShip it\n";
    await expect(adapter.write({ text, baseVersion: 2 })).resolves.toEqual({
      text,
      version: 3,
      value: saved(3),
    });
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe(PROFILE_PATH);
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({ body: { content: text, baseVersion: 2 } });

    await adapter.write({ text, baseVersion: 0 });
    expect(vi.mocked(api.post).mock.calls[1]?.[1]).toMatchObject({
      body: { content: text, baseVersion: null },
    });
    // A card's text is never cached as the file.
    expect(queryClient.getQueryData(memoryKeys.file(SCOPE_ID, "PROFILE.md"))).toBeUndefined();
  });

  it("the card's own text saves as proposed (no content)", async () => {
    vi.mocked(api.post).mockResolvedValue(saved(1));
    const { adapter } = profileSetup();
    await adapter.write({ text: CARD_TEXT, baseVersion: 0 });
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(PROFILE_PATH);
    expect(opts.body).toEqual({ baseVersion: null });
  });

  it("the card's own text over a newer version than the card's is sent as text (Keep mine on a stale card)", async () => {
    vi.mocked(api.post).mockResolvedValue(saved(3));
    // The card was written over no profile; the person saved version 2 in Files since (07.26-35, D-07).
    const { adapter } = profileSetup(SCOPE_ID, null);
    await adapter.write({ text: CARD_TEXT, baseVersion: 2 });
    const [, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(opts.body).toEqual({ content: CARD_TEXT, baseVersion: 2 });

    // Over the very version it was written on, the card's own text is still "save as proposed".
    vi.mocked(api.post).mockClear();
    const { adapter: onBase } = profileSetup(SCOPE_ID, 2);
    await onBase.write({ text: CARD_TEXT, baseVersion: 2 });
    const [, same] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(same.body).toEqual({ baseVersion: 2 });
  });

  it("maps the save route's refusals: conflict, secret lines without samples, size, offline", async () => {
    const conflict = await profileWriteError(
      new ApiRequestError(409, "memory_version_conflict", "stale", {
        currentVersion: 4,
        current: "## Goals\n",
      }),
    );
    expect((conflict as TextSaveError).detail).toEqual({ kind: "conflict", currentVersion: 4 });

    const secret = await profileWriteError(
      new ApiRequestError(422, "secret_detected", "secret", {
        section: "toolsYouUse",
        lines: [3],
        kinds: ["api_key"],
      }),
    );
    expect((secret as TextSaveError).detail).toEqual({
      kind: "secret",
      findings: { lines: [3], samples: [] },
      acknowledgeable: false,
    });

    const findings = await profileWriteError(
      new ApiRequestError(422, "secret_detected", "secret", {
        findings: [
          {
            kind: "secret",
            severity: "block",
            source: "builtin",
            count: 2,
            lines: [5, 2],
            samples: ["sk-…9f"],
          },
        ],
        acknowledgeable: true,
      }),
    );
    expect((findings as TextSaveError).detail).toEqual({
      kind: "secret",
      findings: { lines: [2, 5], samples: [] },
      acknowledgeable: false,
    });

    const size = await profileWriteError(
      new ApiRequestError(422, "profile_too_large", "big", { bytes: 6_500 }),
    );
    expect((size as TextSaveError).detail).toEqual({
      kind: "too_large",
      message: "Profiles can be up to 6 KB. Shorten it and save again.",
    });

    const offline = await profileWriteError(new ApiRequestError(0, "network", "down"));
    expect((offline as TextSaveError).detail).toEqual({
      kind: "network",
      message: "You're offline. Try again when you're back online.",
    });

    const server = await profileWriteError(new ApiRequestError(500, "internal", "oops"));
    expect((server as TextSaveError).detail).toEqual({
      kind: "network",
      message: "Couldn't save your profile. Try again.",
    });

    const decided = await profileWriteError(new ApiRequestError(409, "already_decided", "done"));
    expect((decided as TextSaveError).detail).toEqual({ kind: "invalid", message: "Already decided" });
  });

  it("reads the scope's current PROFILE.md; none (404 or no scope) reads as empty at version 0", async () => {
    const file = memoryFile({ path: "PROFILE.md", version: 2, content: "## Goals\nMine\n" });
    vi.mocked(api.get).mockResolvedValue(file);
    const { adapter, queryClient } = profileSetup();
    await expect(adapter.read()).resolves.toEqual({ text: "## Goals\nMine\n", version: 2, by: "Ana" });
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(
      `/api/v1/memory/scopes/${SCOPE_ID}/file?path=PROFILE.md`,
    );
    expect(queryClient.getQueryData(memoryKeys.file(SCOPE_ID, "PROFILE.md"))).toEqual(file);

    vi.mocked(api.get).mockRejectedValueOnce(new ApiRequestError(404, "memory_not_found", "missing"));
    await expect(adapter.read()).resolves.toEqual({ text: "", version: 0 });

    vi.mocked(api.get).mockClear();
    await expect(profileSetup(null).adapter.read()).resolves.toEqual({ text: "", version: 0 });
    expect(api.get).not.toHaveBeenCalled();
  });
});

describe("ProfileEditDialog (static markup)", () => {
  const VIEW: AgentCardProfileView = {
    sections: { whoYouAre: "Ana García, sales lead for Iberia.", goals: "Close Q1." },
    agentName: "Lúa",
    state: "pending",
    tainted: false,
    baseVersion: null,
    expiresAt: "2026-12-25T10:00:00.000Z",
  };
  const SCOPES: MemoryScopeList = {
    scopes: [
      {
        id: SCOPE_ID,
        kind: "personal",
        label: "Ana with Nova",
        agentId: NOVA_ID,
        unitId: null,
        unitKind: null,
        viewerCan: ["read", "write"],
      },
    ],
  };

  beforeAll(async () => {
    await Promise.all(h.loads);
  });
  beforeEach(() => {
    h.dialog = null;
    h.editor.length = 0;
    h.conflict.length = 0;
    h.inputs.clear();
    useFileDraft.setState({ draft: null, pending: null });
  });

  function render(qc: QueryClient, startInConflict = false, view = VIEW) {
    qc.setQueryData(memoryKeys.scopes, SCOPES);
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(ProfileEditDialog, {
          open: true,
          onOpenChange: () => {},
          approvalId: APPROVAL_ID,
          agent: { id: NOVA_ID, name: "Nova" },
          view,
          startInConflict,
          onSaved: () => {},
        }),
      ),
    );
  }

  it("opens on the editor: frame classes, title, description, the Name field and the card as Markdown", () => {
    const html = render(new QueryClient());
    expect(html).toContain('data-testid="profile-edit-dialog"');
    const cls = String(h.dialog?.className);
    for (const c of [
      "sm:max-w-3xl",
      "max-md:inset-0",
      "max-md:h-dvh",
      "max-md:max-h-dvh",
      "max-md:rounded-none",
    ]) {
      expect(cls).toContain(c);
    }
    expect(html).toContain("Edit your profile");
    expect(html).toContain("Only you and Nova see it. It&#x27;s saved in your private memory as PROFILE.md.");
    expect(html).toContain("Name for me");
    expect(html).toContain("Leave it as it is to keep the name.");
    const name = h.inputs.get("profile-edit-name");
    expect(name?.maxLength).toBe(40);
    expect(name?.value).toBe("Lúa");
    expect(String(name?.className)).toContain("text-base");

    expect(h.conflict).toHaveLength(0);
    const editor = h.editor[0] as Record<string, unknown> & { adapter: { key: string; secrets: string } };
    expect(editor.text).toBe(renderProfileMarkdown(VIEW.sections));
    expect(editor.version).toBe(0);
    expect(editor.name).toBe("PROFILE.md");
    expect(editor.adapter.key).toBe(`profile::${APPROVAL_ID}`);
    expect(editor.adapter.secrets).toBe("refuse");
  });

  it("without a proposed name the field holds the agent's current name; the base is the card's version", () => {
    render(new QueryClient(), false, { ...VIEW, agentName: null, baseVersion: 3 });
    expect(h.inputs.get("profile-edit-name")?.value).toBe("Nova");
    expect(h.editor[0]?.version).toBe(3);
  });

  it("WR-02: a tainted card's dialog repeats the outside-content warning and refuses hidden characters", async () => {
    const html = render(new QueryClient(), false, { ...VIEW, tainted: true });
    expect(html).toContain('data-testid="profile-edit-outside"');
    expect(html).toContain(
      "Nova wrote this after reading outside content. Check every line before you save.",
    );
    const editor = h.editor[0] as {
      adapter: { write: (w: { text: string; baseVersion: number }) => Promise<unknown> };
    };
    await expect(
      editor.adapter.write({ text: "## Goals\nA\u200Bb\n", baseVersion: 0 }),
    ).rejects.toBeInstanceOf(TextSaveError);
    h.editor.length = 0;
    expect(render(new QueryClient())).not.toContain("profile-edit-outside");
  });

  it("a stale card opens in the conflict view: the current profile against this card", () => {
    const qc = new QueryClient();
    const theirs = { text: "## Goals\nMy own goals\n", version: 2, by: "Ana" };
    qc.setQueryData(profileEditKeys.current(APPROVAL_ID), theirs);
    const html = render(qc, true);
    expect(h.editor).toHaveLength(0);
    expect(h.conflict).toHaveLength(1);
    expect(h.conflict[0]?.theirs).toEqual(theirs);
    expect(h.conflict[0]?.mine).toBe(renderProfileMarkdown(VIEW.sections));
    expect(html).toContain("Current profile");
    expect(html).toContain("This card");
  });
});

describe("skillFileAdapter (07.27-33, UI-SPEC § 2.4)", () => {
  const SKILL = "01a11635-d6e7-7c87-9f17-0000000000e1";
  const PERSON = "01a11635-d6e7-7c87-9f17-0000000000e2";
  const OLD_SHA = "a".repeat(64);
  const NEW_SHA = "b".repeat(64);
  const version = (seq: number, sha: string) => ({
    id: `01a11635-d6e7-7c87-9f17-00000000010${seq}`,
    seq,
    version: `1.${seq}.0`,
    changelog: null,
    origin: "editor",
    author: { user: { id: PERSON, name: "Ana" }, agent: null },
    createdAt: "2026-12-10T10:00:00.000Z",
    outsideContent: false,
    reviewed: null,
    findings: { block: 0, warn: 0 },
    labels: seq === 2 ? ["stable"] : [],
    fileCount: 2,
    bytes: 100,
    manifestSha256: sha,
  });
  const make = (path = "references/tone.md") => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const onKept = vi.fn();
    const adapter = skillFileAdapter({
      skillId: SKILL,
      path,
      name: path.split("/").pop() ?? path,
      queryClient,
      onKept,
    });
    return { adapter, invalidate, onKept, queryClient };
  };
  /** The newest version is seq 2; its tone.md has NEW_SHA. */
  const serveNewest = () =>
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.endsWith("/versions")) return [version(1, OLD_SHA), version(2, NEW_SHA)];
      if (path.includes("/versions/2/files/")) {
        return {
          path: "references/tone.md",
          kind: "text",
          bytes: 5,
          sha256: NEW_SHA,
          text: "Hello",
          offset: 0,
          readOnly: true,
        };
      }
      throw new ApiRequestError(404, "skill_not_found", "no");
    });
  const keepError = async (adapter: ReturnType<typeof make>["adapter"], err: ApiRequestError) => {
    vi.mocked(api.put).mockRejectedValueOnce(err);
    return adapter.write({ text: "Hi", baseVersion: OLD_SHA }).then(
      () => null,
      (e: unknown) => (e as TextSaveError).detail,
    );
  };

  afterEach(() => {
    vi.mocked(api.put).mockReset();
  });

  it("skillFileAdapter refuses secrets and files over 256 KB and saves to the working copy as Keep change", async () => {
    const { adapter, invalidate, onKept } = make();
    const words = wordsOf(adapter);
    expect(adapter.secrets).toBe("refuse");
    expect(words.save).toBe("Keep change");
    expect(words.saving).toBe("Keeping…");
    expect(words.savedToast?.({ name: "tone.md", result: { text: "", version: NEW_SHA } })).toBe(
      "Kept your change to tone.md. Save a version to use it.",
    );
    expect(words.refuseBody).toBe("Skills can't hold secrets. Remove it and keep the change again.");
    expect(adapter.key).toBe(
      refKey({ root: "skill", ref: skillFileRef(SKILL, "working", "references/tone.md") }),
    );
    expect(adapter.language).toBe("markdown");
    expect(make("scripts/run.py").adapter.language).toBe("plain");

    // Over 256 KB: refused before any request.
    const big = await adapter.write({ text: "x".repeat(262_145), baseVersion: OLD_SHA }).catch((e) => e);
    expect((big as TextSaveError).detail).toEqual({
      kind: "too_large",
      message: "Files in a skill can be up to 256 KB.",
    });
    expect(api.put).not.toHaveBeenCalled();

    // A clean write keeps the change in the working copy.
    vi.mocked(api.put).mockResolvedValueOnce(null);
    const kept = await adapter.write({ text: "Hi", baseVersion: OLD_SHA });
    expect(api.put).toHaveBeenCalledWith(`/api/v1/skills/${SKILL}/working/files/references/tone.md`, {
      body: { text: "Hi", baseSha: OLD_SHA },
    });
    expect(kept.text).toBe("Hi");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: skillQueryKeys.working(SKILL) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: skillQueryKeys.files(SKILL, "working") });
    expect(onKept).toHaveBeenCalledTimes(1);

    // The viewer's own file reads the kept text and its sha at once (never "This file changed." after her own save).
    const fileKey = skillQueryKeys.file(SKILL, "working", "references/tone.md");
    const own = make();
    own.queryClient.setQueryData(fileKey, {
      path: "references/tone.md",
      kind: "text",
      bytes: 5,
      sha256: OLD_SHA,
      text: "Hello",
      offset: 0,
      readOnly: false,
    });
    vi.mocked(api.put).mockResolvedValueOnce(null);
    const ownKept = await own.adapter.write({ text: "Hi", baseVersion: OLD_SHA });
    expect(own.queryClient.getQueryData(fileKey)).toMatchObject({
      text: "Hi",
      bytes: 2,
      sha256: ownKept.version,
    });
    expect(own.invalidate).toHaveBeenCalledWith({ queryKey: fileKey });

    // A secret: refused, never acknowledgeable, no sample.
    expect(
      await keepError(
        adapter,
        new ApiRequestError(422, "skill_blocked", "blocked", [
          { code: "secret", path: "references/tone.md", line: 4 },
        ]),
      ),
    ).toEqual({ kind: "secret", findings: { lines: [4], samples: [] }, acknowledgeable: false });

    // SKILL.md's frontmatter problem.
    expect(
      await keepError(
        adapter,
        new ApiRequestError(422, "skill_invalid", "invalid", {
          path: "SKILL.md",
          line: 2,
          problem: "description is required.",
        }),
      ),
    ).toEqual({ kind: "invalid", message: "SKILL.md, line 2: description is required." });

    // The base moved: a conflict against the newest version's sha.
    serveNewest();
    expect(
      await keepError(
        adapter,
        new ApiRequestError(409, "skill_base_moved", "moved", { conflicts: ["references/tone.md"] }),
      ),
    ).toEqual({ kind: "conflict", currentVersion: NEW_SHA });
    await expect(adapter.read()).resolves.toEqual({ text: "Hello", version: NEW_SHA, by: "Ana" });
  });
});

it("shows an accessible root-only byte count on both memory editor surfaces", () => {
  const words = (path: string) =>
    wordsOf(memoryAdapter({ file: memoryFile({ path }), queryClient: new QueryClient(), update: vi.fn() }));
  const main = words("memory.MD");
  expect(main.size(7168)).toBe("7,168 of 8,192 bytes · 1,024 left");
  expect(main.nearFull(7167)).toBe(false);
  expect(main.nearFull(7168)).toBe(true);
  expect(main).toMatchObject({ sizeLabel: "Main memory usage" });
  expect(main.nearFull(8192)).toBe(true);
  expect(words("x/MEMORY.md").size(12288)).toBe("12 KB of 256 KB");
});
