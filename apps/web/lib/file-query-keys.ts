import { type FileLocator, locatorKey } from "./file-refs";

/**
 * TanStack Query keys of Files (07.25). Every key starts with `fileKeys.all`; Saved's quota and files start with
 * `fileKeys.saved`, so invalidating Saved after a save, rename, move or delete refreshes the list, the quota line and
 * the open file at once. A link is keyed by its locator (`locatorKey`: ids compared case-insensitively).
 */
export const fileKeys = {
  all: ["files"] as const,
  /** `GET /me/saved-files` and everything under it. */
  saved: ["files", "saved"] as const,
  savedQuota: ["files", "saved", "quota"] as const,
  savedFile: (id: string) => ["files", "saved", "file", id] as const,
  /** `GET /agents/:id/files/uploads?q=` (In chats). */
  uploads: (agentId: string, q: string) => ["files", "uploads", agentId, q] as const,
  /** The versioned text of one sandbox file. */
  sandboxText: (agentId: string, path: string) => ["files", "sandbox-text", agentId, path] as const,
  /** The short-lived JSON link of an attachment or Saved file (D-47). */
  link: (locator: FileLocator) => ["files", "link", locatorKey(locator)] as const,
};
