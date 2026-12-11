import type { SavedFile } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { fileKeys } from "./file-query-keys";
import {
  attachmentCopyAdapter,
  COPY_WORDS,
  SANDBOX_WORDS,
  SAVED_WORDS,
  sandboxAdapter,
  savedAdapter,
} from "./file-text-adapters";
import { sandboxKeys } from "./sandbox-queries";
import { refKey, TextSaveError, wordsOf } from "./text-file-adapter";

/**
 * The sandbox, Saved and Edit a copy roots on the shared editor (07.25 D-07, D-09, D-10, D-26, D-27, D-39; UI-SPEC
 * § 4.1-4.6, § 12): each warns on secrets and re-sends with `acknowledgeSecrets` on Save anyway, answers a stale write
 * with the one conflict protocol (`read()` fetches the current text again), and turns every refusal into a plain
 * sentence. Edit a copy writes a new Saved file and never sends a version.
 */

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

const NOVA = "5d0c9b1e-2a3f-4b6c-8d7e-000000000010";
const SAVED_ID = "5d0c9b1e-2a3f-4b6c-8d7e-000000000020";
const ATTACHMENT = "5d0c9b1e-2a3f-4b6c-8d7e-000000000030";
const V1 = "1".repeat(64);
const V2 = "2".repeat(64);
const MODIFIED = "2026-12-01T10:00:00.000Z";
const PRESIGNED = "https://objects.example.test/bucket/x?X-Amz-Signature=abc";

afterEach(() => {
  for (const fn of [api.get, api.post, api.patch, api.put, api.del]) vi.mocked(fn).mockReset();
  vi.unstubAllGlobals();
});

function savedFile(over: Partial<SavedFile> = {}): SavedFile {
  return {
    id: SAVED_ID,
    folder: "contracts/",
    name: "offer.md",
    size: 5,
    contentType: "text/markdown",
    sha256: "c".repeat(64),
    version: 4,
    createdAt: MODIFIED,
    updatedAt: MODIFIED,
    ...over,
  };
}

const sandbox = (queryClient = new QueryClient()) =>
  sandboxAdapter({ agentId: NOVA, path: "reports/q3.md", agentName: "Nova", queryClient });

async function failure(promise: Promise<unknown>): Promise<TextSaveError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TextSaveError);
  return err as TextSaveError;
}

describe("sandboxAdapter", () => {
  it("a sandbox 409 → conflict with currentVersion and read() refetches", async () => {
    vi.mocked(api.put).mockRejectedValueOnce(
      new ApiRequestError(409, "sandbox_version_conflict", "changed", { currentVersion: V2 }),
    );
    const adapter = sandbox();
    expect(adapter.key).toBe(refKey({ root: "sandbox", agentId: NOVA, ref: "reports/q3.md" }));
    expect(adapter.secrets).toBe("warn");
    expect(adapter.language).toBe("markdown");

    const err = await failure(adapter.write({ text: "mine", baseVersion: V1 }));
    expect(err.detail).toEqual({ kind: "conflict", currentVersion: V2 });
    expect(api.put).toHaveBeenCalledWith(
      `/api/v1/agents/${NOVA}/sandbox/files/content`,
      expect.objectContaining({ body: { path: "reports/q3.md", content: "mine", expectedVersion: V1 } }),
    );

    vi.mocked(api.get)
      .mockResolvedValueOnce({ kind: "text", text: "theirs", version: V2, size: 6, modifiedAt: MODIFIED })
      .mockResolvedValueOnce({ kind: "text", text: "newest", version: V1, size: 6, modifiedAt: MODIFIED });
    expect(await adapter.read()).toEqual({ text: "theirs", version: V2 });
    expect(await adapter.read()).toEqual({ text: "newest", version: V1 });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(
      `/api/v1/agents/${NOVA}/sandbox/files/content?path=reports%2Fq3.md`,
    );
  });

  it("other sandbox refusals become the save-error sentences", async () => {
    const adapter = sandbox();
    const cases: [unknown, string, string][] = [
      [new ApiRequestError(413, "text_too_large", "big"), "too_large", "Text files can be up to 1 MB here."],
      [
        new ApiRequestError(507, "disk_full", "full"),
        "invalid",
        "Nova's sandbox is full. Delete files to make room.",
      ],
      [new ApiRequestError(0, "network_error", "down"), "network", "Couldn't save “q3.md”. Try again."],
      [new ApiRequestError(500, "internal", "boom"), "network", "Couldn't save “q3.md”. Try again."],
      [
        new ApiRequestError(404, "not_found", "gone"),
        "invalid",
        "This file was deleted while you were editing. Save a copy to keep your text.",
      ],
      [
        new ApiRequestError(503, "sandbox_update_pending", "wait"),
        "network",
        "Nova's sandbox is being updated. Try again in a minute.",
      ],
    ];
    for (const [apiError, kind, message] of cases) {
      vi.mocked(api.put).mockRejectedValueOnce(apiError);
      const err = await failure(adapter.write({ text: "x", baseVersion: V1 }));
      expect(err.detail).toEqual({ kind, message });
    }
  });

  it("a saved write returns the new version and refreshes the sandbox views", async () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    vi.mocked(api.put).mockResolvedValueOnce({ version: V2, size: 4 });
    const result = await sandbox(queryClient).write({
      text: "mine",
      baseVersion: V1,
      acknowledgeSecrets: true,
    });
    expect(result).toMatchObject({ text: "mine", version: V2 });
    expect(vi.mocked(api.put).mock.calls[0]?.[1]).toMatchObject({
      body: { path: "reports/q3.md", content: "mine", expectedVersion: V1, acknowledgeSecrets: true },
    });
    const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(sandboxKeys.content(NOVA, "reports/q3.md"));
    expect(keys).toContainEqual(sandboxKeys.list(NOVA, "reports"));
  });
});

describe("savedAdapter", () => {
  it("Saved 422 acknowledgeable → warning; Save anyway sends acknowledgeSecrets", async () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const adapter = savedAdapter({ savedFileId: SAVED_ID, name: "offer.md", queryClient });
    expect(adapter.secrets).toBe("warn");

    vi.mocked(api.patch).mockRejectedValueOnce(
      new ApiRequestError(422, "secret_detected", "secret", {
        code: "secret_detected",
        findings: [
          {
            kind: "secret",
            severity: "block",
            source: "builtin",
            count: 1,
            lines: [3],
            samples: ["sk-…abcd"],
          },
        ],
        acknowledgeable: true,
      }),
    );
    const err = await failure(adapter.write({ text: "key", baseVersion: 4 }));
    expect(err.detail).toEqual({
      kind: "secret",
      findings: { lines: [3], samples: [] },
      acknowledgeable: true,
    });

    vi.mocked(api.patch).mockResolvedValueOnce(savedFile({ version: 5 }));
    const result = await adapter.write({ text: "key", baseVersion: 4, acknowledgeSecrets: true });
    expect(api.patch).toHaveBeenLastCalledWith(
      `/api/v1/me/saved-files/${SAVED_ID}`,
      expect.objectContaining({ body: { content: "key", expectedVersion: 4, acknowledgeSecrets: true } }),
    );
    expect(result).toMatchObject({ text: "key", version: 5 });
    expect(invalidate.mock.calls.map((c) => c[0]?.queryKey)).toContainEqual(fileKeys.saved);

    vi.mocked(api.patch).mockRejectedValueOnce(
      new ApiRequestError(409, "saved_version_conflict", "stale", { currentVersion: 6 }),
    );
    expect((await failure(adapter.write({ text: "k", baseVersion: 5 }))).detail).toEqual({
      kind: "conflict",
      currentVersion: 6,
    });
  });

  it("read() pairs a fresh row's version with the bytes fetched after it, without cookies", async () => {
    const order: string[] = [];
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      order.push(path);
      return path.endsWith("/link")
        ? { url: PRESIGNED, expiresAt: "2026-12-11T10:05:00.000Z" }
        : savedFile({ version: 7 });
    });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("héllo"));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = savedAdapter({ savedFileId: SAVED_ID, name: "offer.md", queryClient: new QueryClient() });
    expect(await adapter.read()).toEqual({ text: "héllo", version: 7 });
    expect(order).toEqual([`/api/v1/me/saved-files/${SAVED_ID}`, `/api/v1/me/saved-files/${SAVED_ID}/link`]);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit" });
  });
});

describe("attachmentCopyAdapter", () => {
  it("the copy adapter writes POST /me/saved-files { fromAttachmentId, content, name }", async () => {
    const queryClient = new QueryClient();
    const adapter = attachmentCopyAdapter({ attachmentId: ATTACHMENT, name: "notes.md", queryClient });
    expect(adapter.secrets).toBe("warn");
    const created = savedFile({ id: SAVED_ID, name: "notes.md", folder: "", version: 1 });
    vi.mocked(api.post).mockResolvedValueOnce(created);

    const result = await adapter.write({ text: "x", baseVersion: ATTACHMENT });
    expect(api.post).toHaveBeenCalledWith(
      "/api/v1/me/saved-files",
      expect.objectContaining({ body: { fromAttachmentId: ATTACHMENT, content: "x", name: "notes.md" } }),
    );
    expect(result).toEqual({ text: "x", version: 1, value: created });

    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "saved_files_full_bytes", "full"));
    expect((await failure(adapter.write({ text: "x", baseVersion: ATTACHMENT }))).detail).toEqual({
      kind: "invalid",
      message: "Your saved files are full (1 GB). Delete some to save this one.",
    });
    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(409, "saved_files_full_count", "full", { maxCount: 2000 }),
    );
    expect((await failure(adapter.write({ text: "x", baseVersion: ATTACHMENT }))).detail).toEqual({
      kind: "invalid",
      message: "You have 2,000 saved files, the most you can keep. Delete some to save this one.",
    });

    const words = wordsOf(adapter);
    expect(words.save).toBe("Save copy");
    expect(words.savedToast).toBeNull();
    expect(COPY_WORDS.save).toBe("Save copy");
    for (const call of vi.mocked(api.post).mock.calls)
      expect(Object.keys((call[1] as { body: object }).body)).not.toContain("expectedVersion");
  });

  it("a taken name saves as the next free name at the top of Saved (UI-SPEC § 4.5)", async () => {
    const queryClient = new QueryClient();
    const adapter = attachmentCopyAdapter({ attachmentId: ATTACHMENT, name: "draft.md", queryClient });
    const created = savedFile({ name: "draft (3).md", folder: "", version: 1 });
    vi.mocked(api.post)
      .mockRejectedValueOnce(new ApiRequestError(409, "saved_name_taken", "taken"))
      .mockResolvedValueOnce(created);
    vi.mocked(api.get).mockResolvedValueOnce({
      items: [
        savedFile({ name: "draft.md", folder: "" }),
        savedFile({ name: "draft (2).md", folder: "" }),
        // Another folder's names never count.
        savedFile({ name: "draft (3).md", folder: "notes/" }),
      ],
    });

    expect(await adapter.write({ text: "x", baseVersion: ATTACHMENT })).toEqual({
      text: "x",
      version: 1,
      value: created,
    });
    expect(api.get).toHaveBeenCalledWith("/api/v1/me/saved-files", expect.anything());
    expect(
      vi.mocked(api.post).mock.calls.map((call) => (call[1] as { body: { name: string } }).body.name),
    ).toEqual(["draft.md", "draft (3).md"]);

    // Taken again in between: one retry only, then the sentence.
    vi.mocked(api.post)
      .mockRejectedValueOnce(new ApiRequestError(409, "saved_name_taken", "taken"))
      .mockRejectedValueOnce(new ApiRequestError(409, "saved_name_taken", "taken"));
    vi.mocked(api.get).mockResolvedValueOnce({ items: [savedFile({ name: "draft.md", folder: "" })] });
    expect((await failure(adapter.write({ text: "x", baseVersion: ATTACHMENT }))).detail).toEqual({
      kind: "invalid",
      message: "A file with this name is already here.",
    });
  });

  it("the quota sentence names the server's limit", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(fileKeys.savedQuota, {
      usedBytes: 0,
      maxBytes: 2 * 1_073_741_824,
      usedCount: 0,
      maxCount: 2000,
    });
    const adapter = attachmentCopyAdapter({ attachmentId: ATTACHMENT, name: "notes.md", queryClient });
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "saved_files_full_bytes", "full"));
    expect((await failure(adapter.write({ text: "x", baseVersion: ATTACHMENT }))).detail).toMatchObject({
      message: "Your saved files are full (2 GB). Delete some to save this one.",
    });
    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(409, "saved_files_full_bytes", "full", { maxBytes: 536_870_912 }),
    );
    expect((await failure(adapter.write({ text: "x", baseVersion: ATTACHMENT }))).detail).toMatchObject({
      message: "Your saved files are full (512 MB). Delete some to save this one.",
    });
  });
});

describe("words", () => {
  it("sandbox and Saved word the conflict for their root", () => {
    const sb = { ...wordsOf({ words: SANDBOX_WORDS("Nova") }) };
    const theirs = { text: "t", version: V2 };
    expect(sb.conflictStrip(theirs)).toBe(
      "This file changed while you were editing. Nova or someone else saved it.",
    );
    expect(sb.diffBefore(theirs)).toBe("Current file");
    expect(sb.keepMineHint(theirs)).toBe("Saves your text over the current file.");
    expect(sb.useTheirsHint(theirs)).toBe("Discards your changes and shows the current file.");
    expect(sb.newerStrip(V2)).toBe(
      "Nova changed this file while you were editing. You'll choose what to keep when you save.",
    );

    const sv = wordsOf({ words: SAVED_WORDS });
    expect(sv.conflictStrip(theirs)).toBe("You saved this file somewhere else while editing it here.");
    expect(sv.diffBefore(theirs)).toBe("Saved elsewhere");
    expect(sv.keepMineHint(theirs)).toBe("Saves your text over the other save.");
    expect(sv.useTheirsHint(theirs)).toBe("Discards your changes and shows the other save.");

    const result = { text: "t", version: 1 };
    expect(sb.savedToast?.({ name: "q3.md", result })).toBe("Saved q3.md");
    expect(sv.savedToast?.({ name: "offer.md", result })).toBe("Saved offer.md");
    // D-39: the buttons keep the repo's words.
    expect(JSON.stringify([SANDBOX_WORDS("Nova"), SAVED_WORDS, COPY_WORDS])).not.toContain("Take theirs");
  });

  it("code and plain text edit as plain; Markdown as Markdown", () => {
    const qc = new QueryClient();
    expect(
      sandboxAdapter({ agentId: NOVA, path: "app/config.json", agentName: "Nova", queryClient: qc }).language,
    ).toBe("plain");
    expect(savedAdapter({ savedFileId: SAVED_ID, name: "Notes.MARKDOWN", queryClient: qc }).language).toBe(
      "markdown",
    );
    expect(
      attachmentCopyAdapter({ attachmentId: ATTACHMENT, name: "log.txt", queryClient: qc }).language,
    ).toBe("plain");
  });
});
