import type { IncomingMessage, ServerResponse } from "node:http";

/** Types for the TypeScript tests that run the fake official MCP registry in-process (implementation: fake-mcp-registry.mjs). */

export const FAKE_MCP_REGISTRY_DEFAULTS: Readonly<{
  /** The `io.github.ocw-e2e/fake-mcp` record's remote when no option is given. */
  fakeMcpUrl: string;
  mode: "ok";
  status: number;
  /** How long `slow` holds an answer by default (just over the API's 5 s registry timeout). */
  delayMs: number;
}>;

/** One imperative prompt-injection sentence (it names `ocw_http_request`); the second lookalike's description. */
export const HOSTILE_DESCRIPTION: string;

/** The five third-party "holded" lookalike names, in fixture order (the second carries `HOSTILE_DESCRIPTION`). */
export const HOLDED_LOOKALIKE_NAMES: readonly string[];

export interface FakeMcpRegistryRemote {
  type: "streamable-http" | "sse";
  url: string;
}

/** One entry of the v0.1 `servers` array. */
export interface FakeMcpRegistryRecord {
  server: {
    $schema: string;
    /** Matches `^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$`. */
    name: string;
    description: string;
    title?: string;
    version: string;
    repository?: { url: string; source: string };
    websiteUrl?: string;
    remotes: FakeMcpRegistryRemote[];
  };
  _meta: {
    "io.modelcontextprotocol.registry/official": {
      status: "active" | "deprecated" | "deleted";
      publishedAt: string;
      updatedAt: string;
      isLatest: boolean;
    };
  };
}

/** Every fixture, deep-frozen; the fake MCP record carries `FAKE_MCP_REGISTRY_DEFAULTS.fakeMcpUrl`. */
export const FAKE_MCP_REGISTRY_RECORDS: readonly FakeMcpRegistryRecord[];

export interface FakeMcpRegistryOptions {
  /** The fake MCP record's remote (default http://fake-mcp:4291/mcp). */
  fakeMcpUrl?: string;
}

export interface FakeMcpRegistryControl {
  /** Back to the defaults (mode `ok`, zero hits, no queries) before applying the rest. */
  reset?: true;
  /** `fail` answers `status`; `empty` answers no servers; `slow` holds the answer `delayMs`, then answers normally. */
  mode?: "ok" | "fail" | "empty" | "slow";
  /** The status `fail` answers (100-599, default 503). */
  status?: number;
  /** How long `slow` holds an answer (0-30000 ms). */
  delayMs?: number;
}

export interface FakeMcpRegistryState {
  mode: "ok" | "fail" | "empty" | "slow";
  status: number;
  delayMs: number;
  /** `/v0.1/servers` searches since the last reset (a 422 is not counted). */
  hits: number;
  /** The last 50 `search` values (trimmed). */
  queries: string[];
}

/** Returns true for `/registry/v0.1/servers` and `/registry/__control` (it answers asynchronously), else false. */
export interface FakeMcpRegistryHandler {
  (req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  state(): FakeMcpRegistryState;
  /** Applies a control patch in-process; throws on an invalid one. */
  control(patch: FakeMcpRegistryControl): FakeMcpRegistryState;
}

export function createFakeMcpRegistry(opts?: FakeMcpRegistryOptions): FakeMcpRegistryHandler;
