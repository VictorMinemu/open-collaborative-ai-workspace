import type { MemoryFile } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { memoryAdapter, saveDraft } from "./text-file-adapter";

const file = { id: "root", scopeId: "scope", path: "MEMORY.md" };
const source = `A complete first line.\n\n${"x".repeat(8200)}`;
const saved: MemoryFile = {
  ...file,
  version: 4,
  content: "A complete first line.\n\n",
  viewerCan: ["read", "write"],
  updatedAt: "2026-12-11T00:00:00Z",
  updatedBy: { kind: "user", id: "u", displayName: "Robin", onBehalfOf: null },
  bytes: 24,
  references: [{ kind: "continuation", path: "topics/one.md", label: "Open topic" }],
};
it("reads the new head and continuation from the response, never from the pre-save draft", async () => {
  const update = vi.fn(async () => saved);
  const adapter = memoryAdapter({ file, update, queryClient: new QueryClient() });
  expect(adapter.splitPreview?.(source)?.head).toBe(saved.content);
  expect(adapter.splitPreview?.(source)?.rest).toBe("x".repeat(8200));
  expect(await adapter.write({ text: source, baseVersion: 3 })).toMatchObject({
    text: saved.content,
    version: 4,
    continuation: { scopeId: "scope", path: "topics/one.md" },
  });
  expect(update).toHaveBeenCalledWith({ fileId: "root", content: source, expectedVersion: 3 });
  const nested = memoryAdapter({
    file: { ...file, path: "topics/MEMORY.md" },
    update,
    queryClient: new QueryClient(),
  });
  expect(nested.splitPreview).toBeUndefined();
});
it("keeps the complete draft through a disallowed move", async () => {
  const adapter = memoryAdapter({
    file,
    update: async () => {
      throw new ApiRequestError(403, "forbidden", "Forbidden");
    },
    queryClient: new QueryClient(),
  });
  adapter.drafts!.start({ key: adapter.key, original: "before", baseVersion: 3 });
  adapter.drafts!.getState().update(source);
  const result = await saveDraft(adapter, { text: source, baseVersion: 3 }, file.path);
  expect(result.ok).toBe(false);
  expect(adapter.drafts!.getState().draft?.content).toBe(source);
  adapter.drafts!.getState().clear();
});
