import {
  type ApiAuth,
  ApiConnectorDefinition,
  type ApiRequest,
  type ApiTool,
  apiReadLooksLikeWrite,
  buildApiRequest,
  CONNECTOR_TOOL_LIMITS,
  HTTP_TOOL_LIMITS,
} from "@ocw/contracts";
import { apiConnectorVersions, connectorAccounts, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { EgressRefusedError, egressFor, readCapped } from "../../lib/egress";
import { capUtf8, redact, redirectHostOf, TEXTUAL } from "../../lib/http-answer";
import { buildInjectionHeader, secretParts } from "../keychain";
import { apiHostFindings } from "./api-host";
import type { ConnectorCallAnswer } from "./call-service";

type PreparedDefinition = {
  baseUrl: string;
  auth: ApiAuth;
  tool: ApiTool;
  request: ApiRequest;
  floor?: "always";
};
export type PreparedApiConnectorCall = PreparedDefinition & {
  accountId: string;
  serverId: string;
  versionId: string;
  versionSha256: string;
  /** Reads that need no input: what tells a refused key from one refused action (`keyStanding`). */
  probes: PreparedDefinition[];
};

/** How many reads a key is tried with, at most (ADR-0194). */
const PROBES_MAX = 3;
/**
 * The definition's reads without inputs, its own key check first, each ready to run. One that looks like a change is
 * never among them: nobody asked for it.
 */
export function apiKeyProbes(definition: ApiConnectorDefinition, except?: string): PreparedDefinition[] {
  const reads = definition.tools.filter(
    (t) =>
      t.readOnly && t.name !== except && t.inputSchema.required.length === 0 && !apiReadLooksLikeWrite(t),
  );
  reads.sort((a, b) => Number(b.name === definition.keyCheck) - Number(a.name === definition.keyCheck));
  return reads.slice(0, PROBES_MAX).flatMap((t) => {
    const built = prepareApiDefinitionCall(definition, t.name, {});
    return built.ok ? [built.prepared] : [];
  });
}

/**
 * ADR-0194: what the service makes of a key, by up to three reads that need no input (answers are dropped):
 * `accepted` = one of them worked; `known` = none worked, but the service knew the key and only lacked the right (403);
 * `refused` = every read that said something about the key refused it (401); `unknown` = nothing did; `down` = the
 * service gave no usable answer at all.
 */
export type KeyStanding = "accepted" | "known" | "refused" | "unknown" | "down";
export async function keyStanding(
  core: Core,
  p: {
    probes: readonly PreparedDefinition[];
    credential: string;
    additionalSecrets?: readonly string[];
    signal?: AbortSignal | undefined;
  },
): Promise<{ standing: KeyStanding; reads: string[] }> {
  const seen: Array<number | null> = [];
  const reads: string[] = [];
  for (const prepared of p.probes) {
    const { httpStatus } = await runApiConnectorCall(core, {
      prepared,
      credential: p.credential,
      ...(p.additionalSecrets ? { additionalSecrets: p.additionalSecrets } : {}),
      signal: p.signal,
    });
    seen.push(httpStatus);
    reads.push(prepared.tool.name);
    if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) return { standing: "accepted", reads };
    // A service that doesn't answer now is not asked again.
    if (httpStatus === null) break;
  }
  const standing = seen.includes(403)
    ? "known"
    : seen.includes(401)
      ? "refused"
      : seen.length > 0 && seen.every((s) => s === null || s >= 500)
        ? "down"
        : "unknown";
  return { standing, reads };
}

/** Resolve the mapping before claiming a call. An API setup test uses the same mapper with no account yet. */
export function prepareApiDefinitionCall(
  definition: ApiConnectorDefinition,
  toolName: string,
  args: unknown,
) {
  const tool = definition.tools.find((t) => t.name === toolName);
  if (!tool) return { ok: false, reason: "not_in_turn" } as const;
  const built = buildApiRequest(definition, toolName, args);
  if (!built.ok) return { ok: false, reason: "arguments_invalid" } as const;
  const prepared: PreparedDefinition = {
    baseUrl: definition.baseUrl,
    auth: definition.auth,
    tool,
    request: built.request,
    ...(!tool.readOnly ? { floor: "always" as const } : {}),
  };
  return { ok: true, prepared } as const;
}

/** The live account authorizes one version, even if a newer catalog lists more tools. */
export async function prepareApiConnectorCall(
  tx: Tx,
  {
    serverId,
    accountId,
    toolName,
    args,
  }: { serverId: string; accountId: string; toolName: string; args: unknown },
) {
  const [version] = await tx
    .select({
      versionId: apiConnectorVersions.id,
      versionSha256: apiConnectorVersions.definitionSha256,
      definition: apiConnectorVersions.definition,
    })
    .from(connectorAccounts)
    .innerJoin(
      apiConnectorVersions,
      and(
        eq(apiConnectorVersions.id, connectorAccounts.apiVersionId),
        eq(apiConnectorVersions.serverId, connectorAccounts.serverId),
      ),
    )
    .where(and(eq(connectorAccounts.id, accountId), eq(connectorAccounts.serverId, serverId)))
    .for("share", { of: connectorAccounts });
  const parsed = ApiConnectorDefinition.safeParse(version?.definition);
  if (!version || !parsed.success) return { ok: false, reason: "not_in_turn" } as const;
  const built = prepareApiDefinitionCall(parsed.data, toolName, args);
  if (!built.ok) return built;
  const prepared: PreparedApiConnectorCall = {
    ...built.prepared,
    accountId,
    serverId,
    versionId: version.versionId,
    versionSha256: version.versionSha256,
    probes: apiKeyProbes(parsed.data, toolName),
  };
  return { ok: true, prepared } as const;
}

/** Inject only into fresh copies. A retry must never carry the previous key. */
function inject(auth: ApiAuth, key: string, url: URL, headers: Record<string, string>): string[] {
  if (!key) throw new Error("Missing credential");
  if (auth.kind === "basic") {
    const split = key.indexOf(":");
    if (split <= 0 || split === key.length - 1) throw new Error("Invalid credential");
    const secret = { kind: "basic" as const, username: key.slice(0, split), password: key.slice(split + 1) };
    const header = buildInjectionHeader("basic", { header: "Authorization", scheme: "basic" }, secret);
    headers[header.name] = header.value;
    return [secret.username, ...secretParts(secret, header.value)];
  }
  const secret = { kind: "api_key" as const, value: key };
  if (auth.kind === "api_key_query") {
    url.searchParams.set(auth.param, key);
    return [
      encodeURIComponent(key),
      new URLSearchParams({ v: key }).toString().slice(2),
      ...secretParts(secret, key),
    ];
  }
  const custom = auth.kind === "api_key_header";
  const header = buildInjectionHeader(
    "api_key",
    { header: custom ? auth.header : "Authorization", scheme: custom ? "raw" : "bearer" },
    secret,
  );
  const value = (custom ? (auth.prefix ?? "") : "") + header.value;
  headers[header.name] = value;
  return secretParts(secret, value);
}

const FORBIDDEN_ANSWER =
  "The service refused this action (403): the key has no permission for it there. The account stays connected and " +
  "other actions may work: tell the person which permission is missing. Only if every action is refused may the key " +
  "no longer be valid.";

type RunResult = { httpStatus: number | null; bytes: number } & (
  | { ok: true; answer: ConnectorCallAnswer }
  | { ok: false; code: "unauthorized" | "egress_refused" | "timeout" | "upstream_error" }
);
/** The sole outbound operation for API tools. Never forward headers or include paths, bodies or errors in audit. */
export async function runApiConnectorCall(
  core: Core,
  {
    prepared,
    credential,
    additionalSecrets = [],
    signal,
  }: {
    prepared: PreparedDefinition;
    credential: string;
    additionalSecrets?: readonly string[];
    signal?: AbortSignal | undefined;
  },
): Promise<RunResult> {
  let httpStatus: number | null = null;
  let bytes = 0;
  const { baseUrl, auth, request } = prepared;
  try {
    const url = new URL(request.url);
    if (apiHostFindings(baseUrl, { env: core.env }).length || url.origin !== new URL(baseUrl).origin)
      return { ok: false, code: "egress_refused", httpStatus, bytes };
    const headers = { ...request.headers };
    const parts = [...new Set([...additionalSecrets, ...inject(auth, credential, url, headers)])].sort(
      (a, b) => b.length - a.length,
    );
    const maxBytes = HTTP_TOOL_LIMITS.responseBodyBytes;
    const res = await egressFor(core.env).fetch(
      url.href,
      {
        method: request.method,
        headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        ...(signal ? { signal } : {}),
      },
      { privateAllow: [], requireHttps: true, maxBytes, timeoutMs: 15_000 },
    );
    httpStatus = res.status;
    const redirect = res.status >= 300 && res.status < 400;
    const type = res.headers.get("content-type");
    let text: string;
    let truncated = false;
    // A 403 is an answer about this action, never about the key (ADR-0194).
    const about = res.ok ? "" : res.status === 403 ? FORBIDDEN_ANSWER : `The service answered ${res.status}.`;
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, code: "unauthorized", httpStatus, bytes };
    }
    if (redirect || (type && !TEXTUAL.test(type))) {
      await res.body?.cancel().catch(() => {});
      const host = redirectHostOf(res.headers.get("location"), url);
      text = redirect
        ? host
          ? "Redirect refused to " + host
          : "Redirect refused"
        : [about, "Non-text response withheld."].filter(Boolean).join("\n");
    } else {
      ({ text, truncated } = await readCapped(res, maxBytes));
      bytes = Buffer.byteLength(text);
      if (bytes === 0) text = about || `Done. The service answered ${res.status} without content.`;
      // Text without a declared type may be anything.
      else if (!type) text = [about, "Non-text response withheld."].filter(Boolean).join("\n");
      else if (about) text = `${about}\n${text}`;
    }
    const clean = redact(text, parts);
    const capped = capUtf8(clean, CONNECTOR_TOOL_LIMITS.contentBytes);
    return {
      ok: true,
      httpStatus,
      bytes,
      answer: {
        content: capped.text,
        truncated: truncated || capped.cut,
        isError: !res.ok,
        // Only when the whole body was read: a part of a file must never pass for the file (ADR-0183).
        ...(capped.cut && !truncated ? { full: clean } : {}),
      },
    };
  } catch (error) {
    const code =
      error instanceof EgressRefusedError
        ? error.code === "timeout"
          ? "timeout"
          : ["dns_failed", "network_error", "too_large"].includes(error.code)
            ? "upstream_error"
            : "egress_refused"
        : "upstream_error";
    return { ok: false, code, httpStatus, bytes };
  }
}
