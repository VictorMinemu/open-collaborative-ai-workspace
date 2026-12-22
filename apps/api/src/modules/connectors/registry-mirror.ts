import { ConnectorRegistryName, normalizeConnectorUrl } from "@ocw/contracts";
import type pg from "pg";
import { z } from "zod";
import type { Core } from "../../core";
import { EgressRefusedError, egressFor, readCapped } from "../../lib/egress";
import { isMemberProposableUrl, type MemberUrlOptions } from "../mcp";
import {
  acceptTemplate,
  type TemplateVariable,
  type TemplateVariableView,
  templateHost,
  templateVariablesView,
} from "./registry-template";

/**
 * 07.41-11 (D-04, R-07; CC-13): the install's local copy of the public MCP registry, following the official aggregator
 * guidance (https://modelcontextprotocol.io/registry/registry-aggregators).
 *
 * - Every hour (`connector_registry.sync`, `23 * * * *` UTC, an empty payload) the worker asks
 *   `GET {base}/v0.1/servers?limit=100[&updated_since=…][&cursor=…]` through the egress guard only (4 MiB, 15 s, no
 *   `privateAllow`) and follows every cursor with the same `updated_since`. A first download asks for everything.
 * - Each page is written through plan 09's guarded definers as ocw_app with no tenant and no user:
 *   `app.mcp_registry_apply` (≤ 500 rows) and `app.mcp_registry_checkpoint`. Registry text is cleaned first (`cut`,
 *   `httpsLink`), and a batch the database still refuses as a whole is retried row by row (`applyRegistryRows`), so one
 *   bad string never blocks its tombstones or the later pages. The pending cursor is saved after every page. The
 *   checkpoint moves only after the last page, to the time the window started; the next window starts ten minutes
 *   before it (the overlap; the writer is idempotent and monotonic by name and `updatedAt`).
 * - A run stops after 200 pages or about 4 minutes and the next one resumes from the saved cursor. A failed request or
 *   an oversized or broken answer stores `last_error_code`, keeps the checkpoint and returns: the job never throws, so
 *   pg-boss does not retry it endlessly. One run at a time per install (a session advisory lock).
 * - `deleted` records become tombstones, `deprecated` ones stay hidden; only the latest version of a server is kept.
 *   A record is kept only with an acceptable remote: lib/mcp-registry.ts's rules (active name pattern, https or a test
 *   host, no credentials, `isMemberProposableUrl`), except that a templated address is kept through `acceptTemplate`.
 *   A live row whose newer record has no acceptable remote any more is removed the same way.
 * - Off when `OCW_MCP_REGISTRY_URL` resolves to null (`off` or empty; unset is the public default): nothing is
 *   scheduled or fetched and search answers `off`.
 *
 * Search reads active rows only and answers names, titles, hosts and kinds: registry descriptions are kept (cut) but
 * never leave this module. Nothing here logs a URL, a name, a description or a query.
 */

export const REGISTRY_SYNC_QUEUE = "connector_registry.sync";
export const REGISTRY_SYNC_CRON = "23 * * * *";

export const REGISTRY_MIRROR_LIMITS = Object.freeze({
  /** Records asked per page (`limit`). */
  pageLimit: 100,
  /** A run's bounds; the next run resumes from the saved cursor. */
  maxPages: 200,
  maxRunMs: 4 * 60_000,
  /** One page through egress. */
  maxBytes: 4 * 1024 * 1024,
  timeoutMs: 15_000,
  /** The next window starts this long before the checkpoint. */
  overlapMs: 10 * 60_000,
  /** Rows per `app.mcp_registry_apply` call (the writer refuses more). */
  applyBatch: 500,
  /** Search hits answered at most. */
  searchHits: 8,
  /** `pg_trgm.word_similarity_threshold` for a search. */
  wordSimilarity: 0.3,
  queryMax: 100,
  titleMax: 200,
  descriptionMax: 1000,
  linkMax: 2048,
  searchTextMax: 600,
  cursorMax: 512,
  headersMax: 8,
} as const);

export type RegistrySigninKind = "direct" | "company_app" | "key" | "unknown";
export type RegistryMirrorCore = Pick<Core, "db" | "env" | "log">;

export interface RegistrySyncCounts {
  upserted: number;
  removed: number;
  hidden: number;
  skipped: number;
}

export type RegistrySyncResult =
  | { state: "off" }
  | { state: "busy" }
  | {
      state: "done" | "partial" | "error";
      pages: number;
      errorCode: string | null;
      counts: RegistrySyncCounts;
    };

export interface RegistrySyncOptions {
  maxPages?: number;
  maxRunMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  /** Test seam: after page `n` was applied and its cursor saved. */
  onPage?: (page: number) => void | Promise<void>;
}

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const USER_AGENT = "ocw-registry-mirror";
const LOCK_KEY = "ocw:connector_registry.sync";
const ERROR_CODE = /^[a-z_]{1,40}$/;
const RegistryVersion = z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/);
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/;

// Lenient per entry: a wrong-typed optional field is dropped, a broken entry is skipped (never the whole page).
const optionalText = z.string().optional().catch(undefined);
const RegistryRemote = z.object({
  type: z.string(),
  url: z.string(),
  headers: z.array(z.unknown()).optional().catch(undefined),
  variables: z.record(z.string(), z.unknown()).optional().catch(undefined),
});
const RegistryEntry = z.object({
  server: z.object({
    name: z.string(),
    version: optionalText,
    title: optionalText,
    description: optionalText,
    websiteUrl: optionalText,
    remotes: z.array(RegistryRemote.nullable().catch(null)).optional().catch(undefined),
  }),
  _meta: z.object({
    [OFFICIAL_META]: z.object({
      status: z.string(),
      updatedAt: z.string(),
      isLatest: z.boolean().optional().catch(undefined),
    }),
  }),
});
type RegistryEntry = z.infer<typeof RegistryEntry>;

const Envelope = z.object({
  servers: z.array(z.unknown()),
  metadata: z
    .object({ nextCursor: z.string().nullable().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

/** One row for `app.mcp_registry_apply` (its column names). */
type ApplyRow =
  | { name: string; status: "deleted"; updated_at_registry: string }
  | {
      name: string;
      version: string;
      title: string | null;
      description: string | null;
      website_url: string | null;
      remote_type: "streamable_http" | "sse";
      remote_url_template: string;
      url_variables: Record<string, TemplateVariable>;
      header_inputs: { name: string; isSecret: boolean }[];
      status: "active" | "deprecated";
      updated_at_registry: string;
      search_text: string;
    };
export type RegistryApplyRow = ApplyRow;

/**
 * Whitespace controls (tab, line breaks, NEL) read as a space, so the words around them stay apart; every other C0 and
 * C1 control character and DEL is dropped (U+0000 included, which PostgreSQL text and jsonb refuse).
 */
function withoutControls(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if ((c >= 0x09 && c <= 0x0d) || c === 0x85) out += " ";
    // 07.41-15 review: format characters (\p{Cf}: bidi overrides and isolates, zero-width marks, BOM, soft hyphen)
    // are dropped too, so no stored title can look like another one.
    else if (c > 0x1f && (c < 0x7f || c > 0x9f) && !FORMAT_CHAR.test(ch)) out += ch;
  }
  return out;
}

/** One format character (Unicode general category Cf). */
const FORMAT_CHAR = /^\p{Cf}$/u;

/**
 * Registry text as the database can hold it: whitespace controls read as spaces, every other control character
 * and every format character (\p{Cf}) dropped, a lone surrogate replaced by U+FFFD (`toWellFormed`); then at most `max` UTF-16 units, never ending in half
 * a surrogate pair; blank = null. One bad string can otherwise fail the whole `app.mcp_registry_apply` batch.
 */
export function cut(text: string | undefined, max: number): string | null {
  const trimmed = text === undefined ? undefined : withoutControls(text.toWellFormed()).trim();
  if (!trimmed) return null;
  let out = trimmed.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (out.length < trimmed.length && last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/** An https address as the URL parser serialised it (`URL.href`: controls and lone surrogates percent-encoded). */
export function httpsLink(raw: string | undefined): string | null {
  if (!raw || raw.length > REGISTRY_MIRROR_LIMITS.linkMax) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.href.length > REGISTRY_MIRROR_LIMITS.linkMax) return null;
  return url.href;
}

/** NFKC, lowercase, collapsed spaces. */
function normalizeWords(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** The name's last segment, the title and the namespace's labels, normalised and de-duplicated. */
function searchTextOf(name: string, title: string | null): string {
  const slash = name.indexOf("/");
  const words = normalizeWords(
    [name.slice(slash + 1), title ?? "", name.slice(0, slash).replaceAll(".", " ")].join(" "),
  ).split(" ");
  return cut([...new Set(words.filter(Boolean))].join(" "), REGISTRY_MIRROR_LIMITS.searchTextMax) ?? name;
}

interface AcceptedRemote {
  template: string;
  variables: Record<string, TemplateVariable>;
  headers: { name: string; isSecret: boolean }[];
}

function memberOptions(env: Core["env"]): MemberUrlOptions {
  return { production: env.NODE_ENV === "production", testHosts: env.OCW_EGRESS_TEST_HOSTS };
}

/** The header names a remote needs (never a value), or null when one cannot be stored. */
function headersOf(raw: unknown[] | undefined): { name: string; isSecret: boolean }[] | null {
  const list = raw ?? [];
  if (list.length > REGISTRY_MIRROR_LIMITS.headersMax) return null;
  const out: { name: string; isSecret: boolean }[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (item === null || typeof item !== "object") return null;
    const { name, isSecret } = item as { name?: unknown; isSecret?: unknown };
    if (typeof name !== "string" || !HEADER_NAME.test(name)) return null;
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, isSecret: isSecret === true });
  }
  return out;
}

function acceptRemote(remote: z.infer<typeof RegistryRemote>, opts: MemberUrlOptions): AcceptedRemote | null {
  const headers = headersOf(remote.headers);
  if (!headers) return null;
  if (remote.url.includes("{")) {
    const accepted = acceptTemplate(remote.url, remote.variables, opts);
    return accepted.ok ? { template: accepted.template, variables: accepted.variables, headers } : null;
  }
  let url: URL;
  try {
    url = new URL(remote.url);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const testHost = opts.production === false && opts.testHosts?.has(host) === true;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && testHost)) return null;
  const normalized = normalizeConnectorUrl(remote.url);
  if (normalized === null || !isMemberProposableUrl(normalized, opts).ok) return null;
  return { template: normalized, variables: {}, headers };
}

/** The row to apply for a live record, or null when it has no acceptable remote. */
function liveRow(entry: RegistryEntry, status: "active" | "deprecated", at: string, opts: MemberUrlOptions) {
  const { server } = entry;
  if (!RegistryVersion.safeParse(server.version).success) return null;
  const remotes = (server.remotes ?? []).filter((r) => r !== null);
  for (const [type, stored] of [
    ["streamable-http", "streamable_http"],
    ["sse", "sse"],
  ] as const) {
    for (const remote of remotes) {
      if (remote.type !== type) continue;
      const accepted = acceptRemote(remote, opts);
      if (!accepted) continue;
      const title = cut(server.title, REGISTRY_MIRROR_LIMITS.titleMax);
      const row: ApplyRow = {
        name: server.name,
        version: server.version as string,
        title,
        description: cut(server.description, REGISTRY_MIRROR_LIMITS.descriptionMax),
        website_url: httpsLink(server.websiteUrl),
        remote_type: stored,
        remote_url_template: accepted.template,
        url_variables: accepted.variables,
        header_inputs: accepted.headers,
        status,
        updated_at_registry: at,
        search_text: searchTextOf(server.name, title),
      };
      return row;
    }
  }
  return null;
}

/** The rows a page asks for; `unacceptable` lists live records that have no acceptable remote any more. */
function rowsOf(servers: unknown[], opts: MemberUrlOptions): { rows: ApplyRow[]; unacceptable: ApplyRow[] } {
  // Only the latest version of a server counts, and within a page the newest record of a name.
  const latest = new Map<string, { entry: RegistryEntry; at: string; ms: number }>();
  for (const item of servers) {
    const parsed = RegistryEntry.safeParse(item);
    if (!parsed.success) continue;
    const meta = parsed.data._meta[OFFICIAL_META];
    if (meta.isLatest === false) continue;
    if (!ConnectorRegistryName.safeParse(parsed.data.server.name).success) continue;
    const ms = Date.parse(meta.updatedAt);
    if (!Number.isFinite(ms)) continue;
    const prev = latest.get(parsed.data.server.name);
    if (prev && prev.ms > ms) continue;
    latest.set(parsed.data.server.name, { entry: parsed.data, at: meta.updatedAt, ms });
  }
  const rows: ApplyRow[] = [];
  const unacceptable: ApplyRow[] = [];
  for (const [name, { entry, at }] of latest) {
    const status = entry._meta[OFFICIAL_META].status;
    if (status === "deleted") {
      rows.push({ name, status: "deleted", updated_at_registry: at });
    } else if (status === "active" || status === "deprecated") {
      const row = liveRow(entry, status, at, opts);
      if (row) rows.push(row);
      else unacceptable.push({ name, status: "deleted", updated_at_registry: at });
    }
  }
  return { rows, unacceptable };
}

type PageResult =
  | { ok: true; servers: unknown[]; nextCursor: string | null }
  | { ok: false; code: string; cursorRefused?: true };

async function fetchPage(
  core: RegistryMirrorCore,
  base: string,
  since: Date | null,
  cursor: string | null,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<PageResult> {
  const params = new URLSearchParams({ limit: String(REGISTRY_MIRROR_LIMITS.pageLimit) });
  if (since) params.set("updated_since", since.toISOString());
  if (cursor) params.set("cursor", cursor);
  let text: string;
  try {
    const res = await egressFor(core.env).fetch(
      `${base}/v0.1/servers?${params.toString()}`,
      {
        method: "GET",
        headers: { accept: "application/json", "accept-encoding": "gzip", "user-agent": USER_AGENT },
        ...(signal ? { signal } : {}),
      },
      { timeoutMs: REGISTRY_MIRROR_LIMITS.timeoutMs, maxBytes },
    );
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      // A cursor the registry no longer knows restarts the window instead of failing every hour.
      if (cursor && (res.status === 400 || res.status === 422))
        return { ok: false, code: "cursor_refused", cursorRefused: true };
      return { ok: false, code: "upstream_error" };
    }
    const body = await readCapped(res, maxBytes);
    if (body.truncated) return { ok: false, code: "too_large" };
    text = body.text;
  } catch (err) {
    if (err instanceof EgressRefusedError && ERROR_CODE.test(err.code)) return { ok: false, code: err.code };
    return { ok: false, code: "network_error" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, code: "bad_response" };
  }
  const envelope = Envelope.safeParse(raw);
  if (!envelope.success) return { ok: false, code: "bad_response" };
  const next = envelope.data.metadata?.nextCursor ?? null;
  if (next !== null && (next.length === 0 || next.length > REGISTRY_MIRROR_LIMITS.cursorMax))
    return { ok: false, code: "bad_response" };
  return { ok: true, servers: envelope.data.servers, nextCursor: next };
}

interface SyncState {
  checkpoint: Date | null;
  pending_since: Date | null;
  pending_cursor: string | null;
  last_ok_at: Date | null;
}

async function saveCheckpoint(client: pg.PoolClient, s: SyncState, errorCode: string | null): Promise<void> {
  await client.query("select app.mcp_registry_checkpoint($1, $2, $3, $4, $5)", [
    s.checkpoint,
    s.pending_since,
    s.pending_cursor,
    s.last_ok_at,
    errorCode,
  ]);
}

/** A PostgreSQL data exception (SQLSTATE class 22: a value the statement cannot hold), as opposed to any other failure. */
export function isRowDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("22");
}

async function applyBatch(
  client: pg.PoolClient,
  batch: ApplyRow[],
  counts: RegistrySyncCounts,
): Promise<void> {
  const { rows: out } = await client.query<{ r: RegistrySyncCounts }>(
    "select app.mcp_registry_apply($1::jsonb) as r",
    [JSON.stringify(batch)],
  );
  const r = out[0]?.r;
  if (!r) return;
  counts.upserted += r.upserted;
  counts.removed += r.removed;
  counts.hidden += r.hidden;
  counts.skipped += r.skipped;
}

/**
 * Applies rows in batches through `app.mcp_registry_apply`. The definer already skips a row its own checks refuse, but
 * a value the `jsonb` parameter cannot hold fails the whole statement; such a batch is retried one row at a time and
 * only the row the database still refuses is skipped (and counted), so the batch's tombstones and the later pages
 * still apply. Any other failure propagates. The connection runs no transaction, so a refused statement leaves it
 * usable.
 */
export async function applyRegistryRows(
  client: pg.PoolClient,
  rows: ApplyRow[],
  counts: RegistrySyncCounts,
): Promise<void> {
  for (let i = 0; i < rows.length; i += REGISTRY_MIRROR_LIMITS.applyBatch) {
    const batch = rows.slice(i, i + REGISTRY_MIRROR_LIMITS.applyBatch);
    try {
      await applyBatch(client, batch, counts);
    } catch (err) {
      if (!isRowDataError(err)) throw err;
      for (const row of batch) {
        try {
          await applyBatch(client, [row], counts);
        } catch (rowErr) {
          if (!isRowDataError(rowErr)) throw rowErr;
          counts.skipped += 1;
        }
      }
    }
  }
}

/**
 * One bounded sync run (see the module comment). Runs with no tenant; never throws for a registry or database
 * failure: it records an error code and returns.
 */
export async function syncRegistryMirror(
  core: RegistryMirrorCore,
  opts: RegistrySyncOptions = {},
): Promise<RegistrySyncResult> {
  const raw = core.env.mcpRegistryUrl;
  if (!raw) return { state: "off" };
  const base = raw.replace(/\/+$/, "");
  const maxPages = opts.maxPages ?? REGISTRY_MIRROR_LIMITS.maxPages;
  const maxBytes = opts.maxBytes ?? REGISTRY_MIRROR_LIMITS.maxBytes;
  const deadline = Date.now() + (opts.maxRunMs ?? REGISTRY_MIRROR_LIMITS.maxRunMs);
  const memberOpts = memberOptions(core.env);
  const counts: RegistrySyncCounts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
  let pages = 0;

  let client: pg.PoolClient;
  try {
    client = await core.db.pool.connect();
  } catch {
    return { state: "error", pages, errorCode: "database_error", counts };
  }
  let locked = false;
  try {
    locked =
      (
        await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as ok", [
          LOCK_KEY,
        ])
      ).rows[0]?.ok === true;
    if (!locked) return { state: "busy" };
    const s: SyncState = (
      await client.query<SyncState>(
        "select checkpoint, pending_since, pending_cursor, last_ok_at from app.mcp_registry_sync where id = 1",
      )
    ).rows[0] ?? { checkpoint: null, pending_since: null, pending_cursor: null, last_ok_at: null };
    // The window keeps its start (the next checkpoint) and its `updated_since` until its last page.
    s.pending_since ??= new Date();
    const since = s.checkpoint ? new Date(s.checkpoint.getTime() - REGISTRY_MIRROR_LIMITS.overlapMs) : null;
    try {
      for (;;) {
        if (pages >= maxPages || Date.now() >= deadline || opts.signal?.aborted) {
          await saveCheckpoint(client, s, null);
          return { state: "partial", pages, errorCode: null, counts };
        }
        const page = await fetchPage(core, base, since, s.pending_cursor, maxBytes, opts.signal);
        if (!page.ok) {
          if (page.cursorRefused) s.pending_cursor = null;
          await saveCheckpoint(client, s, page.code);
          return { state: "error", pages, errorCode: page.code, counts };
        }
        const { rows, unacceptable } = rowsOf(page.servers, memberOpts);
        if (unacceptable.length > 0) {
          // Only a live row is removed when its newer record has no acceptable remote; others are never stored.
          const { rows: live } = await client.query<{ name: string }>(
            "select name from app.mcp_registry_servers where name = any($1::text[]) and status <> 'deleted'",
            [unacceptable.map((r) => r.name)],
          );
          const names = new Set(live.map((r) => r.name));
          rows.push(...unacceptable.filter((r) => names.has(r.name)));
        }
        await applyRegistryRows(client, rows, counts);
        pages += 1;
        if (page.nextCursor !== null) {
          if (page.nextCursor === s.pending_cursor) {
            await saveCheckpoint(client, s, "cursor_loop");
            return { state: "error", pages, errorCode: "cursor_loop", counts };
          }
          s.pending_cursor = page.nextCursor;
          await saveCheckpoint(client, s, null);
          await opts.onPage?.(pages);
          continue;
        }
        await saveCheckpoint(
          client,
          { checkpoint: s.pending_since, pending_since: null, pending_cursor: null, last_ok_at: new Date() },
          null,
        );
        await opts.onPage?.(pages);
        return { state: "done", pages, errorCode: null, counts };
      }
    } catch (err) {
      core.log.warn({ errName: err instanceof Error ? err.name : "unknown" }, "registry mirror: sync failed");
      await saveCheckpoint(client, s, "database_error").catch(() => {});
      return { state: "error", pages, errorCode: "database_error", counts };
    }
  } catch (err) {
    core.log.warn({ errName: err instanceof Error ? err.name : "unknown" }, "registry mirror: sync failed");
    return { state: "error", pages, errorCode: "database_error", counts };
  } finally {
    // 07.41 review LO-05: a session lock that could not be released must never go back to the pool with the
    // connection (every later sync would answer busy until the pool recycled it): destroy that connection instead.
    let unlockFailed = false;
    if (locked)
      await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [LOCK_KEY]).catch(() => {
        unlockFailed = true;
      });
    client.release(unlockFailed ? true : undefined);
  }
}

export interface RegistryMirrorRegistration {
  /** Runs the first sync now, in the background, on a worker instance that never synced (call once ready). */
  start(): Promise<void>;
  /** Resolves when a background run started by `start` has finished. */
  settled(): Promise<void>;
  /** Stops a background run at its next page. */
  stop(): void;
}

/**
 * Registers the hourly tick and its worker; null (nothing scheduled) when the registry is off. Workers and the tick
 * run only where `OCW_JOBS_WORKER` is on, and `start` runs the first sync right away there when none ever finished.
 */
export function registerRegistryMirror(
  core: RegistryMirrorCore & Pick<Core, "jobs">,
): RegistryMirrorRegistration | null {
  if (!core.env.mcpRegistryUrl) return null;
  core.jobs.schedule(REGISTRY_SYNC_QUEUE, REGISTRY_SYNC_CRON);
  core.jobs.work(REGISTRY_SYNC_QUEUE, async (_data, ctx) => {
    await syncRegistryMirror(core, { signal: ctx.signal }).catch(() => {});
  });
  const controller = new AbortController();
  let running: Promise<unknown> = Promise.resolve();
  return {
    async start() {
      if (core.env.OCW_JOBS_WORKER !== "on" || controller.signal.aborted) return;
      try {
        const { rows } = await core.db.pool.query<{ last_ok_at: Date | null }>(
          "select last_ok_at from app.mcp_registry_sync where id = 1",
        );
        if (rows[0]?.last_ok_at) return;
      } catch {
        return;
      }
      running = syncRegistryMirror(core, { signal: controller.signal }).catch(() => {});
    },
    async settled() {
      await running;
    },
    stop() {
      controller.abort();
    },
  };
}

export interface RegistryMirrorHit {
  name: string;
  title: string | null;
  /** The host a person sees (a template's whole host pattern, `templateHost`). */
  host: string;
  /** The address key (`normalizeConnectorUrl`) of a plain address; null for a template (known only once filled). */
  urlKey: string | null;
  kind: RegistrySigninKind;
  /** True when the address needs values (a choice card or the admin's sentence). */
  templated: boolean;
  /** The row's version and registry time as stored: a choice card binds the tap to exactly this row. */
  version: string;
  updatedAtRegistry: string;
}

export type RegistryMirrorSearch = { state: "off" } | { state: "ok"; hits: RegistryMirrorHit[] };

function hostOf(template: string): string | null {
  if (template.includes("{")) return templateHost(template);
  try {
    return new URL(template).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const KIND_ORDER = `case signin_kind when 'direct' then 0 when 'unknown' then 1 when 'key' then 2 else 3 end`;

/**
 * Searches active mirror rows by word similarity (pg_trgm in schema `app`, threshold 0.3), ranked by the way in
 * (direct, unknown, key, company app), then similarity, then name; at most 8 hits.
 */
export async function searchRegistryMirror(
  core: Pick<Core, "db" | "env">,
  words: string,
  opts: { limit?: number } = {},
): Promise<RegistryMirrorSearch> {
  if (!core.env.mcpRegistryUrl) return { state: "off" };
  const query = normalizeWords(words).slice(0, REGISTRY_MIRROR_LIMITS.queryMax);
  const limit = Math.max(
    1,
    Math.min(opts.limit ?? REGISTRY_MIRROR_LIMITS.searchHits, REGISTRY_MIRROR_LIMITS.searchHits),
  );
  if (query.length < 2) return { state: "ok", hits: [] };
  const client = await core.db.pool.connect();
  let rows: {
    name: string;
    version: string;
    at: string;
    title: string | null;
    remote_url_template: string;
    signin_kind: RegistrySigninKind;
  }[];
  try {
    await client.query("begin read only");
    await client.query("select set_config('pg_trgm.word_similarity_threshold', $1, true)", [
      String(REGISTRY_MIRROR_LIMITS.wordSimilarity),
    ]);
    ({ rows } = await client.query(
      `select name, version, to_json(updated_at_registry) #>> '{}' as at, title, remote_url_template, signin_kind
         from app.mcp_registry_servers
        where status = 'active' and $1 OPERATOR(app.<%) search_text
        order by ${KIND_ORDER}, app.word_similarity($1, search_text) desc, name
        limit $2`,
      [query, limit],
    ));
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const hits: RegistryMirrorHit[] = [];
  for (const row of rows) {
    const host = hostOf(row.remote_url_template);
    if (!host) continue;
    const templated = row.remote_url_template.includes("{");
    hits.push({
      name: row.name,
      title: row.title,
      host,
      urlKey: templated ? null : normalizeConnectorUrl(row.remote_url_template),
      kind: row.signin_kind,
      templated,
      version: row.version,
      updatedAtRegistry: row.at,
    });
  }
  return { state: "ok", hits };
}

/** One active mirror row, for the install station: never the registry's description. */
export interface RegistryMirrorEntry {
  name: string;
  version: string;
  /** The row's registry time as stored (ISO 8601, full precision): `markSigninKind` matches it exactly. */
  updatedAtRegistry: string;
  title: string | null;
  host: string;
  remoteType: "streamable-http" | "sse";
  /** The stored address: a plain URL, or a template for `substituteTemplate`. */
  template: string;
  templated: boolean;
  urlVariables: Record<string, TemplateVariable>;
  variables: TemplateVariableView[];
  headers: { name: string; isSecret: boolean }[];
  kind: RegistrySigninKind;
}

export async function registryMirrorEntry(
  core: Pick<Core, "db">,
  name: string,
): Promise<RegistryMirrorEntry | null> {
  const { rows } = await core.db.pool.query<{
    name: string;
    version: string;
    at: string;
    title: string | null;
    remote_type: "streamable_http" | "sse";
    remote_url_template: string;
    url_variables: Record<string, TemplateVariable>;
    header_inputs: { name: string; isSecret: boolean }[];
    signin_kind: RegistrySigninKind;
  }>(
    `select name, version, to_json(updated_at_registry) #>> '{}' as at, title, remote_type, remote_url_template,
            url_variables, header_inputs, signin_kind
       from app.mcp_registry_servers where name = $1 and status = 'active'`,
    [name],
  );
  const row = rows[0];
  if (!row) return null;
  const host = hostOf(row.remote_url_template);
  if (!host) return null;
  const templated = row.remote_url_template.includes("{");
  return {
    name: row.name,
    version: row.version,
    updatedAtRegistry: row.at,
    title: row.title,
    host,
    remoteType: row.remote_type === "streamable_http" ? "streamable-http" : "sse",
    template: row.remote_url_template,
    templated,
    urlVariables: row.url_variables,
    variables: templated
      ? templateVariablesView({ template: row.remote_url_template, variables: row.url_variables })
      : [],
    headers: row.header_inputs,
    kind: row.signin_kind,
  };
}

/**
 * Caches the way in found for exactly the row that was checked (name, version and registry time, read when the check
 * started) through `app.mcp_registry_set_signin_kind`. False when the row moved on or was removed: discard the result.
 */
export async function markSigninKind(
  core: Pick<Core, "db">,
  row: Pick<RegistryMirrorEntry, "name" | "version" | "updatedAtRegistry">,
  kind: RegistrySigninKind,
): Promise<boolean> {
  const { rows } = await core.db.pool.query<{ ok: boolean }>(
    "select app.mcp_registry_set_signin_kind($1, $2, $3::timestamptz, $4) as ok",
    [row.name, row.version, row.updatedAtRegistry, kind],
  );
  return rows[0]?.ok === true;
}

export interface RegistryMirrorStatus {
  state: "off" | "never" | "ok" | "error";
  lastOkAt: string | null;
  errorCode: string | null;
  /** Active rows. */
  servers: number;
}

/** For the Settings line (plan 12): off, never synced, last success, or the last error. */
export async function registryMirrorStatus(core: Pick<Core, "db" | "env">): Promise<RegistryMirrorStatus> {
  const { rows } = await core.db.pool.query<{
    last_ok_at: Date | null;
    last_error_code: string | null;
    servers: string;
  }>(
    `select s.last_ok_at, s.last_error_code,
            (select count(*) from app.mcp_registry_servers where status = 'active') as servers
       from (select 1) one left join app.mcp_registry_sync s on s.id = 1`,
  );
  const row = rows[0];
  const lastOkAt = row?.last_ok_at ? row.last_ok_at.toISOString() : null;
  const errorCode = row?.last_error_code ?? null;
  const servers = Number(row?.servers ?? 0);
  if (!core.env.mcpRegistryUrl) return { state: "off", lastOkAt, errorCode, servers };
  return { state: errorCode ? "error" : lastOkAt ? "ok" : "never", lastOkAt, errorCode, servers };
}
