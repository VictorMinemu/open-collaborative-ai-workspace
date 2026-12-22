import type { AgentChannelToolRefusal, ConnectorCallResponse, WorkConnectorCallCode } from "@ocw/contracts";
import { CONNECTOR_BRIDGE_LIMITS, ConnectorBridgeRefusal } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { CanonicalHashError, canonicalHash } from "../../lib/canonical-json";
import { sha256Hex } from "../../lib/crypto";
import type {
  AccountKey,
  ConnectorCallAudit,
  ConnectorCallOutcome,
  ConnectorCallService,
  WorkPromptPrincipal,
} from "../connectors";
import { orgCredentialSentence, touchCredential } from "../connectors";
import type { DeviceRef } from "../device";
import type { ConnectorLease, WorkSessionModule } from "../work-session";
import { requesterRules } from "./approval-hold";
import {
  accountFilterOf,
  type ConnectorEntry,
  type GrantDeps,
  holdOf,
  isReadOnly,
  type UsableTool,
  usableTools,
} from "./grant";
import {
  type CallAccount,
  type CallOutcome,
  closeUnknown,
  finishCall,
  type OpenedCall,
  openCall,
  runCall,
} from "./ledger";

/**
 * Phase 07.42-05 (ADR-0117 §3; D-03): one tool call of a Work Zone prompt, from the name the device sent to the answer.
 *
 * 1. As the system: the lease's principal. Nobody → `unavailable`, and nothing is written.
 * 2. As the prompt's author, under the session's lock: the principal again, the call's row in the ledger (`ledger.ts`),
 *    which refuses a request id that was here before and the 101st call of a prompt, the name through this lease's
 *    `entries`, the tool and its rules as they are NOW, and the one account (`resolveCallAccount`; never another when it
 *    cannot answer). A refusal is audited and ends the row here.
 * 3. Outside every transaction: the call, through `ConnectorCallService`, with egress, refresh and redaction there.
 * 4. As the author, before anything is answered and in one transaction: the session is marked as one that read outside
 *    content, when the service said anything, one `work_session.connector_call` audit row is written, ids and codes
 *    only, and the ledger's row ends.
 *
 * An error thrown here means that nothing was sent to the service. Once something was, the answer is the outcome, or
 * `unknown` when it cannot be recorded. Until plan 13 can ask a person, step 2 refuses what would need one
 * (`approval-hold.ts`).
 */

export interface ConnectorCallRun {
  device: DeviceRef;
  /** The request id is the device's: it names one call, once. */
  lease: ConnectorLease & { requestId: string };
  name: string;
  arguments: Record<string, unknown>;
  entries: ReadonlyMap<string, ConnectorEntry>;
  /** Throws once the link or the lease is gone. Asked before and after every wait for the session. */
  check: (tx: Tx) => Promise<void>;
  signal: AbortSignal;
}

export interface WorkCallDeps extends GrantDeps {
  sessions: Pick<WorkSessionModule, "resolveConnectorPrincipal" | "taintConnectorSession">;
  calls: ConnectorCallService;
}

const SENTENCES: Record<ConnectorBridgeRefusal, string> = {
  not_connected: "The person who wrote this prompt has not connected this service.",
  needs_reconnect: "The account must be reconnected in Settings › Connections.",
  account_choice_required: "Several accounts fit. Ask the person which one to use.",
  account_not_found: "No account that can be used here fits this call.",
  approval_denied: "A person did not allow this call.",
  approval_expired: "Nobody answered the request to allow this call in time.",
  cap_reached: "This prompt has used all its connector calls. The next prompt can make more.",
  insufficient_scope: "The account is missing a permission this action needs.",
  plan_mode: "Plan mode does not allow a tool that changes something.",
  blocked: "The service is not reachable from the workspace.",
  error: "The service returned an error.",
};

const cut = (text: string) => text.slice(0, CONNECTOR_BRIDGE_LIMITS.messageChars);
const refusal = (code: ConnectorBridgeRefusal, message = SENTENCES[code]): ConnectorCallResponse => ({
  status: "refused",
  code,
  message: cut(message),
});

/** Waiting for a session another turn holds must not outlast the device's patience. */
export const boundLockWait = (tx: Tx) => tx.execute(sql`set local lock_timeout='12s'`);

type Decided =
  | { response: ConnectorCallResponse }
  | {
      principal: WorkPromptPrincipal;
      usable: UsableTool;
      key: AccountKey;
      callId: string;
      account: ConnectorCallAudit;
      arguments: Record<string, unknown>;
    };

type Failure = Extract<AgentChannelToolRefusal, "egress_refused" | "upstream_error" | "timeout">;
function failed(code: Failure, mayHaveChanged: boolean): ConnectorCallResponse {
  if (code === "egress_refused") return refusal("blocked");
  // The service may have made the change before the time ran out.
  if (code === "timeout" && mayHaveChanged) return { status: "unknown" };
  return refusal("error", code === "timeout" ? "The service did not answer in time." : SENTENCES.error);
}

/** What the device is told about a finished call. `address` is the service's own, which it never learns. */
export function responseOf(
  result: ConnectorCallOutcome,
  { readOnly, address }: { readOnly: boolean; address: string | null },
): ConnectorCallResponse {
  if (result.kind === "refused") return refusal(result.reason);
  if (result.kind === "failed") return failed(result.code, result.sent && !readOnly);
  const { content, truncated, isError } = result.answer;
  if (result.scopeRefused) return refusal("insufficient_scope", content);
  // ADR-0117 §1: not even inside the service's own answer.
  const text = address ? content.replaceAll(address, "(link)") : content;
  return { status: "ok", content: text, truncated, isError };
}

/** What the audit says a response was: its code, `ok`, or the bare state. */
const codeOf = (r: ConnectorCallResponse) =>
  r.status === "refused" ? r.code : r.status === "ok" ? (r.isError ? "service_error" : null) : r.status;
const outcomeOf = (r: ConnectorCallResponse) =>
  r.status === "ok" || r.status === "unknown" ? r.status : "refused";

/** The same for the ledger. `code` is what an answer without a reason leaves out. */
function ledgerOutcome(r: ConnectorCallResponse, code?: WorkConnectorCallCode): CallOutcome {
  switch (r.status) {
    case "ok":
      return r.isError ? { state: "failed", code: "service_error" } : { state: "ok", code: null };
    case "unknown":
      return { state: "unknown", code: null };
    case "refused":
      return { state: r.code === "error" ? "failed" : "refused", code: r.code };
    default:
      return { state: "refused", code: code ?? r.status };
  }
}

/**
 * The answer to a request id that was here before. A refusal is given again. Of a call that ran, or still runs, only
 * that is known: the ledger never keeps what a service answered.
 */
function replayOf(recorded: Extract<OpenedCall, { recorded: unknown }>["recorded"]): ConnectorCallResponse {
  if (!recorded) return { status: "unavailable" };
  const code = recorded.refusalCode;
  if (code === null || code === "service_error") return { status: "unknown" };
  if (code === "approval_required") return { status: "denied" };
  if (code === "invalid" || code === "denied" || code === "unavailable") return { status: code };
  return refusal(ConnectorBridgeRefusal.parse(code));
}

/** The arguments as the service gets them, with their hash. `valid` is false for text that is not JSON (half a character). */
function argumentsOf(entry: ConnectorEntry | undefined, raw: Record<string, unknown>) {
  const prepared = entry?.prepare(raw) ?? { arguments: raw };
  try {
    return { ...prepared, sha256: canonicalHash(prepared.arguments), valid: true };
  } catch (error) {
    if (!(error instanceof CanonicalHashError)) throw error;
    return { ...prepared, sha256: sha256Hex(JSON.stringify(prepared.arguments)), valid: false };
  }
}

export async function runWorkConnectorCall(
  core: Core,
  deps: WorkCallDeps,
  run: ConnectorCallRun,
): Promise<ConnectorCallResponse> {
  const { device, lease } = run;
  const { organizationId } = device;
  const resolve = async (tx: Tx) => {
    await boundLockWait(tx);
    await run.check(tx);
    const principal = await deps.sessions.resolveConnectorPrincipal(tx, device, lease);
    await run.check(tx);
    return principal;
  };
  const audit = (
    tx: Tx,
    principal: WorkPromptPrincipal,
    response: ConnectorCallResponse,
    call: { tool: string | null; account: ConnectorCallAudit | null; durationMs: number; code?: string },
  ) =>
    core.audit.record(tx, {
      action: "work_session.connector_call",
      resourceType: "work_session",
      resourceId: principal.workSessionId,
      userId: principal.authorUserId,
      ...(principal.sponsorAgentId
        ? {
            actorKind: "agent" as const,
            actorId: principal.sponsorAgentId,
            agentId: principal.sponsorAgentId,
          }
        : {}),
      deviceId: principal.deviceId,
      sessionId: principal.workSessionId,
      result: response.status === "ok" ? "success" : response.status === "unknown" ? "error" : "denied",
      metadata: {
        ...(call.account ?? { accountId: null, surface: "work_zone" }),
        ...(principal.sponsorAgentId ? { requesterUserId: principal.requesterUserId } : {}),
        tool: call.tool,
        promptId: principal.promptId,
        generation: principal.generation,
        durationMs: call.durationMs,
        outcome: outcomeOf(response),
        code: call.code ?? codeOf(response),
      },
    });

  const found = await core.db.withTenant({ organizationId, userId: null }, resolve);
  if (!found) return { status: "unavailable" };
  const asAuthor = { organizationId, userId: found.authorUserId };
  const requester = await requesterRules(core, found);

  const entry = run.entries.get(run.name);
  const prepared = argumentsOf(entry, run.arguments);

  const decided = await core.db.withTenant(asAuthor, async (tx): Promise<Decided> => {
    const principal = await resolve(tx);
    if (!principal) return { response: { status: "unavailable" } };
    const opened = await openCall(tx, principal, {
      requestId: lease.requestId,
      entry,
      argumentsSha256: prepared.sha256,
    });
    if ("recorded" in opened) return { response: replayOf(opened.recorded) };
    const { callId } = opened;
    const stop = async (
      response: ConnectorCallResponse,
      account: { audit: ConnectorCallAudit; call: CallAccount } | null = null,
      code?: WorkConnectorCallCode,
    ) => {
      // The device's name is untrusted text: only a name of this grant is recorded.
      await audit(tx, principal, response, {
        tool: entry?.logicalTool ?? null,
        account: account?.audit ?? null,
        durationMs: 0,
        ...(code ? { code } : {}),
      });
      await finishCall(core, tx, principal, callId, ledgerOutcome(response, code), account?.call);
      return { response };
    };
    if (opened.overCap) return stop(refusal("cap_reached"));
    if (!entry || !prepared.valid) return stop({ status: "invalid" });
    const [usable] = await usableTools(tx, principal, deps.perms, entry);
    if (!usable) return stop({ status: "denied" });
    const held = (await holdOf(tx, principal, [usable], requester)).get(usable.tool.openclawName);
    if (held === "plan_mode") return stop(refusal(held));
    // No person was asked, so this is not `approval_denied`. The audit says what was missing.
    if (held) return stop({ status: "denied" }, null, held);
    const { server } = usable;
    const pick = await deps.calls.resolveCallAccount(tx, {
      principal,
      server,
      // Left out when no account was named: a present value is a name.
      ...(prepared.requestedLabel === undefined ? {} : { requestedLabel: prepared.requestedLabel }),
      // A stored choice belongs to a conversation, and a prompt has none.
      chosenAccountId: null,
      filter: accountFilterOf(principal),
    });
    if ("none" in pick) return stop(refusal(pick.any ? "account_not_found" : "not_connected"));
    if ("refused" in pick) {
      if (pick.refused !== "account_choice_required") return stop(refusal("account_not_found"));
      const labels = pick.accounts.slice(0, CONNECTOR_BRIDGE_LIMITS.labels).join(", ");
      return stop(refusal("account_choice_required", `${SENTENCES.account_choice_required} ${labels}`));
    }
    const account = deps.calls.auditFields(principal, pick.account);
    const { accountId, label, custody } = pick.account;
    const call = { accountId, label, own: custody === "member" };
    if (pick.status !== "connected")
      return stop(
        refusal(
          pick.status,
          // Nobody but an administrator can reconnect the organization's account.
          pick.key.custody === "org" ? orgCredentialSentence(pick.status, server.name) : undefined,
        ),
        { audit: account, call },
      );
    await runCall(core, tx, principal, callId, { account: call, readOnly: isReadOnly(usable) });
    return { principal, callId, usable, key: pick.key, account, arguments: prepared.arguments };
  });
  if ("response" in decided) return decided.response;

  const { principal, callId, usable, key, account } = decided;
  const { server, tool } = usable;
  // The turn may have ended while the call was decided. Then it never leaves, and its row says so.
  const result = run.signal.aborted
    ? null
    : await deps.calls.execute({
        key,
        server,
        tool: tool.name,
        arguments: decided.arguments,
        fixed: null,
        signal: run.signal,
      });
  const response: ConnectorCallResponse = result
    ? responseOf(result, { readOnly: isReadOnly(usable), address: server.url })
    : { status: "unavailable" };
  try {
    await core.db.withTenant(asAuthor, async (tx) => {
      await boundLockWait(tx);
      if (result?.kind === "answer") await deps.sessions.taintConnectorSession(tx, principal);
      await audit(tx, principal, response, {
        tool: tool.openclawName,
        account,
        durationMs: result?.durationMs ?? 0,
      });
      if (result?.sent) await touchCredential(tx, key);
      await finishCall(core, tx, principal, callId, ledgerOutcome(response));
    });
  } catch {
    core.log.warn({ workSessionId: principal.workSessionId }, "connector call could not be recorded");
    if (!result) return response;
    // An answer without its taint, its audit row and its place in the ledger is not given out, and the call may have run.
    await closeUnknown(core, principal, callId);
    return { status: "unknown" };
  }
  return response;
}
