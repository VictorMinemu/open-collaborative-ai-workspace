import type { IncomingMessage, ServerResponse } from "node:http";

export function claudeModel(id: string, extra?: Record<string, unknown>): Record<string, unknown>;
export function gptModel(id: string, released?: number): Record<string, unknown>;
export function catalogueModel(
  id: string,
  extra?: { inputs?: string[]; outputs?: string[]; released?: number; tools?: boolean },
): Record<string, unknown>;
export function planModel(slug: string, extra?: Record<string, unknown>): Record<string, unknown>;
export const FUTURE: Record<"anthropic" | "openai" | "catalogue" | "plan", () => Record<string, unknown>>;
export type FakeModelLists = ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>) & {
  /** The next answers of a key ("catalogue" for the public one): a status, a body or both. */
  set(key: string, own: { status?: number; body?: unknown }): void;
  clear(): void;
};
export function createFakeModelLists(): FakeModelLists;
