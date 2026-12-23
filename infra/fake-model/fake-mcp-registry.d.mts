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

/** A registry Input (the official `KeyValueInput` / variable shape), as the 07.41 fixtures carry it. */
export interface FakeMcpRegistryInput {
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  format?: string;
  default?: string;
  placeholder?: string;
  choices?: string[];
}

export interface FakeMcpRegistryRemote {
  type: "streamable-http" | "sse";
  /** May contain `{variable}` placeholders (the 07.26 tenant proxy, the 07.41 `zendesk-like` record). */
  url: string;
  /** Headers the person supplies (`io.github.fake/keyed`: a secret, required `X-Api-Key`). */
  headers?: (FakeMcpRegistryInput & { name: string })[];
  /** URL template variables (`io.github.fake/zendesk-like`: a free `subdomain`, a `region` with choices eu, us). */
  variables?: Record<string, FakeMcpRegistryInput>;
}

export type FakeMcpRegistryStatus = "active" | "deprecated" | "deleted";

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
      status: FakeMcpRegistryStatus;
      publishedAt: string;
      updatedAt: string;
      isLatest: boolean;
    };
  };
}

/**
 * Every fixture, deep-frozen, in order: the eleven 07.26 records (updatedAt 2026-11-20T16:40:00Z), then
 * `io.github.fake/zendesk-like`, `io.github.fake/keyed` and `io.github.fake/tasks` (07.41-03; updatedAt 2026-12-01,
 * 12-02 and 12-03 at 09:00Z). The fake MCP record carries `FAKE_MCP_REGISTRY_DEFAULTS.fakeMcpUrl`; the keyed and tasks
 * records carry placeholders on `fake-mcp:4291`, served on the request's origin (or their options) instead.
 */
export const FAKE_MCP_REGISTRY_RECORDS: readonly FakeMcpRegistryRecord[];

export interface FakeMcpRegistryOptions {
  /** The fake MCP record's remote (default http://fake-mcp:4291/mcp). */
  fakeMcpUrl?: string;
  /** `io.github.fake/keyed`'s remote (default: the request's origin + `/keyed/mcp`). */
  keyedMcpUrl?: string;
  /** `io.github.fake/tasks`'s remote, the fake OAuth MCP (default: the request's origin + `/mcp-oauth/mcp`). */
  tasksMcpUrl?: string;
}

/** One `touch`: the record's updatedAt becomes now, its status `status` (unchanged when omitted). */
export interface FakeMcpRegistryTouch {
  name: string;
  status?: FakeMcpRegistryStatus;
}

export interface FakeMcpRegistryControl {
  /** Back to the defaults (mode `ok`, no page cap, the fixtures' statuses and times, zero counters) before the rest. */
  reset?: true;
  /** `fail` answers `status`; `empty` answers no servers; `slow` holds the answer `delayMs`, then answers normally. */
  mode?: "ok" | "fail" | "empty" | "slow";
  /** The status `fail` answers (100-599, default 503). */
  status?: number;
  /** How long `slow` holds an answer (0-30000 ms). */
  delayMs?: number;
  /** Caps every page whatever `limit` asks (1-100); null removes the cap. */
  pageSize?: number | null;
  /** Marks records changed now (an unknown name refuses the whole patch). */
  touch?: FakeMcpRegistryTouch | FakeMcpRegistryTouch[];
}

export interface FakeMcpRegistryState {
  mode: "ok" | "fail" | "empty" | "slow";
  status: number;
  delayMs: number;
  /** The page cap, or null. */
  pageSize: number | null;
  /** `/v0.1/servers` answers since the last reset, searches and listings (a 422 is not counted). */
  hits: number;
  /** The last 50 `search` values (trimmed). */
  queries: string[];
  /** Requests that carried `updated_since` since the last reset (a 422 is not counted). */
  incrementalHits: number;
  /** The last 50 `updated_since` values, as sent. */
  sinceValues: string[];
}

/**
 * Returns true for `/registry/v0.1/servers` and `/registry/__control` (it answers asynchronously), else false.
 * `/v0.1/servers` without `search` but with `updated_since`, `include_deleted`, `limit` or `cursor` is the mirror's
 * listing: active records only, or every status with `updated_since` (at or after it) or `include_deleted=true`,
 * paged by an opaque `metadata.nextCursor`.
 */
export interface FakeMcpRegistryHandler {
  (req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  state(): FakeMcpRegistryState;
  /** Applies a control patch in-process; throws on an invalid one. */
  control(patch: FakeMcpRegistryControl): FakeMcpRegistryState;
}

export function createFakeMcpRegistry(opts?: FakeMcpRegistryOptions): FakeMcpRegistryHandler;
