import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { MemoryFile } from "../../packages/contracts/src/memory";
import { MemoryIndexPage } from "../../packages/contracts/src/memory-index";
import { openPersonalAgentChat } from "./bot-tools";
import { growthSession, received, sendTyped } from "./memory-growth";

export const memoryScopePath = (scope: string) => `/api/v1/memory/scopes/${scope}`;
export const memoryReadPath = (scope: string, path: string) =>
  `${memoryScopePath(scope)}/file?path=${encodeURIComponent(path)}`;
export const memoryIndexPath = (scope: string, folder = "") =>
  `${memoryScopePath(scope)}/index?folder=${encodeURIComponent(folder)}`;
export async function readStoredFile(api: APIRequestContext, scope: string, path = "MEMORY.md") {
  return MemoryFile.parse(
    await (await received(api.get(memoryReadPath(scope, path)), "Read the stored file")).json(),
  );
}
export async function readFolder(api: APIRequestContext, scope: string, folder = "") {
  return MemoryIndexPage.parse(
    await (await received(api.get(memoryIndexPath(scope, folder)), "Read a generated folder page")).json(),
  );
}
export async function folderRule(
  api: APIRequestContext,
  scopeUnitId: string,
  userId: string,
  pathPrefix: string,
) {
  const response = await received(
    api.post("/api/v1/permission-rules", {
      data: {
        scopeUnitId,
        subjectKind: "user",
        subjectId: userId,
        permission: "memory.read",
        pathPrefix,
        effect: "deny",
      },
    }),
    "Restrict a folder",
  );
  return ((await response.json()) as { id: string }).id;
}

/** A new, real owner turn per batch. The local cell submits only model arguments.
 * Server-side turn binding, audience checks, indexing and permission checks are live. */
export async function fileControlSession() {
  type Call = { tool: string; args: Record<string, unknown> };
  let calls: Call[] = [];
  const session = await growthSession("files", { toolCallsFor: () => calls, echoMemorySearch: false });
  const ask = async (page: Page, message: string, batch: Call[]) => {
    const { nova, cell } = session;
    await openPersonalAgentChat(page, nova.id, nova.dmId);
    const before = {
      memory: cell.memoryRequests.length,
      search: cell.searchRequests.length,
      done: cell.doneReports.length,
    };
    calls = batch;
    try {
      await sendTyped(page, nova.dmId, message);
      await expect
        .poll(() => cell.doneReports.slice(before.done).filter((r) => r.agentId === nova.id), {
          timeout: 45000,
        })
        .toHaveLength(1);
      const receipt = cell.doneReports[before.done]!;
      expect(receipt.status).toBeLessThan(300);
      const memory = cell.memoryRequests.slice(before.memory);
      const search = cell.searchRequests.slice(before.search);
      expect([...memory, ...search].map((r) => r.eventId)).toEqual(batch.map(() => receipt.eventId));
      return { memory, search };
    } finally {
      calls = [];
    }
  };
  return { ...session, ask };
}
export const readCall = (scope: string, path: string, index = false) => ({
  tool: "ocw_memory_read",
  args: { scope, path, ...(index ? { view: "index" } : {}) },
});
export const searchCall = (scope: string, query: string) => ({
  tool: "ocw_memory_search",
  args: { query, scopes: [scope] },
});
export function memoryResults(api: APIRequestContext, query: string) {
  return Promise.all(
    ["/memory/search", "/search"].map(async (endpoint) =>
      (
        await received(api.get(`/api/v1${endpoint}?q=${encodeURIComponent(query)}`), "Search visible memory")
      ).text(),
    ),
  );
}
