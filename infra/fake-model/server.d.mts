import type { IncomingHttpHeaders, Server } from "node:http";

/** The model also serves the offline pages, /src/*, /info, /embed and /rerank on the same listener.
 * Web research tests needing only those paths can use startFakeWeb from fake-web.mjs. */

export interface FakeModelRequest {
  /**
   * `search`: the fake SearXNG (`path` carries the query string, `body` is null).
   * `transcription`: `POST /v1/audio/transcriptions` (`body` holds the form fields and the file's name, type and size).
   * `anthropic_count_tokens`: `POST /v1/messages/count_tokens`; `anthropic_models`: `GET /v1/models` with an
   * `anthropic-version` header (07.18.1-02).
   */
  kind:
    | "models"
    | "responses"
    | "openai"
    | "anthropic"
    | "anthropic_count_tokens"
    | "anthropic_models"
    | "search"
    | "transcription";
  path: string;
  headers: IncomingHttpHeaders;
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are loose JSON so tests can inspect any field
  body: Record<string, any> | null;
  /**
   * SHA-256 (hex) of the exact body bytes received, on `/v1/messages`, `/v1/messages/count_tokens` and `/v1/responses`;
   * else null.
   */
  rawBodySha256?: string | null;
  /**
   * The query string with its `?` ("" for none), on the Anthropic routes (07.18.1-10), `/v1/responses` and the plan
   * catalog (07.18.1-12); else absent.
   */
  query?: string;
  /** Set on a `hold_open` request: false while it is held, true once its client disconnected. */
  aborted?: boolean;
}

/**
 * A per-bearer upstream behaviour (07.18.1-02), set through `POST /__fake/upstream-behaviour`
 * `{ provider: "anthropic" | "openai", bearer, behaviour, times? }` and cleared by `DELETE` on the same path.
 */
export type UpstreamBehaviour =
  | "ok"
  | "limit_429"
  | "throttle_429"
  | "auth_401"
  | "slow_stream"
  | "hold_open";

export function createFakeModelServer(opts?: {
  /** Mounts the fake sandboxd at `/__sandboxd` behind this bearer (default FAKE_SANDBOX_TOKEN; "" = not mounted). */
  sandboxToken?: string;
  mcpToken?: string;
  /** The bearer `/erp-mcp` requires (default OCW_FAKE_ERP_TOKEN, else `e2e-erp-token`). */
  erpToken?: string;
  clawhubArtifactDir?: string;
  /** The fake MCP registry's `io.github.ocw-e2e/fake-mcp` remote (default `http://fake-mcp:<PORT>/mcp`, 07.26-08). */
  registryFakeMcpUrl?: string;
  onRequest?: (request: FakeModelRequest) => void;
}): Server;
