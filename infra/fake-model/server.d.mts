import type { IncomingHttpHeaders, Server } from "node:http";

/** Types for the TypeScript tests that run the fake model in-process (implementation: server.mjs). */

export interface FakeModelRequest {
  /**
   * `search`: the fake SearXNG (`path` carries the query string, `body` is null).
   * `transcription`: `POST /v1/audio/transcriptions` (`body` holds the form fields and the file's name, type and size).
   */
  kind: "models" | "responses" | "openai" | "anthropic" | "search" | "transcription";
  path: string;
  headers: IncomingHttpHeaders;
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are loose JSON so tests can inspect any field
  body: Record<string, any> | null;
}

export function createFakeModelServer(opts?: {
  /** Mounts the fake sandboxd at `/__sandboxd` behind this bearer (default FAKE_SANDBOX_TOKEN; "" = not mounted). */
  sandboxToken?: string;
  mcpToken?: string;
  /** The bearer `/erp-mcp` requires (default OCW_FAKE_ERP_TOKEN, else `e2e-erp-token`). */
  erpToken?: string;
  clawhubArtifactDir?: string;
  onRequest?: (request: FakeModelRequest) => void;
}): Server;
