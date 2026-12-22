import type { AgentChannelToolRefusal, ConnectorBridgeRefusal, ConnectorCallResponse } from "@ocw/contracts";
import { CONNECTOR_BRIDGE_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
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

/**
 * Phase 07.42-05 (ADR-0117 §3; D-03): one tool call of a Work Zone prompt, from the name the device sent to the answer.
 *
 * 1. As the system: the lease's principal. Nobody → `unavailable`, and nothing is written.
 * 2. As the prompt's author, under the session's lock: the principal again, the name through this lease's `entries`, the
 *    tool and its rules as they are NOW, and the one account (`resolveCallAccount`; never another when it cannot answer).
 * 3. Outside every transaction: the call, through `ConnectorCallService`, with egress, refresh and redaction there.
 * 4. As the author, before anything is answered: the session is marked as one that read outside content, when the
 *    service said anything, and one `work_session.connector_call` audit row is written, ids and codes only.
 *
 * An error thrown here means that nothing was sent to the service. Once something was, the answer is the outcome, or
 * `unknown` when it cannot be recorded. Until plan 13 can ask a person, step 2 refuses what would need one
 * (`approval-hold.ts`). The ledger and the cap per prompt (plan 11) join steps 2 and 4.
 */

export interface ConnectorCallRun {
  device: DeviceRef;
  lease: ConnectorLease;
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

const SENTENCES: Record<
  Exclude<ConnectorBridgeRefusal, "approval_denied" | "approval_expired" | "cap_reached">,
  string
> = {
  not_connected: "The person who wrote this prompt has not connected this service.",
  needs_reconnect: "The account must be reconnected in Settings › Connections.",
  account_choice_required: "Several accounts fit. Ask the person which one to use.",
  account_not_found: "No account that can be used here fits this call.",
  insufficient_scope: "The account is missing a permission this action needs.",
  plan_mode: "Plan mode does not allow a tool that changes something.",
  blocked: "The service is not reachable from the workspace.",
  error: "The service returned an error.",
};

const cut = (text: string) => text.slice(0, CONNECTOR_BRIDGE_LIMITS.messageChars);
const refusal = (code: keyof typeof SENTENCES, message = SENTENCES[code]): ConnectorCallResponse => ({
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

  const decided = await core.db.withTenant(asAuthor, async (tx): Promise<Decided> => {
    const principal = await resolve(tx);
    if (!principal) return { response: { status: "unavailable" } };
    const entry = run.entries.get(run.name);
    const stop = async (
      response: ConnectorCallResponse,
      account: ConnectorCallAudit | null = null,
      code?: string,
    ) => {
      // The device's name is untrusted text: only a name of this grant is recorded.
      await audit(tx, principal, response, {
        tool: entry?.logicalTool ?? null,
        account,
        durationMs: 0,
        ...(code ? { code } : {}),
      });
      return { response };
    };
    if (!entry) return stop({ status: "invalid" });
    const [usable] = await usableTools(tx, principal, deps.perms, entry);
    if (!usable) return stop({ status: "denied" });
    const held = (await holdOf(tx, principal, [usable], requester)).get(usable.tool.openclawName);
    if (held === "plan_mode") return stop(refusal(held));
    // No person was asked, so this is not `approval_denied`. The audit says what was missing.
    if (held) return stop({ status: "denied" }, null, held);
    const { server } = usable;
    const prepared = entry.prepare(run.arguments);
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
    if (pick.status !== "connected")
      return stop(
        refusal(
          pick.status,
          // Nobody but an administrator can reconnect the organization's account.
          pick.key.custody === "org" ? orgCredentialSentence(pick.status, server.name) : undefined,
        ),
        account,
      );
    return { principal, usable, key: pick.key, account, arguments: prepared.arguments };
  });
  if ("response" in decided) return decided.response;
  if (run.signal.aborted) return { status: "unavailable" };

  const { principal, usable, key, account } = decided;
  const { server, tool } = usable;
  const result = await deps.calls.execute({
    key,
    server,
    tool: tool.name,
    arguments: decided.arguments,
    fixed: null,
    signal: run.signal,
  });
  const response = responseOf(result, { readOnly: isReadOnly(usable), address: server.url });
  try {
    await core.db.withTenant(asAuthor, async (tx) => {
      await boundLockWait(tx);
      if (result.kind === "answer") await deps.sessions.taintConnectorSession(tx, principal);
      await audit(tx, principal, response, {
        tool: tool.openclawName,
        account,
        durationMs: result.durationMs,
      });
      if (result.sent) await touchCredential(tx, key);
    });
  } catch {
    // An answer without its taint and its audit row is not given out, and the call may have run.
    core.log.warn({ workSessionId: principal.workSessionId }, "connector call could not be recorded");
    return { status: "unknown" };
  }
  return response;
}
