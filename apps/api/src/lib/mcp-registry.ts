import { createHash } from "node:crypto";
import { ConnectorRegistryName, type ConnectorRegistryState, normalizeConnectorUrl } from "@ocw/contracts";
import { z } from "zod";
import { type Egress, readCapped } from "./egress";
import type { RedisBus } from "./redis";

/**
 * The official MCP registry client (07.26 D-25 step 2, D-26; RESEARCH Q7): `GET {base}/v0.1/servers?search=…&
 * version=latest&limit=20` (the frozen v0.1 API), only through the egress guard (5 s, 1 MiB, no `privateAllow`: the
 * registry is a public host), cached in Redis per normalised query, and switched off by a null base URL (self-hosted,
 * air-gapped).
 *
 * Records are untrusted publisher data; only `name` and the remote host may reach a model, and only after the
 * caller's strict result schema (`ConnectorFindModelResult`). Titles, descriptions and links are kept, capped, for the
 * person's cards only. The registry has minimal moderation and lookalikes, so a record survives only when its
 * official status is `active`, its name matches the registry pattern, and it has an https `streamable-http` or `sse`
 * remote (http only for a test host) without a URL template, without credentials and allowed by the caller's URL
 * rule (`remoteAllowed`, plan 14 passes the mcp module's `isMemberProposableUrl`). Duplicates by normalised URL
 * collapse into the first.
 *
 * Nothing here logs the query, a description or a URL.
 */

export const MCP_REGISTRY_LIMITS = Object.freeze({
  timeoutMs: 5000,
  maxBytes: 1024 * 1024,
  /** Records asked for and kept. */
  limit: 20,
  /** A search with records is cached one hour … */
  ttlSeconds: 3600,
  /** … an empty or failed one ten minutes. */
  emptyTtlSeconds: 600,
  /** The registry refuses a search under 3 characters (422): it is not asked. */
  minChars: 3,
} as const);

/** Entries parsed from one answer (the rest are ignored). */
const MAX_ENTRIES = 100;
const TITLE_MAX = 100;
const DESCRIPTION_MAX = 300;
const LINK_MAX = 500;
const USER_AGENT = "ocw-connector-find";
const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const CACHE_PREFIX = "mcp-registry:v1:";

const RegistryVersion = z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/);

const McpRegistryRecordSchema = z.strictObject({
  name: ConnectorRegistryName,
  version: RegistryVersion,
  /** The remote URL, normalised (`normalizeConnectorUrl`). */
  url: z.string().max(2000),
  host: z.string().min(1).max(253),
  transport: z.enum(["streamable-http", "sse"]),
  title: z.string().max(TITLE_MAX).nullable(),
  description: z.string().max(DESCRIPTION_MAX).nullable(),
  repository: z.string().max(LINK_MAX).nullable(),
  websiteUrl: z.string().max(LINK_MAX).nullable(),
});
export type McpRegistryRecord = z.infer<typeof McpRegistryRecordSchema>;

export interface McpRegistrySearch {
  state: ConnectorRegistryState;
  records: McpRegistryRecord[];
}

const CachedSearch = z.strictObject({
  v: z.literal(1),
  state: z.enum(["ok", "failed"]),
  records: z.array(McpRegistryRecordSchema).max(MCP_REGISTRY_LIMITS.limit),
});

export interface McpRegistryCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

/** Shared Redis cache (registry data is public: one cache for every organization). Errors = cache miss. */
export function redisMcpRegistryCache(bus: RedisBus): McpRegistryCache {
  return {
    async get(key) {
      return bus.pub.get(key).catch(() => null);
    },
    async set(key, value, ttlSeconds) {
      await bus.pub.set(key, value, { expiration: { type: "EX", value: ttlSeconds } }).catch(() => {});
    },
  };
}

/** Trim, NFKC, lowercase and collapse spaces: the query sent and the cache key's input. */
function normalizeQuery(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** `mcp-registry:v1:<sha256 hex of the normalised query>`: the query itself never appears in Redis keys. */
export function mcpRegistryCacheKey(query: string): string {
  return CACHE_PREFIX + createHash("sha256").update(normalizeQuery(query)).digest("hex");
}

/** Lenient per entry: a wrong-typed optional field is dropped, a broken entry is skipped (never the whole answer). */
const optionalText = z.string().optional().catch(undefined);
const RegistryEntry = z.object({
  server: z.object({
    name: z.string(),
    version: z.string(),
    title: optionalText,
    description: optionalText,
    repository: z.object({ url: optionalText }).optional().catch(undefined),
    websiteUrl: optionalText,
    remotes: z
      .array(z.object({ type: z.string(), url: z.string() }).nullable().catch(null))
      .optional()
      .catch(undefined),
  }),
  _meta: z.object({ [OFFICIAL_META]: z.object({ status: z.string() }) }),
});
type RegistryEntry = z.infer<typeof RegistryEntry>;

const Envelope = z.object({ servers: z.array(z.unknown()) });

/** At most `max` UTF-16 units, never ending in half a surrogate pair; blank = null. */
function cut(text: string | undefined, max: number): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  let out = trimmed.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (out.length < trimmed.length && last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/** A link kept only when it is an https URL of at most 500 characters. */
function httpsLink(raw: string | undefined): string | null {
  if (!raw || raw.length > LINK_MAX) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

export interface CreateMcpRegistryClientOptions {
  egress: Egress;
  cache: McpRegistryCache;
  /** `OCW_MCP_REGISTRY_URL`; null = the registry step is off. */
  baseUrl: string | null;
  /** `OCW_EGRESS_TEST_HOSTS` (outside production only): the only hosts a remote may reach over http. */
  testHosts?: ReadonlyMap<string, string>;
  /** The caller's URL rule for a remote (default: every remote that passed the rules above). */
  remoteAllowed?: (url: string) => boolean;
}

export interface McpRegistryClient {
  search(query: string): Promise<McpRegistrySearch>;
}

export function createMcpRegistryClient(opts: CreateMcpRegistryClientOptions): McpRegistryClient {
  const { egress, cache, testHosts } = opts;
  const remoteAllowed = opts.remoteAllowed ?? (() => true);
  const base = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, "") : null;

  /** The remote's normalised URL and host when it passes every rule, else null. */
  function acceptRemote(raw: string): { url: string; host: string } | null {
    if (raw.includes("{")) return null;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const https = url.protocol === "https:";
    if (!https && !(url.protocol === "http:" && testHosts?.has(host))) return null;
    const normalized = normalizeConnectorUrl(raw);
    if (normalized === null || !remoteAllowed(normalized)) return null;
    return { url: normalized, host };
  }

  function toRecord(entry: RegistryEntry): McpRegistryRecord | null {
    if (entry._meta[OFFICIAL_META].status !== "active") return null;
    const { server } = entry;
    if (!ConnectorRegistryName.safeParse(server.name).success) return null;
    if (!RegistryVersion.safeParse(server.version).success) return null;
    const remotes = (server.remotes ?? []).filter((r) => r !== null);
    let chosen: { url: string; host: string; transport: "streamable-http" | "sse" } | null = null;
    for (const transport of ["streamable-http", "sse"] as const) {
      for (const remote of remotes) {
        if (remote.type !== transport) continue;
        const accepted = acceptRemote(remote.url);
        if (accepted) {
          chosen = { ...accepted, transport };
          break;
        }
      }
      if (chosen) break;
    }
    if (!chosen) return null;
    return {
      name: server.name,
      version: server.version,
      url: chosen.url,
      host: chosen.host,
      transport: chosen.transport,
      title: cut(server.title, TITLE_MAX),
      description: cut(server.description, DESCRIPTION_MAX),
      repository: httpsLink(server.repository?.url),
      websiteUrl: httpsLink(server.websiteUrl),
    };
  }

  /** The registry's answer, filtered; `null` = the request or its body failed. */
  async function fetchRecords(query: string): Promise<McpRegistryRecord[] | null> {
    const params = new URLSearchParams({
      search: query,
      version: "latest",
      limit: String(MCP_REGISTRY_LIMITS.limit),
    });
    let text: string;
    try {
      const res = await egress.fetch(
        `${base}/v0.1/servers?${params.toString()}`,
        { method: "GET", headers: { accept: "application/json", "user-agent": USER_AGENT } },
        { timeoutMs: MCP_REGISTRY_LIMITS.timeoutMs, maxBytes: MCP_REGISTRY_LIMITS.maxBytes },
      );
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const body = await readCapped(res, MCP_REGISTRY_LIMITS.maxBytes);
      if (body.truncated) return null;
      text = body.text;
    } catch {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return null;
    }
    const envelope = Envelope.safeParse(raw);
    if (!envelope.success) return null;
    const records: McpRegistryRecord[] = [];
    const seen = new Set<string>();
    for (const item of envelope.data.servers.slice(0, MAX_ENTRIES)) {
      const parsed = RegistryEntry.safeParse(item);
      if (!parsed.success) continue;
      const record = toRecord(parsed.data);
      if (!record || seen.has(record.url)) continue;
      seen.add(record.url);
      records.push(record);
      if (records.length === MCP_REGISTRY_LIMITS.limit) break;
    }
    return records;
  }

  async function readCache(key: string): Promise<McpRegistrySearch | null> {
    let raw: string | null;
    try {
      raw = await cache.get(key);
    } catch {
      return null;
    }
    if (raw === null) return null;
    try {
      const parsed = CachedSearch.safeParse(JSON.parse(raw));
      return parsed.success ? { state: parsed.data.state, records: parsed.data.records } : null;
    } catch {
      return null;
    }
  }

  return {
    async search(rawQuery) {
      if (base === null) return { state: "off", records: [] };
      const query = normalizeQuery(rawQuery);
      if (query.length < MCP_REGISTRY_LIMITS.minChars) return { state: "too_short", records: [] };
      const key = mcpRegistryCacheKey(query);
      const cached = await readCache(key);
      if (cached) return cached;
      const records = await fetchRecords(query);
      const result: McpRegistrySearch =
        records === null ? { state: "failed", records: [] } : { state: "ok", records };
      const ttl =
        result.records.length > 0 ? MCP_REGISTRY_LIMITS.ttlSeconds : MCP_REGISTRY_LIMITS.emptyTtlSeconds;
      try {
        await cache.set(key, JSON.stringify({ v: 1, state: result.state, records: result.records }), ttl);
      } catch {
        // A cache that cannot be written is a miss next time.
      }
      return result;
    },
  };
}
