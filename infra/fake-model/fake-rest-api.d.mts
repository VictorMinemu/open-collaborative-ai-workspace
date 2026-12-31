import type { IncomingMessage, ServerResponse } from "node:http";
export interface FakeRestControl {
  reset?: boolean;
  key?: string | null;
  auth?: {
    kind: "api_key_header" | "api_key_query" | "basic" | "bearer";
    prefix?: string;
    tokens?: string[];
  };
  mode?: "ok" | "redirect" | "bigBody" | "binary" | "htmlError";
  status?: number;
  delayMs?: number;
  /** A fixed status, without a body, for a path. */
  answers?: Record<string, number>;
}
export type FakeRestStats = {
  requests: { method: string; path: string; authKind: string; queryKeys: string[]; accept?: string | null }[];
};
export interface FakeRestApi {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  stats(): FakeRestStats;
  reset(): void;
  setKey(value: string | null): void;
  configure(patch: FakeRestControl): FakeRestStats;
}
export function createFakeRestApi(options?: FakeRestControl): FakeRestApi;
