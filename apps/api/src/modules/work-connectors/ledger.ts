import {
  CONNECTOR_BRIDGE_LIMITS,
  EventTypes,
  type SessionEvent,
  WorkConnectorCallCode,
  type WorkConnectorCallState,
  WorkConnectorCallView,
} from "@ocw/contracts";
import { type Tx, workConnectorCalls } from "@ocw/db";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { WorkPromptPrincipal } from "../connectors";
import { wsTopic } from "../work-session";
import type { ConnectorEntry } from "./grant";

/**
 * Phase 07.42-11 (ADR-0117 §3; D-03): one row per tool call of a Work Zone prompt. It keeps a request id from reaching a
 * service twice, counts a prompt's calls and is what the session's timeline is drawn from.
 *
 * Every change of a row runs in the caller's transaction, beside the taint and the audit it belongs to, and appends its
 * `connector.call` event last: that takes the stream's lock, which comes after the session's. The event says the id and
 * the state only. What a reader may see of a call comes from `callsForViewer`.
 *
 * `openCall` relies on the session's row lock, which `resolveConnectorPrincipal` took in the same transaction: calls of
 * one prompt open one after the other, so the count is exact however many arrive together.
 */

const calls = workConnectorCalls;
type CallRow = typeof calls.$inferSelect;
type Ledger = Pick<Core, "realtime">;
const OPEN = ["awaiting_approval", "running"] as const satisfies readonly WorkConnectorCallState[];
const isOpen = (state: WorkConnectorCallState) => OPEN.some((open) => open === state);

export interface CallOutcome {
  state: Exclude<WorkConnectorCallState, (typeof OPEN)[number]>;
  /** Exactly for `refused` and `failed`. */
  code: WorkConnectorCallCode | null;
}

export interface CallAccount {
  accountId: string;
  label: string;
  /** The author's own, not one shared with them. */
  own: boolean;
}

export type OpenedCall =
  | { callId: string; overCap: boolean }
  /** The request id was here before: how that call stands, or null when it is not a call of this prompt. */
  | { recorded: Pick<CallRow, "state" | "refusalCode"> | null };

async function announce(
  core: Ledger,
  tx: Tx,
  sessionId: string,
  callId: string,
  state: WorkConnectorCallState,
): Promise<void> {
  const event: SessionEvent = { type: "connector.call", callId, state };
  await core.realtime.appendEvent(tx, wsTopic(sessionId), EventTypes.workSessionEvent, {
    at: new Date().toISOString(),
    event,
  });
}

/** How many calls the prompt has made, refused ones included, over all its generations. */
export async function countForPrompt(
  tx: Tx,
  { workSessionId, promptId }: Pick<WorkPromptPrincipal, "workSessionId" | "promptId">,
): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(calls)
    .where(and(eq(calls.workSessionId, workSessionId), eq(calls.promptId, promptId)));
  return row?.n ?? 0;
}

/** Takes the request id. `entry` is absent for a name outside the grant, which is not recorded: it is untrusted text. */
export async function openCall(
  tx: Tx,
  principal: WorkPromptPrincipal,
  call: { requestId: string; entry: ConnectorEntry | undefined; argumentsSha256: string },
): Promise<OpenedCall> {
  const { entry, requestId } = call;
  const [opened] = await tx
    .insert(calls)
    .values({
      organizationId: principal.organizationId,
      workSessionId: principal.workSessionId,
      promptId: principal.promptId,
      authorUserId: principal.authorUserId,
      requesterUserId: principal.requesterUserId,
      sponsorAgentId: principal.sponsorAgentId,
      deviceId: principal.deviceId,
      generation: principal.generation,
      requestId,
      ...(entry
        ? {
            serverId: entry.serverId,
            toolName: entry.toolName,
            logicalTool: entry.logicalTool,
            title: entry.title,
            readOnly: entry.readOnly,
          }
        : {}),
      state: "running",
      argumentsSha256: call.argumentsSha256,
    })
    .onConflictDoNothing()
    .returning({ id: calls.id });
  if (opened)
    return {
      callId: opened.id,
      overCap: (await countForPrompt(tx, principal)) > CONNECTOR_BRIDGE_LIMITS.callsPerPrompt,
    };
  const [recorded] = await tx
    .select({ state: calls.state, refusalCode: calls.refusalCode })
    .from(calls)
    .where(
      and(
        eq(calls.requestId, requestId),
        eq(calls.workSessionId, principal.workSessionId),
        eq(calls.promptId, principal.promptId),
        eq(calls.deviceId, principal.deviceId),
      ),
    );
  return { recorded: recorded ?? null };
}

const accountColumns = (account: CallAccount | null) =>
  account ? { accountId: account.accountId, accountLabel: account.label, ownAccount: account.own } : {};

/** The call is about to leave with this account. */
export async function runCall(
  core: Ledger,
  tx: Tx,
  principal: WorkPromptPrincipal,
  callId: string,
  use: { account: CallAccount; readOnly: boolean },
): Promise<void> {
  const changed = await tx
    .update(calls)
    .set({ ...accountColumns(use.account), readOnly: use.readOnly })
    .where(and(eq(calls.id, callId), eq(calls.state, "running")))
    .returning({ id: calls.id });
  if (changed.length !== 1) throw Error("Connector call is not open");
  await announce(core, tx, principal.workSessionId, callId, "running");
}

/** Ends an open call, once. False when it had ended already. */
async function close(
  core: Ledger,
  tx: Tx,
  principal: WorkPromptPrincipal,
  callId: string,
  outcome: CallOutcome,
  account: CallAccount | null,
): Promise<boolean> {
  const changed = await tx
    .update(calls)
    .set({
      ...accountColumns(account),
      state: outcome.state,
      refusalCode: outcome.code,
      argumentsCanonical: null,
      finishedAt: sql`clock_timestamp()`,
    })
    .where(and(eq(calls.id, callId), inArray(calls.state, [...OPEN])))
    .returning({ id: calls.id });
  if (changed.length !== 1) return false;
  await announce(core, tx, principal.workSessionId, callId, outcome.state);
  return true;
}

export async function finishCall(
  core: Ledger,
  tx: Tx,
  principal: WorkPromptPrincipal,
  callId: string,
  outcome: CallOutcome,
  account: CallAccount | null = null,
): Promise<void> {
  if (!(await close(core, tx, principal, callId, outcome, account)))
    throw Error("Connector call is not open");
}

/**
 * After the transaction that should have finished the call failed. Best effort: a row left open is shown as `unknown`
 * once nothing can answer it any more.
 */
export async function closeUnknown(
  core: Pick<Core, "db" | "realtime">,
  principal: WorkPromptPrincipal,
  callId: string,
): Promise<void> {
  const system = { organizationId: principal.organizationId, userId: null };
  await core.db
    .withTenant(system, (tx) => close(core, tx, principal, callId, { state: "unknown", code: null }, null))
    .catch(() => {});
}

const iso = (time: string) => new Date(time).toISOString();

/** `titleOf` (`names.ts`) joins the two. */
function wordsOf(title: string | null): Pick<WorkConnectorCallView, "service" | "action"> {
  if (title === null) return { service: null, action: null };
  const [service = title, ...action] = title.split(" · ");
  return { service, action: action.join(" · ") || title };
}

/** The calls of one prompt for a reader of the session, whom the route checked. Never the ids, the arguments or the hash. */
export async function callsForViewer(
  tx: Tx,
  p: { sessionId: string; promptId: string; viewerId: string },
  now = Date.now(),
): Promise<WorkConnectorCallView[]> {
  const rows = await tx
    .select()
    .from(calls)
    .where(and(eq(calls.workSessionId, p.sessionId), eq(calls.promptId, p.promptId)))
    .orderBy(asc(calls.id))
    .limit(2 * CONNECTOR_BRIDGE_LIMITS.callsPerPrompt);
  return rows.map((row) => {
    // The process that ran it is gone: nothing waits longer than the device does.
    const lost =
      isOpen(row.state) && now - Date.parse(row.createdAt) > CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs;
    return WorkConnectorCallView.parse({
      callId: row.id,
      promptId: row.promptId,
      state: lost ? "unknown" : row.state,
      ...wordsOf(row.title),
      readOnly: row.readOnly,
      accountLabel: row.accountLabel,
      ownAccount: row.ownAccount === true && row.authorUserId === p.viewerId,
      approvalId: row.approvalId,
      refusalCode: row.refusalCode === null ? null : WorkConnectorCallCode.parse(row.refusalCode),
      createdAt: iso(row.createdAt),
      finishedAt: row.finishedAt && iso(row.finishedAt),
    } satisfies WorkConnectorCallView);
  });
}
