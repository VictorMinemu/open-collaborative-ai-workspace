import { isIP } from "node:net";
import {
  ATTACHMENT_DEFAULT_MAX_BYTES,
  DEFAULT_SELF_HOSTED_WHISPER_MODEL,
  isMultilingualWhisperModel,
  isolatedAppOrigin,
  miniAppLoopback,
  OptionalAppOrigin,
  TITLE_TIMEOUT_MS,
} from "@ocw/contracts";
import { readEnvOrFile } from "@ocw/db";
import { z } from "zod";
import { createOpenBaoSecretStore, type OpenBaoConfig } from "../lib/openbao";
import { validPublicSite } from "../lib/public-file-host";
import {
  formatSecretUri,
  OPENBAO_SCHEME,
  type OpenBaoReference,
  parseSecretUri,
  type SecretStore,
} from "../lib/secret-store";
import { readMcpOAuthPolicy } from "./mcp-oauth";
import { MessagingTariffs } from "./messaging-tariffs";
import { nativeReference } from "./native-push";
import { privateReviews } from "./private-reviews";

/**
 * API configuration. Every secret accepts `NAME` or `NAME_FILE` (Docker secrets). Boot fails fast with a
 * message naming the missing/invalid variable. Nothing is generated at boot.
 */
const Url = z.url();
/** Sign-in attempts per IP per minute; production default 30 (credential-stuffing brake). */
export const SignInRatePerMinute = z.coerce.number().int().min(1).max(10_000).default(30);
/** Empty and unset are the same (compose passes `${VAR:-}`). */
const optionalUrl = z
  .union([z.literal(""), Url])
  .optional()
  .transform((v) => v || null);
const withDefault = (fallback: string) =>
  z
    .string()
    .default("")
    .transform((v) => v.trim() || fallback);
/** Per-file attachment limit in bytes: default 25 MiB, at most 1 GiB. */
export const AttachmentMaxBytes = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z.coerce
    .number()
    .int()
    .positive()
    .max(1024 ** 3, "must be at most 1 GiB (1073741824)")
    .default(ATTACHMENT_DEFAULT_MAX_BYTES),
);
/** Phase 07.26-08 (D-25): the official MCP registry the connector search reads when nothing else is configured. */
export const MCP_REGISTRY_DEFAULT_URL = "https://registry.modelcontextprotocol.io";
/**
 * Phase 07.26-08 (D-25, D-51): the MCP registry base URL (`{base}/v0.1/servers`). Unset = `MCP_REGISTRY_DEFAULT_URL`;
 * empty (after trim) or `off` (any case) = null, the registry step is off (self-hosted, air-gapped). Otherwise an
 * http(s) URL with no credentials, query or fragment, normalised to origin plus path without a trailing slash.
 * EnvSchema's superRefine accepts `http:` only for an `OCW_EGRESS_TEST_HOSTS` host outside production.
 */
const optionalServiceUrl = (defaultUrl: string) =>
  z
    .string()
    .optional()
    .transform((raw, ctx): string | null => {
      if (raw === undefined) return defaultUrl;
      const v = raw.trim();
      if (v === "" || v.toLowerCase() === "off") return null;
      let url: URL | null = null;
      try {
        url = new URL(v);
      } catch {
        url = null;
      }
      if (
        !url ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.username !== "" ||
        url.password !== "" ||
        // `?` and `#` with nothing after them parse as empty search/hash; the raw text decides.
        /[?#@]/.test(v)
      ) {
        ctx.addIssue({
          code: "custom",
          message: `must be an https URL with no credentials, query or fragment (e.g. ${defaultUrl}), or off`,
        });
        return z.NEVER;
      }
      return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    });

export const McpRegistryUrl = optionalServiceUrl(MCP_REGISTRY_DEFAULT_URL);
/** ADR-0187: a public list that declares what each model reads, its limits and its price. */
export const MODEL_CATALOG_DEFAULT_URL = "https://openrouter.ai/api/v1/models";
export const COMPOSIO_DEFAULT_URL = "https://backend.composio.dev";
export const ComposioBaseUrl = optionalServiceUrl(COMPOSIO_DEFAULT_URL);
/** Phase 07.26-08 (D-15, D-50): the assistant import's upload limit when none is configured (64 MiB). */
export const IMPORT_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Phase 07.26-08 (D-15, D-50): no import may ever be larger than this (256 MiB), whatever is configured. */
export const IMPORT_HARD_MAX_BYTES = 256 * 1024 * 1024;
/**
 * Phase 07.26-08 (D-15, D-50): an explicit import upload limit in bytes. Empty and unset are the same and give null
 * (the derived `importMaxBytes` then clamps the default silently). EnvSchema's superRefine refuses an explicit value
 * above min(`OCW_ATTACHMENT_MAX_BYTES` × 4, 256 MiB).
 */
export const ImportMaxBytes = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER, "must be a safe integer")
    .optional()
    .transform((v) => v ?? null),
);
/** The import ceiling D-50 sets for an attachment limit: min(attachment × 4, 256 MiB). */
const importCeilingFor = (attachmentMaxBytes: number) =>
  Math.min(attachmentMaxBytes * 4, IMPORT_HARD_MAX_BYTES);
/** Phase 07.27 (D-29): the skills import's upload and Git download limit, by default and at most (20 MiB). */
export const SKILL_IMPORT_MAX_BYTES = 20 * 1024 * 1024;
/**
 * Phase 07.27 (D-29): an explicit skills import limit in bytes (a ZIP upload and a forge archive download). Empty and
 * unset are the same and give null (the derived `skillImportMaxBytes` is then 20 MiB); never above 20 MiB.
 */
export const SkillImportMaxBytes = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce
    .number()
    .int()
    .positive()
    .max(SKILL_IMPORT_MAX_BYTES, `must be at most ${SKILL_IMPORT_MAX_BYTES} bytes`)
    .optional()
    .transform((v) => v ?? null),
);
/**
 * Phase 07.25-06 (D-15, D-34): the optional separate origin of the HTML preview route. Empty and unset are the same
 * (null = the default single-domain install). Otherwise an http(s) origin only: no path, query, fragment or
 * credentials (a trailing slash is accepted and dropped), normalised to `scheme://host[:port]` (lower-cased host,
 * default port dropped). EnvSchema's superRefine refuses it when it equals the web, API or a trusted origin.
 */
export const FilePreviewOrigin = z
  .string()
  .optional()
  .transform((raw, ctx): string | null => {
    const v = raw?.trim() ?? "";
    if (v === "") return null;
    let url: URL | null = null;
    try {
      url = new URL(v);
    } catch {
      url = null;
    }
    if (
      !url ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      // `?` and `#` with nothing after them parse as empty search/hash; the raw text decides.
      /[?#@]/.test(v)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "must be an http(s) origin with no path, query or credentials, e.g. https://preview.example.com",
      });
      return z.NEVER;
    }
    return url.origin;
  });
/** The origin of a URL, or null when it does not parse (a trusted origin entry is free text). */
const originOf = (v: string): string | null => {
  try {
    return new URL(v).origin;
  } catch {
    return null;
  }
};
/**
 * Phase 07.25-06 (D-07): the per-person Saved files quota in bytes. Empty and unset are the same and give null: the
 * Saved files module (plan 14) then applies the contracts' `SAVED_FILES_MAX_BYTES` (1 GiB), so the default lives in
 * one place. Otherwise a positive safe integer.
 */
export const SavedFilesMaxBytes = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER, "must be a safe integer")
    .optional()
    .transform((v) => v ?? null),
);
/** One proxy address: an IPv4/IPv6 address, optionally with a CIDR prefix. */
const isProxyAddress = (v: string) => {
  const [addr = "", prefix, extra] = v.split("/");
  const family = isIP(addr);
  if (!family || extra !== undefined) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
};
/**
 * Which hops may set X-Forwarded-For (SELF-05, D-18): `false` (default) ignores the header, `true` trusts every
 * hop, a number trusts that many hops (`1` behind the bundled Caddy), a comma list trusts those addresses/CIDRs.
 * It feeds `req.ip`, so the sign-in audit and rate limit. Never `true` while the API port is reachable directly.
 */
export const TrustProxy = z
  .string()
  .default("false")
  .transform((raw, ctx): boolean | number | string[] => {
    const v = raw.trim();
    if (v === "" || v === "false") return false;
    if (v === "true") return true;
    if (/^\d+$/.test(v)) return Number(v) === 0 ? false : Number(v);
    const list = v
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    if (list.length && list.every(isProxyAddress)) return list;
    ctx.addIssue({
      code: "custom",
      message: "must be false, true, a hop count or a comma list of proxy IPs/CIDRs",
    });
    return z.NEVER;
  });
/**
 * OCW_TRUST_PROXY in the form Fastify applies. Fastify 5.12 fails closed on a bare hop count (it trusts nothing,
 * because a hop count cannot tell the proxy from a direct client), so a count becomes the equivalent proxy-addr
 * function: trust the first `n` hops from the socket. That is only safe when the proxy is the API's only reachable
 * peer (07-08 publishes the API on 127.0.0.1 in proxy mode); otherwise configure the proxy's address or CIDR.
 */
export function fastifyTrustProxy(
  value: boolean | number | string[],
): boolean | string[] | ((address: string, hop: number) => boolean) {
  if (typeof value !== "number") return value;
  return (_address, hop) => hop < value;
}
const DEFAULT_MAIL_FROM = "Tandem <no-reply@localhost>";

/** Loopback only: a test host must never stand in for a real private or public address. */
const isLoopback = (v: string) => {
  const family = isIP(v);
  return (family === 4 && v.startsWith("127.")) || (family === 6 && v === "::1");
};
/**
 * TEST-ONLY (D-07): `name=address,…` mapping egress test host names to a loopback address, so int and e2e tests reach
 * local fakes through the egress guard (lib/egress.ts). Refused when NODE_ENV is production.
 */
export const EgressTestHosts = z
  .string()
  .default("")
  .transform((raw, ctx): Map<string, string> => {
    const map = new Map<string, string>();
    for (const item of raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)) {
      const [name = "", address = "", extra] = item.split("=").map((x) => x.trim());
      if (
        extra !== undefined ||
        !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(name) ||
        !isLoopback(address)
      ) {
        ctx.addIssue({ code: "custom", message: "must be a comma list of name=<loopback address>" });
        return z.NEVER;
      }
      map.set(name.toLowerCase(), address);
    }
    return map;
  });
/** A DNS host name (no IP literal): what a forge host and a test origin's host must be. */
const DNS_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
const isDnsName = (v: string) => DNS_NAME.test(v) && isIP(v) === 0;
/**
 * TEST-ONLY (07.27, D-29, D-50): `host=origin,…` giving a forge host (as listed in the organization's allowed Git
 * sites) the origin its archive is downloaded from, in the Gitea shape (`{origin}/{o}/{r}/archive/{ref}.zip`), so the
 * skills import reaches the fake forge without the internet. Each host is a DNS name; each origin is
 * `http(s)://<name>[:port]` with no path, query, fragment or credentials (a trailing slash is dropped), normalised to
 * `scheme://host[:port]`. EnvSchema's superRefine refuses any entry when NODE_ENV is production, and an origin whose host
 * is not an `OCW_EGRESS_TEST_HOSTS` name (so it is loopback-only and still crosses the egress guard).
 */
export const SkillForgeTestOrigins = z
  .string()
  .default("")
  .transform((raw, ctx): Map<string, string> => {
    const map = new Map<string, string>();
    const refuse = () => {
      ctx.addIssue({
        code: "custom",
        message:
          "must be a comma list of host=<http(s) origin>, each host and origin host a DNS name, with no path, query or credentials (e.g. fake-forge=http://fake-forge:4291)",
      });
      return z.NEVER;
    };
    for (const item of raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)) {
      const [host = "", origin = "", extra] = item.split("=").map((x) => x.trim());
      let url: URL | null = null;
      try {
        url = new URL(origin);
      } catch {
        url = null;
      }
      if (
        extra !== undefined ||
        !isDnsName(host) ||
        !url ||
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        // `?` and `#` with nothing after them parse as empty search/hash; the raw text decides.
        /[?#@]/.test(origin) ||
        !isDnsName(url.hostname) ||
        map.has(host.toLowerCase())
      )
        return refuse();
      map.set(host.toLowerCase(), url.origin);
    }
    return map;
  });

// 07.28. Operator-controlled inference and fixture bases may include a path prefix. The client adds its
// own endpoint and parameters, so never accept credentials, a query or a fragment in the base.
function searchBaseUrl(value: string): string | null {
  if (!/^https?:\/\//i.test(value) || /[?#@\\\s]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return null;
  return url.origin + url.pathname.replace(/\/+$/, "");
}
const InferenceUrl = z
  .string()
  .trim()
  .default("")
  .transform((v, ctx) => {
    if (!v) return null;
    const url = searchBaseUrl(v);
    if (!url) {
      ctx.addIssue({
        code: "custom",
        message: "must be an http(s) URL without credentials, query or fragment",
      });
      return z.NEVER;
    }
    return url;
  });
const SearchSwitch = z.preprocess((v) => (v === "" ? undefined : v), z.enum(["on", "off"]).default("on"));
const inferenceModel = (fallback: string) =>
  withDefault(fallback).pipe(
    z
      .string()
      .max(256)
      .regex(/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?$/, "must be a model id"),
  );

// Same-wave closed lists (WEB_PROVIDER_IDS and WEB_SPECIAL_ORIGIN_IDS). The egress guard still
// requires an explicit loopback mapping for every test origin and HTTP host.
const WEB_TEST_IDS = new Set([
  "wikipedia",
  "openalex",
  "arxiv",
  "crossref",
  "pubmed",
  "github",
  "stackexchange",
  "hackernews",
  "npm",
  "boe",
  "nominatim",
  "searxng",
  "duckduckgo",
  "github_raw",
  "x_oembed",
  "wayback",
]);
const WebTestOrigins = z
  .string()
  .default("")
  .transform((raw, ctx) => {
    const map = new Map<string, string>();
    for (const item of raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)) {
      const [id = "", base = "", extra] = item.split("=").map((x) => x.trim());
      const url = searchBaseUrl(base);
      if (!WEB_TEST_IDS.has(id) || map.has(id) || extra !== undefined || !url) {
        ctx.addIssue({
          code: "custom",
          message: "must be a comma list of distinct web source ids mapped to http(s) bases",
        });
        return z.NEVER;
      }
      map.set(id, url);
    }
    return map;
  });
const WebTestHttpHosts = z
  .string()
  .default("")
  .transform(
    (raw) =>
      new Set(
        raw
          .split(",")
          .map((host) => host.trim().toLowerCase())
          .filter(Boolean),
      ),
  );

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    HOST: z.string().default("0.0.0.0"),
    PORT: z.coerce.number().int().positive().default(4000),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    /** ocw_app role (RLS enforced). */
    DATABASE_URL: Url,
    /** ocw_auth role (schema auth only). */
    AUTH_DATABASE_URL: Url,
    REDIS_URL: Url,
    BETTER_AUTH_SECRET: z.string().min(32, "must be at least 32 characters"),
    OCW_SETUP_TOKEN: z.string().min(16, "must be at least 16 characters"),
    /** 32-byte key, base64 or hex, for AES-256-GCM encryption of app.secrets. */
    OCW_ENCRYPTION_KEY: z
      .string()
      .refine((v) => decodeKey(v) !== null, "must be 32 bytes as base64 or 64 hex chars"),
    OCW_PUBLIC_WEB_URL: Url.default("http://localhost:3000"),
    OCW_PUBLIC_API_URL: Url.default("http://localhost:4000"),
    OCW_TRUST_PROXY: TrustProxy,
    /**
     * Phase 07.12-06 (D-01, PD-05): the directory holding the Local Runtime bundle (`ocw-runtime.mjs`) and its
     * `manifest.json`, served under `/api/v1/runtime/*`. The API image sets `/app/runtime-dist` (built in its own
     * stage); unset (or empty) = this checkout's `apps/local-runtime/dist` (`pnpm --filter @ocw/local-runtime
     * build:bundle`). A missing directory only makes those routes answer 404 `runtime_unavailable`.
     */
    OCW_RUNTIME_DIST_DIR: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
    /**
     * Bootstrap bearer token for the OpenClaw cell (Agent Channel API), bound to the instance's organization.
     * Written by `pnpm setup:env`; shared with the openclaw container so it starts with no manual step.
     * Admins can also mint a token in Settings › Bots runtime (stored as SHA-256 only).
     */
    OCW_CELL_TOKEN: z.string().min(32, "must be at least 32 characters").optional(),
    /**
     * Phase 07.8 (D-11, P-03): the sandbox broker as seen from the API (e.g. http://sandboxd:8090 on the internal
     * `sandbox-control` network). Empty = not configured: no bot is offered sandbox tools and every sandbox call answers
     * `service_unavailable`. The API never holds the Docker socket; it only calls this URL.
     */
    OCW_MESSAGING_URL: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z
        .literal("http://sandboxd:8090")
        .optional()
        .transform((v) => v ?? null),
    ),
    OCW_MESSAGING_TOKEN: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z
        .string()
        .min(32)
        .max(512)
        .optional()
        .transform((v) => v ?? null),
    ),
    OCW_MESSAGING_TARIFFS: MessagingTariffs,
    OCW_MESSAGING_TEST_URL: optionalUrl,
    OCW_MESSAGING_TELEGRAM: z.enum(["off", "on"]).default("off"),
    /**
     * ADR-0193: a personal WhatsApp worker asks the member's own phone again, at most twice, for its message it could
     * not decrypt. Off until a supervised phone test in staging shows the phone answers.
     */
    OCW_MESSAGING_WHATSAPP_PHONE_RETRY: z.enum(["off", "on"]).default("off"),
    /** Phase 34: personal WhatsApp workers start on demand; at most this many run at once (ADR-0136 networks). */
    OCW_MESSAGING_PERSONAL_MAX_LIVE: z.coerce.number().int().min(1).max(1000).default(50),
    OCW_SANDBOX_URL: optionalUrl,
    /**
     * Bearer token of every sandboxd call (shared with sandboxd; `NAME` or `NAME_FILE`). Required with the URL; without
     * it the token is unused (the `sandbox` profile is off).
     */
    OCW_SANDBOX_TOKEN: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z
        .string()
        .min(32, "must be at least 32 characters")
        .optional()
        .transform((v) => v ?? null),
    ),
    /** `mock` offers the deterministic fake model (`fake/mock-1`) for E2E/CI; never metered. */
    OCW_MODEL_PROVIDER: z
      .enum(["", "mock"])
      .default("")
      .transform((v) => (v === "" ? null : v)),
    /** Base URL of the fake OpenAI-compatible model server as seen from the OpenClaw container. */
    OCW_MOCK_MODEL_BASE_URL: Url.default("http://fake-model:18999/v1"),
    /** Extra allowed browser origins (comma-separated), e.g. a LAN URL for the demo. */
    OCW_TRUSTED_ORIGINS: z
      .string()
      .default("")
      .transform((s) =>
        s
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    /**
     * Optional SMTP server for password reset e-mails (smtp:// or smtps://, credentials in the URL, so it is a
     * secret). Without it admins issue reset links instead. `memory:` is a test-only outbox.
     */
    /**
     * Sign-in attempts per IP per minute (credential-stuffing brake). Keep the default in production;
     * only test harnesses that sign many browsers in from one IP raise it.
     */
    OCW_SIGNIN_RATE_LIMIT_PER_MINUTE: SignInRatePerMinute,
    // Only the local, synthetic test deployment includes a reviewed profile handler.
    OCW_SIGNIN_SERVICES: z.enum(["disabled", "local-fixture"]).default("disabled"),
    // Synthetic service account verifier, scoped to the local test application only.
    OCW_SIGNIN_FIXTURE_MAIL_PORT: z.coerce.number().int().positive().max(65535).optional(),
    OCW_SIGNIN_FIXTURE_MAIL_KEY: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{59}$/)
      .optional(),
    OCW_SIGNIN_FIXTURE_FACTOR: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    OCW_SIGNIN_FIXTURE_SHARED_ACCOUNT: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    OCW_SIGNIN_FIXTURE_ACCOUNT: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /**
     * Search requests per user per minute, shared by every /search route (P-11). Keep the default in
     * production; only test harnesses that drive many searches as one user raise it.
     */
    OCW_SEARCH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(30),
    OCW_SMTP_URL: z
      .string()
      .regex(/^(smtps?:\/\/\S+|memory:)$/, "must be an smtp:// or smtps:// URL")
      .optional(),
    /** Sender of platform e-mails. */
    OCW_MAIL_FROM: z
      .string()
      .default("")
      .transform((v) => v.trim() || DEFAULT_MAIL_FROM),
    /**
     * Transition mode for the 0.7 upgrade (ADR-0104): admit unbound devices paired before signed identity
     * (ADR-0078) with their `ocwd_` token, as v0.6.8 did. With it on, such a device exchanges its token for an
     * unbound 10-minute device JWT (`POST /devices/token`), opens the Device Link without a socket proof and
     * uses the runtime routes; a new device can be paired with an approved device code and no key. A bound
     * device is never admitted by a token and a token never authorizes key binding. Every legacy exchange and
     * pairing is warned and audited (`device.legacy_token_used`, `device.enrolled` with `legacy`). Default
     * `true` during the transition; set `false` once every device shows as upgraded in Settings › Devices.
     */
    OCW_ACCEPT_LEGACY_DEVICE_TOKEN: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    /**
     * Base URL of the optional SearXNG service (Compose profile `search`, ADR-0064).
     * Also kept for compatibility with clients that list the former bot policy providers.
     */
    OCW_SEARXNG_URL: z
      .union([z.literal(""), Url])
      .optional()
      .transform((v) => v || null),
    /**
     * Cell plugin inventory for the marketplace and legacy policy clients. A comma list or `none`.
     * Empty or whitespace requests the image default. Internet access is decided independently.
     */
    OCW_BUNDLED_PLUGINS: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z
        .string()
        .default("duckduckgo,searxng")
        .transform((s) =>
          s.trim().toLowerCase() === "none"
            ? []
            : s
                .split(",")
                .map((x) => x.trim().toLowerCase())
                .filter(Boolean),
        ),
    ),
    /**
     * Base URL of the optional stdio MCP sandbox sidecar (`ocw-mcp-sandbox`, D-13), as seen from the cell. Without
     * it admins cannot register `sandboxed-stdio` servers; the sidecar serves each vetted server at
     * `<url>/<server>/mcp` (streamable HTTP).
     */
    OCW_MCP_SANDBOX_URL: z
      .union([z.literal(""), Url])
      .optional()
      .transform((v) => v || null),
    /** Vetted stdio servers baked into the sandbox image (comma list, e.g. `everything`). */
    OCW_MCP_SANDBOX_SERVERS: z
      .string()
      .default("")
      .transform((s) =>
        s
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "server names are lowercase [a-z0-9_-]"))),
    /**
     * OpenClaw Marketplace registry (ClawHub, D-14) the API proxies for Settings › Marketplace, and the only origin
     * approved artifacts are downloaded from. Point it at the fake ClawHub (fake-model `/api/v1/*`) in tests.
     */
    OCW_CLAWHUB_URL: Url.default("https://clawhub.ai"),
    /**
     * Phase 07.26 (D-25, D-51): the official MCP registry `ocw_connector_find` searches (only the searched words leave
     * the server, through the egress guard). Default https://registry.modelcontextprotocol.io; `off` or empty turns the
     * registry step off. Read as `mcpRegistryUrl` (see McpRegistryUrl).
     */
    OCW_MCP_REGISTRY_URL: McpRegistryUrl,
    /**
     * ADR-0187: where the daily model check reads what OpenAI's own list does not say (pictures, limits, price). A plain
     * public GET: nothing of the organization leaves. `off` or empty turns it off; the model's family decides then.
     */
    OCW_MODEL_CATALOG_URL: optionalServiceUrl(MODEL_CATALOG_DEFAULT_URL),
    OCW_COMPOSIO_BASE_URL: ComposioBaseUrl,
    /** Operator-vetted v1 availability adapters. Empty by default. Only full canonical endpoint URLs. */
    OCW_INVENTORY_ENDPOINTS: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? value.split(",").map((v) => v.trim()) : []))
      .pipe(
        z
          .array(
            z
              .string()
              .max(200)
              .refine((value) => {
                try {
                  const url = new URL(value);
                  return (
                    value === url.href &&
                    !/[?#@%]/.test(value) &&
                    !url.username &&
                    !url.password &&
                    /^https?:$/.test(url.protocol) &&
                    /^\/[a-zA-Z0-9_./-]+$/.test(url.pathname)
                  );
                } catch {
                  return false;
                }
              }, "Choose an exact inventory adapter URL without credentials or parameters"),
          )
          .max(20),
      ),
    OCW_MCP_EXTERNAL: z.enum(["off", "on"]).default("off"),
    OCW_MCP_ISSUER: z.string().optional(),
    OCW_MCP_RESOURCE: z.string().optional(),
    OCW_MCP_GENERATION: z.string().optional(),
    OCW_MCP_PROFILE: z.string().optional(),
    /**
     * S3-compatible object storage for chat attachments (Garage in compose, ADR-0015, P-10). Storage is configured
     * only when the endpoint, the key id and the secret (`OCW_S3_SECRET_ACCESS_KEY` or `_FILE`, resolved through the
     * SecretStore and never part of Env) are all present; otherwise attachments report `enabled: false`.
     * `OCW_S3_ENDPOINT` serves server operations (e.g. http://garage:3900); `OCW_S3_PUBLIC_URL` is the origin the
     * browser reaches and the only one presigned URLs are signed for (SigV4 signs the Host); it defaults to the
     * endpoint.
     */
    OCW_S3_ENDPOINT: optionalUrl,
    OCW_S3_PUBLIC_URL: optionalUrl,
    OCW_S3_BUCKET: withDefault("ocw-attachments"),
    OCW_S3_REGION: withDefault("garage"),
    OCW_S3_ACCESS_KEY_ID: z
      .string()
      .default("")
      .transform((v) => v.trim() || null),
    OCW_ATTACHMENT_MAX_BYTES: AttachmentMaxBytes,
    /**
     * Phase 07.26 (D-15, D-50): the assistant import's upload limit; null = unset. Read as `importMaxBytes`, which is
     * min(this or 64 MiB, OCW_ATTACHMENT_MAX_BYTES × 4, 256 MiB); an explicit value above either cap fails boot.
     */
    OCW_IMPORT_MAX_BYTES: ImportMaxBytes,
    /**
     * Phase 07.27 (D-29): the skills import's ZIP upload and forge download limit; null = unset. Read as
     * `skillImportMaxBytes` (default 20 MiB); a value above 20 MiB fails boot.
     */
    OCW_SKILL_IMPORT_MAX_BYTES: SkillImportMaxBytes,
    /** Saved files quota per person (07.25, D-07); null = the contracts' 1 GiB default. */
    OCW_SAVED_FILES_MAX_BYTES: SavedFilesMaxBytes,
    /**
     * Separate origin of the HTML preview route (07.25, D-15, D-34, D-35); null = the app's own hosts. Published in
     * `/health` (`filePreviewOrigin`); with it set, the preview host serves only the preview route (lib/preview-host.ts).
     */
    OCW_FILE_PREVIEW_ORIGIN: FilePreviewOrigin,
    OCW_APP_VIEWER_ORIGIN: OptionalAppOrigin,
    OCW_APP_PUBLIC_ORIGIN: OptionalAppOrigin,
    OCW_APP_PUBLIC_ENABLED: z.enum(["off", "on"]).default("off"),
    /** Dedicated, cookie-free public site. Never derive a site from an inbound request. */
    OCW_PUBLIC_FILE_ORIGIN: z
      .string()
      .optional()
      .transform((value) => value || null),
    /**
     * TEST-ONLY (P-12): the OpenAI API the ChatGPT-plan backend calls (`/responses`, `/models`). Unset = the real
     * https://api.openai.com/v1. Refused when NODE_ENV is production.
     */
    OCW_CHATGPT_API_BASE_URL: optionalUrl,
    /** TEST-ONLY (P-12): the ChatGPT sign-in issuer (05-05). Unset = https://auth.openai.com. Refused in production. */
    OCW_CHATGPT_AUTH_BASE_URL: optionalUrl,
    /**
     * TEST-ONLY (07.18-19 R3.1): the token endpoint of "Connect a Claude account" (the `claude setup-token` exchange).
     * Unset = https://platform.claude.com/v1/oauth/token. Refused when NODE_ENV is production.
     */
    OCW_CLAUDE_OAUTH_TOKEN_URL: optionalUrl,
    /**
     * TEST-ONLY (07.18.1, D-01): the Anthropic upstream the model proxy forwards Claude Code's requests to. Unset = the
     * fixed host https://api.anthropic.com; no caller or configuration chooses it in production. Tests point it at the
     * in-process fake through an `OCW_EGRESS_TEST_HOSTS` name (`testing-model-proxy.ts`). Refused when NODE_ENV is
     * production.
     */
    OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: optionalUrl,
    /**
     * TEST-ONLY (07.18.1, D-01): the OpenAI upstream the model proxy forwards Codex's `/responses` requests to. Unset =
     * the fixed https://api.openai.com/v1. A separate override from `OCW_CHATGPT_API_BASE_URL` because the proxy calls
     * through the egress guard, which refuses the literal loopback address that override holds in tests; this one names
     * an `OCW_EGRESS_TEST_HOSTS` host instead. Refused when NODE_ENV is production.
     */
    OCW_MODEL_PROXY_OPENAI_BASE_URL: optionalUrl,
    /**
     * 07.18.1-10 (T-07.18.1-10-01, -06): model-proxy requests per proxy credential per minute (one session's CLI, its
     * subagents included), counted in Redis across replicas; over it the CLI gets the provider's 429. The default
     * (600) is far above what one Claude Code or Codex session sends; tests lower it.
     */
    OCW_MODEL_PROXY_RATE_PER_MINUTE: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(10_000).default(600),
    ),
    /** The fake model as seen from the API (mock AI chat backend, 05-04); defaults to OCW_MOCK_MODEL_BASE_URL. */
    OCW_AI_MOCK_BASE_URL: optionalUrl,
    OCW_INCOGNITO_REVIEWS: privateReviews,
    OCW_NATIVE_APNS: nativeReference,
    OCW_NATIVE_FCM: nativeReference,
    /** Shared SearXNG endpoint seen by the API. Defaults to OCW_SEARXNG_URL. */
    OCW_AI_SEARXNG_URL: optionalUrl,
    /** 07.28. With no inference endpoints, word search and web research remain available. */
    OCW_WEB_RESEARCH: SearchSwitch,
    OCW_WEB_DIRECT_SOURCES: SearchSwitch,
    OCW_EMBEDDINGS_URL: InferenceUrl,
    OCW_RERANKER_URL: InferenceUrl,
    OCW_EMBEDDINGS_MODEL: inferenceModel("intfloat/multilingual-e5-small"),
    OCW_RERANKER_MODEL: inferenceModel("cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"),
    /** AI chat sends per user per minute (create + message). Keep the default in production. */
    OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(30),
    /** Deadline of one AI chat title call (05-10, ADR-0014: 20 s); tests shorten it. */
    OCW_AI_TITLE_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(TITLE_TIMEOUT_MS),
    /**
     * Optional Presidio analyzer (compose profile `pii`, MEM-05, D-06), e.g. http://presidio:3000. Empty = off: the
     * API never calls it. Memory text is sent only to this internal service and never logged.
     */
    OCW_PRESIDIO_URL: optionalUrl,
    /** Languages each text is analysed in (comma list of `es`, `en`; one request per language). */
    OCW_PRESIDIO_LANGUAGES: z
      .string()
      .default("")
      .transform((v) => v.trim() || "es,en")
      .transform((v) => [...new Set(v.split(",").map((x) => x.trim().toLowerCase()))])
      .pipe(z.array(z.enum(["es", "en"], "must be a comma list of es, en")).min(1)),
    /**
     * 07.13.1.1.5 (D-01, D-08): the self-hosted dictation engine of the `whisper` compose profile (speaches, internal
     * network only), e.g. http://whisper:8000. Empty = off: Settings › Dictation does not offer it.
     */
    OCW_WHISPER_URL: optionalUrl,
    /** The self-hosted engine's model (empty = the default); never an English-only one (D-01: Spanish first). */
    OCW_WHISPER_MODEL: withDefault(DEFAULT_SELF_HOSTED_WHISPER_MODEL).refine(isMultilingualWhisperModel, {
      message: "must be a multilingual Whisper model (no .en, -en, distil, parakeet or moonshine)",
    }),
    /**
     * ADR-0164: the recording transcriber of the `transcribe` compose profile (internal network only), e.g.
     * http://transcribe:8000. Empty = off: agents cannot read audio or video files.
     */
    OCW_TRANSCRIBE_URL: optionalUrl,
    /** The longest recording it takes, in minutes; the engine reads the same variable. */
    OCW_TRANSCRIBE_MAX_MINUTES: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(90).default(60),
    ),
    /** Dictations per member per minute (D-05). Keep the default in production; tests and the e2e raise it. */
    OCW_DICTATION_RATE_LIMIT_PER_MINUTE: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(10_000).default(20),
    ),
    /**
     * Review WR-02: dictations one API instance transcribes at once (each holds its audio, at most 10 MB, in memory);
     * the next is refused with `dictation_busy`. One per member applies on top, across instances.
     */
    OCW_DICTATION_MAX_CONCURRENT: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(256).default(8),
    ),
    /**
     * TEST-ONLY (07.13.1.1.5): the OpenAI-compatible API the Groq and OpenAI dictation engines call
     * (`/audio/transcriptions`). Unset = https://api.groq.com/openai/v1 and https://api.openai.com/v1. Refused when
     * NODE_ENV is production.
     */
    OCW_DICTATION_API_BASE_URL: optionalUrl,
    /**
     * TEST-ONLY (07.19-09, D-07): the HR FX sources, Airwallex's live rate and the ECB daily XML (the fake FX at
     * `http://fake-fx:<port>/fx/...` in tests and the e2e). Unset = the real public URLs (`FX_SOURCE_URLS`). Refused
     * when NODE_ENV is production: a rate never comes from anywhere else.
     */
    OCW_HR_FX_AIRWALLEX_URL: optionalUrl,
    OCW_HR_FX_ECB_URL: optionalUrl,
    /** Overall deadline of one Presidio scan; past it the scan reports `extended_scan_unavailable` (fail-open). */
    /**
     * OpenBao address. Read by loadConfig to resolve `openbao://` references; part of Env so the egress guard
     * refuses it as a platform host (D-07).
     */
    OCW_OPENBAO_ADDR: optionalUrl,
    /** TEST-ONLY (D-07): egress test hosts (see EgressTestHosts). Refused in production. */
    OCW_EGRESS_TEST_HOSTS: EgressTestHosts,
    OCW_WEB_TEST_ORIGINS: WebTestOrigins,
    OCW_WEB_TEST_HTTP_HOSTS: WebTestHttpHosts,
    /**
     * TEST-ONLY (07.27, D-29, D-50): forge host → archive origin for the skills import (see SkillForgeTestOrigins).
     * Each origin's host must be an `OCW_EGRESS_TEST_HOSTS` name; refused in production. Read as `skillForgeTestOrigins`.
     */
    OCW_SKILL_FORGE_TEST_ORIGINS: SkillForgeTestOrigins,
    /**
     * Phase 07.6 (AUTO-01, D-07): whether this process runs job handlers and the global cron ticks (`on`) or only
     * enqueues (`off`), so a later dedicated worker service can run the same image. Default `on`; `off` when
     * NODE_ENV is test (test stacks run jobs themselves through `jobs.drain`).
     */
    OCW_JOBS_WORKER: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["on", "off"], "must be on or off").optional(),
    ),
    /**
     * TEST-ONLY (07.24-40): mounts the test-only routes the e2e stack calls (`POST /test/questions/:id/expire`) in a
     * development process, which `scripts/e2e-isolated.sh` runs. Default `on` when NODE_ENV is test, else `off`;
     * `on` is refused when NODE_ENV is production.
     */
    OCW_TEST_ROUTES: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["on", "off"], "must be on or off").optional(),
    ),
    OCW_PRESIDIO_TIMEOUT_MS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(100).max(10_000).default(2000),
    ),
  })
  .superRefine((v, ctx) => {
    try {
      readMcpOAuthPolicy(v);
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["OCW_MCP_EXTERNAL"],
        message: "Invalid external MCP configuration",
      });
    }
    // The URL configures the sandbox broker and needs its token (07.8-05). A token alone configures nothing: `pnpm ocw
    // setup` writes it for every install, and the URL is set only with the `sandbox` compose profile (07.8-24).
    if (
      v.OCW_MESSAGING_TEST_URL &&
      (v.NODE_ENV === "production" ||
        v.OCW_TEST_ROUTES !== "on" ||
        v.OCW_MODEL_PROVIDER !== "mock" ||
        !/^http:\/\/fake-messaging:\d{1,5}$/.test(v.OCW_MESSAGING_TEST_URL) ||
        !v.OCW_EGRESS_TEST_HOSTS.has("fake-messaging") ||
        v.OCW_MESSAGING_TELEGRAM !== "on")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["OCW_MESSAGING_TEST_URL"],
        message: "Requires the isolated loopback fixture and test routes.",
      });
    }
    if (
      (v.OCW_MESSAGING_URL && !v.OCW_MESSAGING_TOKEN) ||
      (v.OCW_MESSAGING_TOKEN && v.OCW_MESSAGING_TOKEN === v.OCW_SANDBOX_TOKEN)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["OCW_MESSAGING_TOKEN"],
        message: "Use a dedicated messaging broker secret.",
      });
    }
    if (v.OCW_SANDBOX_URL && !v.OCW_SANDBOX_TOKEN) {
      ctx.addIssue({
        code: "custom",
        path: ["OCW_SANDBOX_TOKEN"],
        message: "is required when OCW_SANDBOX_URL is set",
      });
    }
    if (
      v.OCW_PUBLIC_FILE_ORIGIN &&
      !validPublicSite(v.OCW_PUBLIC_FILE_ORIGIN, v.NODE_ENV === "production", [
        v.OCW_PUBLIC_WEB_URL,
        v.OCW_PUBLIC_API_URL,
        ...v.OCW_TRUSTED_ORIGINS,
        v.OCW_FILE_PREVIEW_ORIGIN,
        v.OCW_APP_VIEWER_ORIGIN,
        v.OCW_APP_PUBLIC_ORIGIN,
        v.OCW_S3_PUBLIC_URL,
        v.OCW_S3_ENDPOINT,
      ])
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["OCW_PUBLIC_FILE_ORIGIN"],
        message:
          "must be an exact dedicated HTTPS origin outside the workspace, storage and viewer cookie scopes",
      });
    }
    // A preview origin the app itself is served on would void the separation (07.25-06, T-0725-06-S).
    if (v.OCW_FILE_PREVIEW_ORIGIN) {
      const appOrigins = [v.OCW_PUBLIC_WEB_URL, v.OCW_PUBLIC_API_URL, ...v.OCW_TRUSTED_ORIGINS].map(originOf);
      if (appOrigins.includes(v.OCW_FILE_PREVIEW_ORIGIN)) {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_FILE_PREVIEW_ORIGIN"],
          message: "must be a separate origin from the web and API URLs",
        });
      }
    }
    const memberOrigins = [v.OCW_PUBLIC_WEB_URL, v.OCW_PUBLIC_API_URL];
    const local =
      v.NODE_ENV !== "production" &&
      memberOrigins.every((origin) => miniAppLoopback(new URL(origin).hostname));
    const protectedOrigins = [
      ...memberOrigins,
      ...v.OCW_TRUSTED_ORIGINS,
      v.OCW_S3_ENDPOINT,
      v.OCW_S3_PUBLIC_URL,
      v.OCW_FILE_PREVIEW_ORIGIN,
    ];
    for (const [key, other] of [
      ["OCW_APP_VIEWER_ORIGIN", v.OCW_APP_PUBLIC_ORIGIN],
      ["OCW_APP_PUBLIC_ORIGIN", v.OCW_APP_VIEWER_ORIGIN],
    ] as const) {
      if (
        v[key] &&
        (!isolatedAppOrigin(v[key], [...protectedOrigins, other], local) ||
          (!local && memberOrigins.some((origin) => new URL(origin).protocol !== "https:")))
      ) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "requires a dedicated HTTPS hostname and secure member origins",
        });
      }
    }
    for (const endpoint of v.OCW_INVENTORY_ENDPOINTS) {
      const url = new URL(endpoint);
      if (
        url.protocol !== "https:" &&
        (v.NODE_ENV === "production" || !v.OCW_EGRESS_TEST_HOSTS.has(url.hostname))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_INVENTORY_ENDPOINTS"],
          message: "Inventory adapters require https outside declared local test hosts.",
        });
      }
    }
    // Plain HTTP only for a declared egress test host outside production.
    for (const field of ["OCW_MCP_REGISTRY_URL", "OCW_COMPOSIO_BASE_URL", "OCW_MODEL_CATALOG_URL"] as const) {
      const url = v[field];
      if (!url?.startsWith("http:")) continue;
      const host = new URL(url).hostname.toLowerCase();
      if (v.NODE_ENV === "production" || !v.OCW_EGRESS_TEST_HOSTS.has(host)) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "must be https (http only for a test host outside production)",
        });
      }
    }
    // An explicit import limit never exceeds the attachment limit × 4 nor 256 MiB (07.26, D-50).
    if (v.OCW_IMPORT_MAX_BYTES !== null) {
      const ceiling = importCeilingFor(v.OCW_ATTACHMENT_MAX_BYTES);
      if (v.OCW_IMPORT_MAX_BYTES > ceiling) {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_IMPORT_MAX_BYTES"],
          message: `must be at most ${ceiling} bytes (min(OCW_ATTACHMENT_MAX_BYTES × 4, 256 MiB)); unset it to use the clamped 64 MiB default`,
        });
      }
    }
    for (const [key, hosts] of [
      ["OCW_WEB_TEST_ORIGINS", Array.from(v.OCW_WEB_TEST_ORIGINS.values(), (url) => new URL(url).hostname)],
      ["OCW_WEB_TEST_HTTP_HOSTS", [...v.OCW_WEB_TEST_HTTP_HOSTS]],
    ] as const) {
      if (hosts.length && v.NODE_ENV === "production") {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "is test-only and refused when NODE_ENV is production",
        });
      } else if (hosts.some((host) => !v.OCW_EGRESS_TEST_HOSTS.has(host))) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "every host must have an OCW_EGRESS_TEST_HOSTS mapping",
        });
      }
    }
    // A forge test origin only ever names a declared egress test host (loopback through the guard; 07.27, D-50).
    for (const [host, origin] of v.OCW_SKILL_FORGE_TEST_ORIGINS) {
      if (!v.OCW_EGRESS_TEST_HOSTS.has(new URL(origin).hostname)) {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_SKILL_FORGE_TEST_ORIGINS"],
          message: `${host}: the origin's host must be an OCW_EGRESS_TEST_HOSTS name`,
        });
      }
    }
    if (v.OCW_SMTP_URL === "memory:" && v.NODE_ENV !== "test") {
      ctx.addIssue({
        code: "custom",
        path: ["OCW_SMTP_URL"],
        message: "memory: is only allowed when NODE_ENV is test",
      });
    }
    // The ChatGPT and model proxy overrides point a member's or a pool account's token at another server, and the
    // egress test hosts let outbound calls reach loopback: never in production (T-05-02-07, T-07.4-03-06,
    // T-07.18.1-02-01).
    if (v.NODE_ENV === "production") {
      if (v.OCW_INCOGNITO_REVIEWS.some((r) => r.provider === "mock"))
        ctx.addIssue({
          code: "custom",
          path: ["OCW_INCOGNITO_REVIEWS"],
          message: "synthetic reviews are test only",
        });
      for (const name of [
        "OCW_CHATGPT_API_BASE_URL",
        "OCW_CHATGPT_AUTH_BASE_URL",
        "OCW_CLAUDE_OAUTH_TOKEN_URL",
        "OCW_MODEL_PROXY_ANTHROPIC_BASE_URL",
        "OCW_MODEL_PROXY_OPENAI_BASE_URL",
        "OCW_DICTATION_API_BASE_URL",
        "OCW_HR_FX_AIRWALLEX_URL",
        "OCW_HR_FX_ECB_URL",
      ] as const) {
        if (v[name]) {
          ctx.addIssue({
            code: "custom",
            path: [name],
            message: "is test-only and refused when NODE_ENV is production",
          });
        }
      }
      if (v.OCW_TEST_ROUTES === "on") {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_TEST_ROUTES"],
          message: "is test-only and refused when NODE_ENV is production",
        });
      }
      if (v.OCW_EGRESS_TEST_HOSTS.size > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_EGRESS_TEST_HOSTS"],
          message: "is test-only and refused when NODE_ENV is production",
        });
      }
      // A forge test origin would let a skills import download from a host the organization never allowed (07.27).
      if (v.OCW_SKILL_FORGE_TEST_ORIGINS.size > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["OCW_SKILL_FORGE_TEST_ORIGINS"],
          message: "is test-only and refused when NODE_ENV is production",
        });
      }
    }
  })
  .transform((v) => ({
    ...v,
    miniAppViewerOrigin: v.OCW_APP_VIEWER_ORIGIN,
    miniAppPublicOrigin: v.OCW_APP_PUBLIC_ORIGIN,
    miniAppPublicEnabled:
      v.OCW_APP_PUBLIC_ENABLED === "on" && Boolean(v.OCW_APP_VIEWER_ORIGIN && v.OCW_APP_PUBLIC_ORIGIN),
    OCW_JOBS_WORKER: v.OCW_JOBS_WORKER ?? (v.NODE_ENV === "test" ? ("off" as const) : ("on" as const)),
    OCW_TEST_ROUTES: v.OCW_TEST_ROUTES ?? (v.NODE_ENV === "test" ? ("on" as const) : ("off" as const)),
    OCW_S3_PUBLIC_URL: v.OCW_S3_PUBLIC_URL ?? v.OCW_S3_ENDPOINT,
    OCW_AI_MOCK_BASE_URL: v.OCW_AI_MOCK_BASE_URL ?? v.OCW_MOCK_MODEL_BASE_URL,
    OCW_AI_SEARXNG_URL: v.OCW_AI_SEARXNG_URL ?? v.OCW_SEARXNG_URL,
    /** The MCP registry base URL, or null when the registry step is off (07.26, D-25). */
    mcpRegistryUrl: v.OCW_MCP_REGISTRY_URL,
    composioBaseUrl: v.OCW_COMPOSIO_BASE_URL,
    mcpOAuth: readMcpOAuthPolicy(v),
    /** The effective import upload limit in bytes (07.26, D-15, D-50). */
    importMaxBytes:
      v.OCW_IMPORT_MAX_BYTES ??
      Math.min(IMPORT_DEFAULT_MAX_BYTES, importCeilingFor(v.OCW_ATTACHMENT_MAX_BYTES)),
    /** The skills import's ZIP upload and forge download limit in bytes, at most 20 MiB (07.27, D-29). */
    skillImportMaxBytes: v.OCW_SKILL_IMPORT_MAX_BYTES ?? SKILL_IMPORT_MAX_BYTES,
    /** TEST-ONLY forge host → archive origin (07.27, D-50); always empty in production. */
    skillForgeTestOrigins: v.OCW_SKILL_FORGE_TEST_ORIGINS as ReadonlyMap<string, string>,
  }));
export type Env = z.infer<typeof EnvSchema>;

const SECRET_VARS = [
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "REDIS_URL",
  "BETTER_AUTH_SECRET",
  "OCW_SETUP_TOKEN",
  "OCW_ENCRYPTION_KEY",
  "OCW_CELL_TOKEN",
  "OCW_SMTP_URL",
  "OCW_SANDBOX_TOKEN",
  "OCW_MESSAGING_TOKEN",
] as const;

export function decodeKey(v: string): Buffer | null {
  const s = v.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, "hex");
  try {
    const b = Buffer.from(s, "base64");
    return b.length === 32 ? b : null;
  } catch {
    return null;
  }
}

export class EnvError extends Error {}

/**
 * The secrets only the API reads, which may therefore live in OpenBao as `openbao://<mount>/<path>#<field>` (D-16).
 * Database passwords, OCW_CELL_TOKEN and the S3 key pair are shared with other containers and stay env/file.
 */
export const OPENBAO_ALLOWED = [
  "BETTER_AUTH_SECRET",
  "OCW_ENCRYPTION_KEY",
  "OCW_SETUP_TOKEN",
  "OCW_SMTP_URL",
] as const;

export interface LoadConfigDeps {
  /** Tests inject a stub; production uses the OpenBao client. */
  createOpenBaoStore?: (cfg: OpenBaoConfig, refs: OpenBaoReference[]) => Promise<SecretStore>;
}

/** Every variable the API reads as configuration (plus the S3 secret, resolved through the SecretStore). */
const CONFIG_VARS = [
  ...new Set([
    ...Object.keys(EnvSchema.in.shape),
    ...SECRET_VARS,
    "OCW_S3_SECRET_ACCESS_KEY",
    "OCW_MCP_LINK_SECRET",
    "OCW_MCP_INTROSPECTION_SECRET",
  ]),
];

const configError = (lines: string[]) =>
  new EnvError(`Invalid API configuration (see .env.example):\n${lines.join("\n")}`);

/**
 * Boot configuration (main.ts): resolves `openbao://` references of the four API-only secrets (after `NAME_FILE`)
 * through OpenBao, then validates everything with `loadEnv`. OpenBao is contacted only when a reference is present.
 * A reference in any other variable, a malformed one, missing OpenBao settings or an OpenBao failure is an EnvError
 * naming the variable and the reference, never a value.
 */
export async function loadConfig(
  source: NodeJS.ProcessEnv = process.env,
  deps: LoadConfigDeps = {},
): Promise<Env> {
  const allowed = new Set<string>(OPENBAO_ALLOWED);
  const problems: string[] = [];
  const refs = new Map<string, OpenBaoReference>();
  for (const name of CONFIG_VARS) {
    const value = readEnvOrFile(name, source);
    if (!value?.startsWith(OPENBAO_SCHEME)) continue;
    if (!allowed.has(name)) {
      problems.push(
        `  - ${name}: an openbao:// reference is only allowed for ${OPENBAO_ALLOWED.join(", ")}; this value is shared with other services and must stay env/file (set ${name} or ${name}_FILE)`,
      );
      continue;
    }
    const ref = parseSecretUri(value);
    if (ref?.provider !== "openbao") {
      problems.push(`  - ${name}: is not a valid openbao://<mount>/<path>#<field> reference`);
      continue;
    }
    refs.set(name, ref);
  }
  if (problems.length > 0) throw configError(problems);
  if (refs.size === 0) return loadEnv(source);

  const names = [...refs.keys()].join(", ");
  const addr = source.OCW_OPENBAO_ADDR?.trim();
  if (!addr) throw configError([`  - OCW_OPENBAO_ADDR: must be set because ${names} reference OpenBao`]);
  const cfg: OpenBaoConfig = {
    addr,
    roleId: source.OCW_OPENBAO_ROLE_ID?.trim() || undefined,
    secretId: readEnvOrFile("OCW_OPENBAO_SECRET_ID", source)?.trim() || undefined,
    token: readEnvOrFile("OCW_OPENBAO_TOKEN", source)?.trim() || undefined,
  };
  if (!(cfg.roleId && cfg.secretId) && !cfg.token) {
    throw configError([
      `  - OCW_OPENBAO_ROLE_ID: set OCW_OPENBAO_ROLE_ID and OCW_OPENBAO_SECRET_ID[_FILE] (or OCW_OPENBAO_TOKEN[_FILE]) because ${names} reference OpenBao`,
    ]);
  }

  const create = deps.createOpenBaoStore ?? createOpenBaoSecretStore;
  let store: SecretStore;
  try {
    store = await create(cfg, [...refs.values()]);
  } catch (err) {
    throw configError([`  - ${names}: ${(err as Error).message}`]);
  }
  const resolved: Record<string, string | undefined> = { ...source };
  for (const [name, ref] of refs) {
    try {
      resolved[name] = store.resolveSync(ref);
    } catch (err) {
      throw configError([`  - ${name} (${formatSecretUri(ref)}): ${(err as Error).message}`]);
    }
    delete resolved[`${name}_FILE`];
  }
  return loadEnv(resolved);
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const raw: Record<string, string | undefined> = { ...source };
  for (const name of SECRET_VARS) raw[name] = readEnvOrFile(name, source);
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => {
      const name = String(i.path[0] ?? "?");
      const hint = (SECRET_VARS as readonly string[]).includes(name) ? ` (set ${name} or ${name}_FILE)` : "";
      return `  - ${name}: ${i.message}${hint}`;
    });
    throw new EnvError(`Invalid API configuration (see .env.example):\n${lines.join("\n")}`);
  }
  return parsed.data;
}
