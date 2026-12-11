import { createHash, randomBytes } from "node:crypto";
import {
  CONNECTOR_PROPOSAL_LIMITS,
  connectorOAuthUrls,
  OAuthTestMode,
  type ProposalTestFailure,
  type ProposalTestRequest,
  type ProposalTestResponse,
  type ProposalTestResult,
} from "@ocw/contracts";
import { z } from "zod";
import type { Core } from "../../core";
import { type Egress, type EgressPolicy, egressFor } from "../../lib/egress";
import { type DiagnoseInput, diagnose } from "./diagnosis";
import { listTools, type McpAuth, type McpToolInfo, McpUpstreamError } from "./mcp-client";

/**
 * The admin's test of a proposal (07.26 D-28, D-47, D-51): the pinned URL (the proposal's, never the body's) with the
 * settings the admin typed. OAuth modes run the existing sign-in check (`diagnose`, nothing registered or stored);
 * the other modes run initialize + `tools/list` with the typed headers, which live only in this call's `McpAuth`: no
 * log line, audit row, Redis value, proposal column or error message ever carries one. A pass stores a one-use test
 * record (`connector-test:<testId>`, 15 minutes) bound to the proposal, its URL key, the mode, the transport, the
 * tool list and the admin; the approve route consumes it with GETDEL. A failure stores nothing and answers a closed
 * code (never server text).
 *
 * The admin's test is the only proposal path allowed to reach a private host (D-51): it uses the normal egress (the
 * MCP URL's own `host:port` admitted as for any registered server). Discovery runs through `publicOnly`.
 */

const TEST_TTL_S = CONNECTOR_PROPOSAL_LIMITS.testMinutes * 60;
const TEST_TIMEOUT_MS = 15_000;
const TOOL_NAME_MAX = 128;
const TOOL_DESCRIPTION_MAX = 1000;
const TOOLS_SHOWN_MAX = 200;

/** The Redis key of a passing test (one-use, consumed by the approve route). */
export const testRecordKey = (testId: string) => `connector-test:${testId}`;

/** What a passing test binds the approval to: ids, modes and a hash only, never a setting value. */
export const TestRecord = z.strictObject({
  proposalId: z.uuid(),
  urlKey: z.string().min(1),
  authMode: z.string().min(1),
  transport: z.string().min(1),
  toolsHash: z.string().regex(/^[0-9a-f]{64}$/u),
  adminId: z.uuid(),
});
export type TestRecord = z.infer<typeof TestRecord>;

/**
 * The egress guard with every private-host exception removed (D-51): whatever policy a caller binds (`withClient`'s
 * own `host:port`, `oauthPolicy`'s same origin), `privateAllow` is forced empty, so a member-chosen URL never reaches
 * an RFC 1918, CGNAT or unique-local address. Test hosts outside production resolve as everywhere.
 */
export function publicOnly(egress: Egress): Egress {
  const strip = (policy?: EgressPolicy): EgressPolicy => ({ ...(policy ?? {}), privateAllow: [] });
  return {
    fetch: (input, init, policy) => egress.fetch(input, init, strip(policy)),
    bound: (policy) => egress.bound(strip(policy)),
  };
}

/** What the guarded fetch saw during one test: whether any answer arrived, and the last 401 / 403. */
interface Seen {
  answered: boolean;
  refusedStatus: number | null;
}

/** The egress with every response observed (status only): enough to tell "unreachable" from "not MCP". */
function observing(egress: Egress, seen: Seen): Egress {
  const watch = async (res: Promise<Response>): Promise<Response> => {
    const r = await res;
    seen.answered = true;
    if (r.status === 401 || r.status === 403) seen.refusedStatus = r.status;
    return r;
  };
  return {
    fetch: (input, init, policy) => watch(egress.fetch(input, init, policy)),
    bound: (policy) => {
      const bound = egress.bound(policy);
      return ((input: string | URL | Request, init?: RequestInit) =>
        watch(bound(input, init))) as typeof fetch;
    },
  };
}

/** sha256 of the sorted names, one per line. */
function hashNames(names: readonly string[]): string {
  return createHash("sha256")
    .update([...names].sort().join("\n"))
    .digest("hex");
}

/**
 * A 401 whose challenge names RFC 9728 protected-resource metadata is an OAuth sign-in (choose a sign-in mode);
 * every other 401 / 403 refused the headers.
 */
function failureOf(err: unknown, seen: Seen): ProposalTestFailure {
  if (!(err instanceof McpUpstreamError)) return seen.answered ? "not_mcp" : "unreachable";
  switch (err.code) {
    case "timeout":
      return "timeout";
    case "egress_refused":
      return "unreachable";
    case "unauthorized":
      return /\bresource_metadata\s*=/iu.test(err.wwwAuthenticate ?? "")
        ? "signin_required"
        : "headers_refused";
    case "insufficient_scope":
      return "headers_refused";
    case "upstream_error":
      if (seen.refusedStatus !== null) return "headers_refused";
      return seen.answered ? "not_mcp" : "unreachable";
  }
}

function toolsShown(tools: readonly McpToolInfo[]): Extract<ProposalTestResult, { kind: "tools" }>["tools"] {
  return tools.slice(0, TOOLS_SHOWN_MAX).map((t) => ({
    name: t.name.slice(0, TOOL_NAME_MAX),
    description: t.description === null ? null : t.description.slice(0, TOOL_DESCRIPTION_MAX),
    readOnly: t.readOnly,
    destructive: t.destructive,
  }));
}

/** The `diagnose` input of an OAuth-mode test, built like `/connectors/oauth-test` builds it for unsaved values. */
function diagnoseInput(
  core: Core,
  url: string,
  mode: OAuthTestMode,
  body: ProposalTestRequest,
): DiagnoseInput {
  const s = body.settings;
  const client = s.oauthClient;
  const cc = s.clientCredentials;
  return {
    serverUrl: url,
    mode,
    urls: connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL),
    preRegistered: client
      ? [
          {
            issuer: client.issuer,
            clientId: client.clientId,
            ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
          },
        ]
      : [],
    storedClients: [],
    allowCimd: s.oauthUseCimd ?? true,
    scopes: [...(s.oauthScopes ?? [])],
    ...(mode === "org_client_credentials"
      ? {
          cc: {
            ...(cc?.clientId ? { clientId: cc.clientId } : {}),
            ...(cc?.clientSecret ? { clientSecret: cc.clientSecret } : {}),
            ...(cc?.tokenEndpoint ? { tokenEndpoint: cc.tokenEndpoint } : {}),
          },
        }
      : {}),
  };
}

export interface ProposalTestInput {
  proposal: { id: string; url: string; urlKey: string };
  adminId: string;
  body: ProposalTestRequest;
}

/**
 * Runs the admin's test and answers the contract's shape; on a pass, stores the one-use test record. `outcome` is the
 * only thing the caller may log: `ok` or a closed failure code.
 */
export async function runProposalTest(
  core: Core,
  input: ProposalTestInput,
): Promise<{ response: ProposalTestResponse; outcome: string }> {
  const { proposal, adminId, body } = input;
  const mode = OAuthTestMode.safeParse(body.authMode);
  let result: ProposalTestResult;
  let names: string[] = [];
  if (mode.success) {
    // OAuth modes: the existing sign-in check, which writes nothing and answers closed codes only.
    const d = await diagnose(egressFor(core.env), diagnoseInput(core, proposal.url, mode.data, body));
    result = {
      kind: "signin",
      ok: d.ok,
      failure: d.failure,
      steps: d.steps.map((st) => ({ step: st.step, status: st.status })),
    };
    names = d.steps.map((st) => `${st.step}:${st.status}`);
  } else {
    const seen: Seen = { answered: false, refusedStatus: null };
    // The typed headers live only here, for this one call (D-28).
    const auth: McpAuth = { headerName: "", headerValue: "", extraHeaders: body.settings.headers ?? [] };
    try {
      const tools = await listTools(
        observing(egressFor(core.env), seen),
        { url: proposal.url, transport: body.transport },
        auth,
        { timeoutMs: TEST_TIMEOUT_MS },
      );
      result = { kind: "tools", ok: true, toolCount: tools.length, tools: toolsShown(tools) };
      names = tools.map((t) => t.name);
    } catch (err) {
      result = { kind: "failed", ok: false, failure: failureOf(err, seen) };
    }
  }
  if (!result.ok) {
    const outcome = result.kind === "failed" ? result.failure : (result.failure ?? "failed");
    return { response: { testId: null, expiresAt: null, result }, outcome };
  }
  const testId = randomBytes(32).toString("base64url");
  const record: TestRecord = {
    proposalId: proposal.id,
    urlKey: proposal.urlKey,
    authMode: body.authMode,
    transport: body.transport,
    toolsHash: hashNames(names),
    adminId,
  };
  await core.bus.pub.set(testRecordKey(testId), JSON.stringify(record), {
    expiration: { type: "EX", value: TEST_TTL_S },
  });
  const expiresAt = new Date(Date.now() + TEST_TTL_S * 1000).toISOString();
  return { response: { testId, expiresAt, result }, outcome: "ok" };
}

/**
 * Consumes a test record (GETDEL: one use) and checks it binds exactly this approval: the proposal, its URL key, the
 * mode, the transport and the admin. Null when there is none (expired or used) or it binds something else.
 */
export async function consumeTestRecord(
  core: Core,
  testId: string,
  expected: {
    proposalId: string;
    urlKey: string;
    authMode: ProposalTestRequest["authMode"];
    transport: ProposalTestRequest["transport"];
    adminId: string;
  },
): Promise<TestRecord | null> {
  const raw = await core.bus.pub.getDel(testRecordKey(testId));
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const rec = TestRecord.safeParse(parsed);
  if (!rec.success) return null;
  const r = rec.data;
  const matches =
    r.proposalId === expected.proposalId &&
    r.urlKey === expected.urlKey &&
    r.authMode === expected.authMode &&
    r.transport === expected.transport &&
    r.adminId === expected.adminId;
  return matches ? r : null;
}
