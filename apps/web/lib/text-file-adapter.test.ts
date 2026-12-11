import type { MemoryFile } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { useMemoryDraft } from "./memory-draft";
import { memoryKeys } from "./memory-queries";
import { memoryAdapter, refKey, TextSaveError, testIdsOf, wordsOf } from "./text-file-adapter";

/**
 * Memory on the shared editor (07.25 D-08, D-26; UI-SPEC R8, R9): its adapter refuses secrets as a literal (never Save
 * anyway, T-0725-08-T), maps memory's 409 and 422 to the engine's conflict and secret, keeps memory's own sentences for
 * every other failure, reads the current file for the conflict diff into the query cache, and carries memory's words
 * and test ids so the editor looks exactly as before.
 */

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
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
