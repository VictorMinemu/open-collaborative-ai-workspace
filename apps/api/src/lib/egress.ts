import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { connect as connectH2 } from "node:http2";
import { isIP, type LookupFunction } from "node:net";
import { connect as connectTls } from "node:tls";
import {
  classifyAddress,
  DEFAULT_PORTS,
  formatHostPort,
  isRefusedName,
  normalizeHost,
  PLATFORM_SERVICE_NAMES,
  parseHostPort,
  hostPortOf as sharedHostPortOf,
} from "@ocw/egress-policy";
import { Agent, type RequestInit as UndiciRequestInit, fetch as undiciFetch } from "undici";
import type { Env } from "../config/env";

/**
 * The egress guard (D-07, CONN-05, ADR-0025): the only way code in this phase calls a URL that an admin, an
 * authorization server or a model chose. The API shares the compose network with PostgreSQL, Redis, Garage, OpenBao
 * and the cell, so a URL is never trusted to point at the internet.
 *
 * - The host is resolved once, inside undici's connector (`connect.lookup`). Every resolved address is classified
 *   and the request is refused if ANY of them is refused; the socket then connects to the validated address only
 *   (pinning: no window for DNS rebinding between the check and the connect). Literal-IP URLs are classified before
 *   connecting.
 * - Always refused: loopback, unspecified, link-local, cloud metadata, multicast, reserved and documentation ranges,
 *   IPv4-mapped / IPv4-compatible / NAT64 / 6to4 IPv6 forms, `localhost` and metadata host names.
 * - Private (RFC 1918, CGNAT 100.64/10, ULA fc00::/7): refused unless the exact `host:port` is in the call's
 *   `privateAllow`, which also admits plain http to it.
 * - Platform hosts (compose service names, the hosts of the API's own URLs, `127.0.0.1:<PORT>`): refused by name, by
 *   `host:port` and by resolved address, even when a caller allows them. The platform's own site (`publicHosts`) may
 *   share a public address with other sites, as every site behind one CDN does: there another name is not the platform
 *   (ADR-0179). Its own names, the bare address and any private address stay refused.
 * - Redirects are never followed (`redirect: "manual"` is forced), credentials in URLs and non-http(s) schemes are
 *   refused, https is required unless the host is explicitly allowed, and the response is capped in bytes and time.
 * - Errors carry a code and the host only: never a path, a query or a header.
 *
 * `OCW_EGRESS_TEST_HOSTS` (test-only, refused in production) maps test host names to a loopback address. A test host
 * is exempt from the private and https checks for its mapped address only, never from the platform list.
 */

export type EgressRefusal =
  | "bad_url"
  | "scheme"
  | "userinfo"
  | "https_required"
  | "private_address"
  | "platform_host"
  | "dns_failed"
  | "timeout"
  | "too_large"
  | "network_error";

export class EgressRefusedError extends Error {
  readonly code: EgressRefusal;
  readonly host: string | null;

  constructor(code: EgressRefusal, host: string | null) {
    super(`Egress refused: ${code}${host ? ` (${host})` : ""}`);
    this.name = "EgressRefusedError";
    this.code = code;
    this.host = host;
  }
}

export interface EgressPolicy {
  /**
   * Exact `host:port` entries admitted to RFC 1918 / CGNAT / ULA addresses (never loopback, link-local, metadata or
   * unspecified) and to plain http.
   */
  privateAllow?: readonly string[];
  /** Default true: http only for `privateAllow` hosts and test hosts. */
  requireHttps?: boolean;
  /** Default 1 MiB: reading more of the body fails with `too_large` (readCapped truncates instead). */
  maxBytes?: number;
  /** Default 15000: connect + headers + body. Ignored under `stream`. */
  timeoutMs?: number;
  /**
   * For long provider streams (07.18.1 model proxy, Pitfall 1): no total deadline and no body cap. The connect and
   * headers phases are bounded by `headersTimeoutMs`, every gap between body chunks by `idleTimeoutMs`; the caller's
   * `signal` aborts at any time. Every address rule (pinning, platform hosts, https, no redirects) is unchanged.
   * Both values are positive integers of at most one hour (`EGRESS_STREAM_MAX_TIMEOUT_MS`).
   */
  stream?: { headersTimeoutMs: number; idleTimeoutMs: number };
}

export interface Egress {
  /** undici fetch through the guard; `redirect` is always "manual". */
  fetch(input: string | URL | Request, init?: RequestInit, policy?: EgressPolicy): Promise<Response>;
  /** A fetch-compatible function with the policy bound, for the MCP SDK `fetchFn` / transport `fetch`. */
  bound(policy: EgressPolicy): typeof fetch;
}

export type EgressLookup = (host: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;

/** The policy of a non-HTTP connection (07.6-11, IMAP): the port it will connect to and the admin's private hosts. */
export interface EgressAddressPolicy {
  port: number;
  /** Exact `host:port` entries admitted to RFC 1918 / CGNAT / ULA addresses (never loopback or link-local). */
  privateAllow?: readonly string[];
  /** Default 15000: bounds the lookup. */
  timeoutMs?: number;
}

/** The single address a non-HTTP client must connect to (pinned), after the same checks as `fetch`. */
export interface ResolvedEgressAddress {
  address: string;
  family: 4 | 6;
  /** True only for an `OCW_EGRESS_TEST_HOSTS` name answered with its mapped loopback address. */
  testHost: boolean;
}

/** The resolver half of the guard, for clients that open their own sockets (IMAP). */
export interface EgressResolver {
  resolve(host: string, policy: EgressAddressPolicy): Promise<ResolvedEgressAddress>;
}

export interface CreateEgressOptions {
  platformHosts: readonly string[];
  /** The entries of `platformHosts` that are public web sites: they do not own the public address they answer at. */
  publicHosts?: readonly string[];
  testHosts?: ReadonlyMap<string, string>;
  /** A test can trust its own loopback provider fixture, never another origin. */
  nativeFixtureCa?: Buffer;
  /** Resolver for every host name (default: test hosts from the map, the rest from `dns.lookup`). */
  lookup?: EgressLookup;
}

export const EGRESS_DEFAULT_MAX_BYTES = 1024 * 1024;
export const EGRESS_DEFAULT_TIMEOUT_MS = 15_000;
/** Upper bound of the stream policy's headers and idle timeouts. */
export const EGRESS_STREAM_MAX_TIMEOUT_MS = 3_600_000;
/** How long resolved platform addresses are reused. */
const PLATFORM_TTL_MS = 30_000;
/** Bound on resolving one platform name (compose names may be unknown outside compose). */
const PLATFORM_LOOKUP_MS = 2_000;

// --- address classification and host:port ----------------------------------------------------------------------
// The pure rules live in @ocw/egress-policy, shared with the sandbox egress proxy (07.8 D-11) so the two never drift.

export { type AddressClass, classifyAddress, PLATFORM_SERVICE_NAMES } from "@ocw/egress-policy";

/** "host:port" with the scheme's default port; IPv6 hosts in brackets. */
export function hostPortOf(url: string | URL): string {
  const hostPort = sharedHostPortOf(url);
  if (hostPort === null) throw new EgressRefusedError("bad_url", null);
  return hostPort;
}

// --- platform hosts -------------------------------------------------------------------------------------------

/**
 * The platform's own hosts: the compose service names plus `host:port` of every URL the API itself uses and its own
 * listener. Refused even when a call's `privateAllow` or the test hosts list them.
 */
export function platformHostsFromEnv(env: Env): string[] {
  const hosts = ownPlatformHosts(env);
  if (env.mcpOAuth?.enabled) hosts.push(new URL(env.mcpOAuth.issuer).hostname);
  return hosts;
}

/**
 * ADR-0179: the platform hosts anyone on the internet already reaches by name over https, the API's public URL and the
 * MCP issuer. Never a database, a store or an engine: those own their address, public or not.
 */
export function publicHostsFromEnv(env: Env): string[] {
  const hosts = env.OCW_PUBLIC_API_URL ? [hostPortOf(env.OCW_PUBLIC_API_URL)] : [];
  if (env.mcpOAuth?.enabled) hosts.push(new URL(env.mcpOAuth.issuer).hostname);
  return hosts;
}

function ownPlatformHosts(env: Env): string[] {
  const hosts = new Set<string>([...PLATFORM_SERVICE_NAMES, "embeddings", "reranker"]);
  for (const url of [
    env.DATABASE_URL,
    env.AUTH_DATABASE_URL,
    env.REDIS_URL,
    env.OCW_S3_ENDPOINT,
    env.OCW_OPENBAO_ADDR,
    env.OCW_PUBLIC_API_URL,
    // 07.13.1.1.5: the self-hosted dictation engine is the API's own; no admin- or model-chosen URL may reach it.
    env.OCW_WHISPER_URL,
    // ADR-0164: likewise the recording transcriber.
    env.OCW_TRANSCRIBE_URL,
    // 07.28. Only the fixed internal inference clients can send data to the operator's TEI endpoints.
    env.OCW_EMBEDDINGS_URL,
    env.OCW_RERANKER_URL,
  ]) {
    if (!url) continue;
    try {
      hosts.add(hostPortOf(url));
    } catch {
      // Env validated these as URLs; nothing to add otherwise.
    }
  }
  hosts.add(`127.0.0.1:${env.PORT}`);
  hosts.add(`[::1]:${env.PORT}`);
  hosts.add(`localhost:${env.PORT}`);
  return [...hosts];
}

interface Platform {
  names: Set<string>;
  hostPorts: Set<string>;
  /** Platform names and the hosts of platform host:port entries that need resolving. */
  toResolve: Array<{ host: string; port: string | null; site: boolean }>;
}

/** The addresses the platform answers at: its own, and the public ones its sites may share with other names. */
interface PlatformAddresses {
  own: Set<string>;
  shared: Set<string>;
}

/**
 * The operator-pinned issuer is itself protected from ordinary tools. This
 * narrow path can reach only four pinned endpoints with fixed HTTP methods.
 * No caller URL, provider-supplied redirect or arbitrary header is accepted.
 */
export async function fetchMcpIssuer(
  env: Env,
  request:
    | { purpose: "discovery" | "keys" }
    | { purpose: "token"; authorization: string; body: URLSearchParams }
    | { purpose: "introspection"; authorization: string; body: URLSearchParams },
  signal?: AbortSignal,
) {
  const policy = env.mcpOAuth;
  if (!policy.enabled || !["discovery", "keys", "token", "introspection"].includes(request.purpose))
    throw new EgressRefusedError("bad_url", null);
  const endpoint = policy.profile[request.purpose];
  const client = createEgress({
    platformHosts: ownPlatformHosts(env),
    publicHosts: publicHostsFromEnv(env),
    testHosts: env.OCW_EGRESS_TEST_HOSTS,
  });
  const headers = new Headers({ accept: "application/json" });
  const init: RequestInit = { method: "GET", headers, ...(signal ? { signal } : {}) };
  if (request.purpose === "token" || request.purpose === "introspection") {
    init.method = "POST";
    headers.set("authorization", request.authorization);
    headers.set("content-type", "application/x-www-form-urlencoded");
    init.body = request.body.toString();
  }
  return client.fetch(endpoint, init, {
    timeoutMs: 4000,
    maxBytes: request.purpose === "keys" ? 65536 : 32768,
  });
}

function compilePlatform(entries: readonly string[], publicHosts: readonly string[] = []): Platform {
  const sites = new Set(publicHosts);
  const platform: Platform = { names: new Set(), hostPorts: new Set(), toResolve: [] };
  for (const entry of entries) {
    const hp = parseHostPort(entry);
    if (hp) {
      platform.hostPorts.add(formatHostPort(hp.host, hp.port));
      if (!isIP(hp.host)) platform.toResolve.push({ ...hp, site: sites.has(entry) });
      continue;
    }
    const name = normalizeHost(entry);
    if (!name) continue;
    if (isIP(name)) platform.hostPorts.add(name);
    else {
      platform.names.add(name);
      platform.toResolve.push({ host: name, port: null, site: sites.has(entry) });
    }
  }
  return platform;
}

// --- the guard --------------------------------------------------------------------------------------------------

interface Target {
  host: string;
  port: string;
  hostPort: string;
}

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });

function findRefusal(err: unknown): EgressRefusedError | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur; depth++) {
    if (cur instanceof EgressRefusedError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

/** undici's own phase timeouts (connect, headers, body idle), which the stream policy relies on. */
const UNDICI_TIMEOUT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** A timeout anywhere in the cause chain: the AbortSignal deadline or one of undici's phase timeouts. */
function isTimeout(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur; depth++) {
    const e = cur as { name?: string; code?: string; cause?: unknown };
    if (e.name === "TimeoutError" || (e.code !== undefined && UNDICI_TIMEOUT_CODES.has(e.code))) return true;
    cur = e.cause;
  }
  return false;
}

function validStreamTimeout(ms: number): boolean {
  return Number.isInteger(ms) && ms > 0 && ms <= EGRESS_STREAM_MAX_TIMEOUT_MS;
}

export function createEgress(opts: CreateEgressOptions): Egress & EgressResolver {
  const testHosts = new Map<string, string>();
  for (const [name, address] of opts.testHosts ?? [])
    testHosts.set(normalizeHost(name), normalizeHost(address));
  const platform = compilePlatform(opts.platformHosts, opts.publicHosts);
  const lookup: EgressLookup =
    opts.lookup ??
    (async (host) => {
      const mapped = testHosts.get(host);
      if (mapped) return [{ address: mapped, family: isIP(mapped) === 6 ? 6 : 4 }];
      const all = await dnsLookup(host, { all: true, verbatim: true });
      return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
    });

  // Platform addresses: "address" (a compose service, any port) and "address:port" (a URL the API uses).
  let platformCache: { at: number; addresses: Promise<PlatformAddresses> } | null = null;
  const platformAddresses = (): Promise<PlatformAddresses> => {
    if (platformCache && Date.now() - platformCache.at < PLATFORM_TTL_MS) return platformCache.addresses;
    const addresses = Promise.all(
      platform.toResolve.map(async ({ host, port, site }) => {
        const answer = await withTimeout(lookup(host), PLATFORM_LOOKUP_MS, []);
        return answer.map((a) => {
          const address = normalizeHost(a.address);
          return {
            entry: port === null ? address : formatHostPort(address, port),
            shared: site && classifyAddress(address) === "public",
          };
        });
      }),
    ).then((lists) => {
      const all = lists.flat();
      return {
        own: new Set(all.filter((a) => !a.shared).map((a) => a.entry)),
        shared: new Set(all.filter((a) => a.shared).map((a) => a.entry)),
      };
    });
    platformCache = { at: Date.now(), addresses };
    return addresses;
  };

  /** Checks one resolved (or literal) address for a target; throws the refusal. */
  async function checkAddress(target: Target, rawAddress: string, allowed: ReadonlySet<string>) {
    const address = normalizeHost(rawAddress);
    const addressPort = formatHostPort(address, target.port);
    if (platform.hostPorts.has(address) || platform.hostPorts.has(addressPort)) {
      throw new EgressRefusedError("platform_host", target.host);
    }
    const { own, shared } = await platformAddresses();
    const holds = (set: ReadonlySet<string>) => set.has(address) || set.has(addressPort);
    // A shared address says nothing about the site: the name does, and `targetOf` already refused the platform's own.
    if (holds(own) || (isIP(target.host) && holds(shared))) {
      throw new EgressRefusedError("platform_host", target.host);
    }
    if (testHosts.get(target.host) === address) return;
    const cls = classifyAddress(address);
    if (cls === "refused") throw new EgressRefusedError("private_address", target.host);
    if (cls === "private" && !allowed.has(target.hostPort)) {
      throw new EgressRefusedError("private_address", target.host);
    }
  }

  /** Host-level checks shared by `fetch` and `resolve`: platform names, refused names, the private allowance. */
  function targetOf(
    host: string,
    port: string,
    privateAllow: readonly string[] | undefined,
  ): { target: Target; allowed: Set<string>; isTest: boolean } {
    const target: Target = { host, port, hostPort: formatHostPort(host, port) };
    if (platform.names.has(host) || platform.hostPorts.has(target.hostPort)) {
      throw new EgressRefusedError("platform_host", host);
    }
    const isTest = testHosts.has(host);
    if (!isTest && isRefusedName(host)) throw new EgressRefusedError("private_address", host);
    const allowed = new Set<string>();
    for (const entry of privateAllow ?? []) {
      const hp = parseHostPort(entry);
      if (hp) allowed.add(formatHostPort(hp.host, hp.port));
    }
    return { target, allowed, isTest };
  }

  /** URL-level checks, before any resolution or connection. */
  function precheck(raw: string, policy: EgressPolicy): { url: URL; target: Target; allowed: Set<string> } {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new EgressRefusedError("bad_url", null);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new EgressRefusedError("scheme", normalizeHost(url.hostname) || null);
    }
    const host = normalizeHost(url.hostname);
    if (!host) throw new EgressRefusedError("bad_url", null);
    if (url.username || url.password) throw new EgressRefusedError("userinfo", host);
    const port = url.port || (DEFAULT_PORTS[url.protocol] as string);
    const { target, allowed, isTest } = targetOf(host, port, policy.privateAllow);
    if (
      url.protocol === "http:" &&
      policy.requireHttps !== false &&
      !isTest &&
      !allowed.has(target.hostPort)
    ) {
      throw new EgressRefusedError("https_required", host);
    }
    return { url, target, allowed };
  }

  /** Resolves the target once and checks EVERY answer; the first one is the only address used (pinning). */
  async function resolveChecked(
    target: Target,
    allowed: ReadonlySet<string>,
  ): Promise<{ address: string; family: 4 | 6 }> {
    let answer: Array<{ address: string; family: 4 | 6 }>;
    try {
      answer = await lookup(target.host);
    } catch {
      throw new EgressRefusedError("dns_failed", target.host);
    }
    if (answer.length === 0) throw new EgressRefusedError("dns_failed", target.host);
    for (const a of answer) await checkAddress(target, a.address, allowed);
    const first = answer[0] as { address: string; family: 4 | 6 };
    return {
      address: normalizeHost(first.address),
      family: isIP(normalizeHost(first.address)) === 6 ? 6 : 4,
    };
  }

  /** The connector's lookup: resolve once, check every address, hand back the first one only (pinning). */
  function pinnedLookup(target: Target, allowed: ReadonlySet<string>, timeoutMs: number): LookupFunction {
    return (hostname, options, callback) => {
      const resolveTarget = async (): Promise<{ address: string; family: 4 | 6 }> => {
        if (normalizeHost(hostname) !== target.host) throw new EgressRefusedError("bad_url", target.host);
        return resolveChecked(target, allowed);
      };
      const timer = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new EgressRefusedError("timeout", target.host)), timeoutMs).unref(),
      );
      Promise.race([resolveTarget(), timer]).then(
        (pinned) => {
          if ((options as { all?: boolean }).all) {
            const list: LookupAddress[] = [{ address: pinned.address, family: pinned.family }];
            callback(null, list);
          } else callback(null, pinned.address, pinned.family);
        },
        (err: unknown) => {
          const refusal = findRefusal(err) ?? new EgressRefusedError("dns_failed", target.host);
          callback(refusal as NodeJS.ErrnoException, "", 0);
        },
      );
    };
  }

  /**
   * Wraps the body: caps it at maxBytes (`Infinity` under the stream policy) and turns timeouts into `timeout`
   * refusals carrying the host only.
   */
  function guardBody(res: Response, host: string, maxBytes: number): Response {
    const source = res.body;
    if (!source) return res;
    const reader = source.getReader();
    let seen = 0;
    let overflowed = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // Erroring resets the queue, so the cap fails on the pull after the last allowed bytes were handed over.
        if (overflowed) return controller.error(new EgressRefusedError("too_large", host));
        try {
          const { done, value } = await reader.read();
          if (done) return controller.close();
          const room = maxBytes - seen;
          seen += value.byteLength;
          if (value.byteLength > room) {
            overflowed = true;
            void reader.cancel().catch(() => {});
            if (room > 0) return controller.enqueue(value.subarray(0, room));
            return controller.error(new EgressRefusedError("too_large", host));
          }
          controller.enqueue(value);
        } catch (err) {
          controller.error(
            findRefusal(err) ?? new EgressRefusedError(isTimeout(err) ? "timeout" : "network_error", host),
          );
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => {});
      },
    });
    const wrapped = new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    Object.defineProperty(wrapped, "url", { value: res.url });
    return wrapped;
  }

  async function guardedFetch(
    input: string | URL | Request,
    init: RequestInit = {},
    policy: EgressPolicy = {},
  ): Promise<Response> {
    let raw: string;
    let merged: RequestInit = init;
    if (typeof input === "string") raw = input;
    else if (input instanceof URL) raw = input.href;
    else {
      raw = input.url;
      merged = {
        method: input.method,
        headers: input.headers,
        body: input.body,
        signal: input.signal,
        ...init,
        ...(input.body ? { duplex: "half" } : {}),
      } as RequestInit;
    }
    const stream = policy.stream;
    if (
      stream &&
      !(validStreamTimeout(stream.headersTimeoutMs) && validStreamTimeout(stream.idleTimeoutMs))
    ) {
      throw new RangeError(
        `egress stream policy: headersTimeoutMs and idleTimeoutMs must be integers in 1..${EGRESS_STREAM_MAX_TIMEOUT_MS}`,
      );
    }
    const { url, target, allowed } = precheck(raw, policy);
    // Under the stream policy: no total deadline, no body cap; the phases are bounded by undici's own timeouts.
    const timeoutMs = stream ? stream.headersTimeoutMs : (policy.timeoutMs ?? EGRESS_DEFAULT_TIMEOUT_MS);
    const bodyTimeoutMs = stream ? stream.idleTimeoutMs : timeoutMs;
    const maxBytes = stream ? Number.POSITIVE_INFINITY : (policy.maxBytes ?? EGRESS_DEFAULT_MAX_BYTES);

    // A literal IP is never looked up by the connector: classify it here.
    if (isIP(target.host)) await checkAddress(target, target.host, allowed);

    const timeout = stream ? null : AbortSignal.timeout(timeoutMs);
    const signal =
      timeout && merged.signal
        ? AbortSignal.any([merged.signal, timeout])
        : (timeout ?? merged.signal ?? null);
    const agent = new Agent({
      connect: {
        lookup: pinnedLookup(target, allowed, timeoutMs),
        timeout: timeoutMs,
        ...(opts.nativeFixtureCa &&
        (target.host === "oauth.fixture.test" || target.host === "fcm.fixture.test") &&
        testHosts.get(target.host) === "127.0.0.1" &&
        target.port === "6974"
          ? { ca: opts.nativeFixtureCa }
          : {}),
      },
      headersTimeout: timeoutMs,
      bodyTimeout: bodyTimeoutMs,
    });
    let res: Response;
    try {
      res = (await undiciFetch(url, {
        ...(merged as UndiciRequestInit),
        redirect: "manual",
        signal,
        dispatcher: agent,
      })) as unknown as Response;
    } catch (err) {
      void agent.destroy().catch(() => {});
      const refusal = findRefusal(err);
      if (refusal) throw refusal;
      if (timeout?.aborted) throw new EgressRefusedError("timeout", target.host);
      if (merged.signal?.aborted) throw err; // the caller's own abort
      if (isTimeout(err)) throw new EgressRefusedError("timeout", target.host);
      throw new EgressRefusedError("network_error", target.host);
    }
    // Graceful: the agent closes once the body has been consumed, cancelled or timed out.
    void agent.close().catch(() => {});
    return guardBody(res, target.host, maxBytes);
  }

  /** `resolve`: the address a non-HTTP client connects to, after exactly the checks `fetch` applies. */
  async function resolveAddress(
    rawHost: string,
    policy: EgressAddressPolicy,
  ): Promise<ResolvedEgressAddress> {
    const host = normalizeHost(rawHost);
    if (!host || !Number.isInteger(policy.port) || policy.port < 1 || policy.port > 65_535) {
      throw new EgressRefusedError("bad_url", host || null);
    }
    const { target, allowed } = targetOf(host, String(policy.port), policy.privateAllow);
    const timeoutMs = policy.timeoutMs ?? EGRESS_DEFAULT_TIMEOUT_MS;
    let pinned: { address: string; family: 4 | 6 };
    if (isIP(host)) {
      await checkAddress(target, host, allowed);
      pinned = { address: host, family: isIP(host) === 6 ? 6 : 4 };
    } else {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new EgressRefusedError("timeout", host)), timeoutMs);
        timer.unref();
      });
      try {
        pinned = await Promise.race([resolveChecked(target, allowed), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    return { ...pinned, testHost: testHosts.get(host) === pinned.address };
  }

  return {
    fetch: guardedFetch,
    resolve: resolveAddress,
    bound(policy) {
      return ((input: string | URL | Request, init?: RequestInit) =>
        guardedFetch(input, init, policy)) as typeof fetch;
    },
  };
}

const memo = new WeakMap<Env, Egress & EgressResolver>();

/** The egress guard for this API process: platform hosts and test hosts from env; one instance per env object. */
export function egressFor(env: Env): Egress & EgressResolver {
  let egress = memo.get(env);
  if (!egress) {
    egress = createEgress({
      platformHosts: platformHostsFromEnv(env),
      publicHosts: publicHostsFromEnv(env),
      testHosts: env.OCW_EGRESS_TEST_HOSTS,
    });
    memo.set(env, egress);
  }
  return egress;
}

/**
 * The pinned address for a non-HTTP connection to `host:port` (07.6-11: IMAP), with the same refusals as `fetch`:
 * platform hosts, refused names and addresses, private addresses unless the exact `host:port` is in `privateAllow`,
 * test hosts only for their mapped loopback address. The caller connects to `address` (never re-resolving `host`) and
 * verifies TLS against `host`. Throws `EgressRefusedError`.
 */
export async function resolveEgressAddress(
  egress: EgressResolver,
  host: string,
  policy: EgressAddressPolicy,
): Promise<ResolvedEgressAddress> {
  return egress.resolve(host, policy);
}

/**
 * Reads at most `maxBytes` of the body as text; past that it stops reading and reports `truncated` (also when the
 * guard's own cap ends the stream first). Timeouts surface as `EgressRefusedError("timeout")`.
 */
export async function readCapped(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readCappedBytes(res, maxBytes);
  return { text: new TextDecoder().decode(bytes), truncated };
}

/** The same cap on the decoded response stream, before optional text decoding. */
export async function readCappedBytes(
  res: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = maxBytes - size;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        size += room;
        truncated = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (err) {
    const refusal = findRefusal(err);
    if (refusal?.code === "too_large") truncated = true;
    else if (refusal) throw refusal;
    else if (isTimeout(err)) throw new EgressRefusedError("timeout", hostOf(res.url));
    else throw new EgressRefusedError("network_error", hostOf(res.url));
  }
  if (truncated) await reader.cancel().catch(() => {});
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes, truncated };
}

function hostOf(url: string): string | null {
  try {
    return normalizeHost(new URL(url).hostname) || null;
  } catch {
    return null;
  }
}

export type NativeProviderFixture = { certificate: Buffer; port: 6974; timeoutMs: number };
/**
 * APNs requires HTTP/2. Resolve through the same egress resolver, connect
 * to the pinned IP and keep full TLS verification against the provider name.
 * There is no URL parameter, redirect handling or provider diagnostic logging.
 */
export async function postApns(
  resolver: EgressResolver,
  input: { token: string; topic: string; authorization: string; body: string },
  fixture?: NativeProviderFixture,
): Promise<{ status: number; text: string }> {
  const host = fixture ? "apns.fixture.test" : "api.push.apple.com";
  const port = fixture ? 6974 : 443;
  if (
    !/^[0-9a-f]{64}$/u.test(input.token) ||
    input.topic !== (fixture ? "dev.ocw.mobile.synthetic" : "dev.ocw.mobile") ||
    Buffer.byteLength(input.body) > 4096 ||
    !/^[-A-Za-z0-9_.]+$/u.test(input.authorization)
  )
    throw new Error("Invalid notification");
  const timeoutMs = fixture ? Math.max(100, Math.min(3000, fixture.timeoutMs)) : 5000;
  const pin = await resolveEgressAddress(resolver, host, { port, timeoutMs });
  if (fixture ? !pin.testHost || pin.address !== "127.0.0.1" : pin.testHost)
    throw new Error("Unconfigured notification origin");
  return new Promise((resolve, reject) => {
    const session = connectH2("https://" + host + ":" + port, {
      createConnection: () =>
        connectTls({
          host: pin.address,
          port,
          servername: host,
          rejectUnauthorized: true,
          ALPNProtocols: ["h2"],
          ...(fixture ? { ca: fixture.certificate } : {}),
        }),
    });
    let done = false;
    const fail = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session.destroy();
      reject(new Error("Notification transport unavailable"));
    };
    const timer = setTimeout(fail, timeoutMs);
    session.once("error", fail);
    session.once("close", fail);
    session.once("connect", () => {
      if (done) return;
      if (session.alpnProtocol !== "h2") {
        fail();
        return;
      }
      try {
        const request = session.request({
          ":method": "POST",
          ":path": "/3/device/" + input.token,
          authorization: "bearer " + input.authorization,
          "apns-topic": input.topic,
          "apns-push-type": "alert",
          "apns-expiration": "0",
          "apns-priority": "10",
          "content-type": "application/json",
        });
        let status = 0,
          size = 0;
        const chunks: Buffer[] = [];
        request.once("response", (headers) => {
          status = Number(headers[":status"]);
        });
        request.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8192) fail();
          else chunks.push(chunk);
        });
        request.once("error", fail);
        request.once("aborted", fail);
        request.once("end", () => {
          if (done) return;
          if (!status) {
            fail();
            return;
          }
          done = true;
          clearTimeout(timer);
          session.destroy();
          resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
        });
        request.end(input.body);
      } catch {
        fail();
      }
    });
  });
}
