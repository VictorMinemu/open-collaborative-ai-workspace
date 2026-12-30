import type {
  AgentCardInput,
  ApprovalField,
  ApprovalSent,
  ApprovalView,
  ApprovalWorkCall,
  RuntimeId,
} from "@ocw/contracts";
import { CONNECTOR_BRIDGE_LIMITS, sentAsShown } from "@ocw/contracts";
import { orgMembers, type Tx, workConnectorCalls } from "@ocw/db";
import { eq } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import type { ApprovalKind, ApprovalRow } from "../approval";
import type { WorkApps } from "../apps";
import type { WorkPromptPrincipal } from "../connectors";
import { argumentsDisplay, cut, orderPreview, ruleDeciders } from "../tool-approval";
import type { WorkSessionModule } from "../work-session";
import { sharedRuleAsking } from "./approval-hold";
import { MINI_APPS_SERVICE_ID } from "./grant";
import { type CallRow, type HeldCall, heldCall, wordsOf } from "./ledger";

/**
 * Phase 07.42-13 (ADR-0117 §4; D-03): the approval of ONE connector call of a Work Zone prompt. What is approved is the
 * call's row in the ledger while it waits: `resourceId` names it, and the hash is taken over that row, so a decision
 * holds for this session, prompt, lease, author, tool, account and these arguments, and for nothing else.
 *
 * The people the organization's or a unit's rule names decide; when no such rule asks, the prompt's author alone. Only
 * people who read the session count, and only they see the account and the arguments, masked. A bot never decides: the
 * decision is a person's own request. ADR-0067's longer allowances are not offered (`remember` is absent).
 */
export const WORK_CONNECTOR_CALL_KIND = "work_connector.call";

const RUNTIME: Record<RuntimeId, string> = { "claude-code": "Claude Code", codex: "Codex" };
const FIELDS = 12;
const LABEL = 60;

const leaseOf = (call: CallRow) => ({
  sessionId: call.workSessionId,
  promptId: call.promptId,
  generation: call.generation,
});

const parse = (json: string) => JSON.parse(json) as Record<string, unknown>;

type Asked = Pick<CallRow, "authorUserId" | "requesterUserId" | "sponsorAgentId" | "logicalTool">;
/** Readers of the session among the people the rule names; the author when no rule asks. */
async function peopleToAsk(tx: Tx, call: Asked, readers: readonly string[], tainted: boolean) {
  const rule = await sharedRuleAsking(tx, call, call.logicalTool ?? "", tainted);
  if (rule?.quorumRules?.length) return [];
  return (await ruleDeciders(tx, call.authorUserId, rule)).filter((id) => readers.includes(id));
}

/** Whether anyone could decide a call of this lease now. Asked before a call waits for them. */
export async function somebodyDecides(
  tx: Tx,
  sessions: Pick<WorkSessionModule, "connectorTurnView">,
  principal: WorkPromptPrincipal,
  logicalTool: string,
): Promise<boolean> {
  const { workSessionId: sessionId, promptId, generation } = principal;
  const view = await sessions.connectorTurnView(tx, { sessionId, promptId, generation });
  if (!view?.turn) return false;
  const asked = { ...principal, logicalTool };
  return (await peopleToAsk(tx, asked, view.readers, view.turn.tainted)).length > 0;
}

/** Nobody can approve what no screen can show in full. */
export const showable = (args: Record<string, unknown>) => !argumentsDisplay(args).cut;

/** The arguments of a call as a person reads them before saying yes, and how much of them the fields show as it is. */
export function whatIsSent(
  args: Record<string, unknown>,
  max = FIELDS,
): Omit<ApprovalSent, "from"> & { fields: ApprovalField[] } {
  const preview = orderPreview(args);
  const shown = preview.fields.slice(0, max);
  const all = argumentsDisplay(args);
  return {
    fields: shown.map((f) => ({ label: f.label, value: f.value.trim() || "(empty)" })),
    cut:
      preview.truncated ||
      shown.length < preview.fields.length ||
      // A label that long may have lost its end.
      shown.some((f) => f.label.length >= LABEL),
    // Of every argument, also those the fields leave out and those deep inside a value.
    notices: {
      hiddenCharacters: preview.notices.hiddenCharacters || all.hidden,
      maskedSecret: preview.notices.maskedSecret || all.masked,
    },
    json: all.json,
  };
}

async function nameOf(tx: Tx, userId: string): Promise<string> {
  const [member] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, userId));
  return member?.name ?? "Former member";
}

export function workConnectorCallKind(deps: {
  sessions: Pick<WorkSessionModule, "connectorTurnView">;
  apps?: Pick<WorkApps, "nameOf"> | null | undefined;
}): ApprovalKind {
  const callOf = async (tx: Tx, row: ApprovalRow): Promise<CallRow | null> => {
    const [call] = await tx
      .select()
      .from(workConnectorCalls)
      .where(eq(workConnectorCalls.id, row.resourceId));
    // The ledger learns the approval's id just after the approval was made.
    return call && (call.approvalId ?? row.id) === row.id ? call : null;
  };
  const waiting = async (tx: Tx, row: ApprovalRow): Promise<HeldCall | null> =>
    (await callOf(tx, row)) && heldCall(tx, row.resourceId);

  /** Who may decide it at this moment; nobody once the call stopped waiting or its turn is over. */
  async function deciders(tx: Tx, row: ApprovalRow): Promise<string[]> {
    const call = await waiting(tx, row);
    const view = call && (await deps.sessions.connectorTurnView(tx, leaseOf(call)));
    return call && view?.turn ? peopleToAsk(tx, call, view.readers, view.turn.tainted) : [];
  }

  async function titleOf(tx: Tx, row: ApprovalRow): Promise<string> {
    const call = await callOf(tx, row);
    const view = call && (await deps.sessions.connectorTurnView(tx, leaseOf(call)));
    if (!view) return "This call is no longer available";
    return cut(`${RUNTIME[view.runtime]} wants to use ${wordsOf(call.title).service ?? "a service"}`, 200);
  }

  /** The way to the session, for whoever reads it now: also once the call was answered or its turn is over. */
  async function placeOf(tx: Tx, row: ApprovalRow, viewerId: string): Promise<ApprovalWorkCall | null> {
    const call = await callOf(tx, row);
    const view = call && (await deps.sessions.connectorTurnView(tx, leaseOf(call)));
    if (!call || !view?.readers.includes(viewerId)) return null;
    return {
      sessionId: call.workSessionId,
      promptId: call.promptId,
      callId: call.id,
      runtime: view.runtime,
      author: { id: call.authorUserId, name: cut(await nameOf(tx, call.authorUserId), 200) },
    };
  }

  /** What a decider reads before deciding: our own lines, then what is sent, and how much of it the fields show as it is. */
  function detailsOf(call: HeldCall, account: string, people: ApprovalField[]) {
    const { service, action } = wordsOf(call.title);
    const args = parse(call.argumentsCanonical);
    const fields: ApprovalField[] = [
      { label: "Service", value: service ?? call.title },
      { label: "Action", value: action ?? call.title },
      // A mini app is the author's own, not an account of theirs.
      ...(call.serverId === MINI_APPS_SERVICE_ID ? [] : [{ label: "Account", value: account }]),
      { label: "Effect", value: call.readOnly ? "Only reads" : "Changes data" },
      ...people,
    ];
    const { fields: shown, ...rest } = whatIsSent(args, FIELDS - fields.length);
    const sent: ApprovalSent = { from: fields.length, ...rest };
    return {
      fields: [...fields, ...shown],
      sent,
    };
  }

  return {
    kind: WORK_CONNECTOR_CALL_KIND,
    mode: "grant",
    resourceType: "work_connector_call",
    ttlMs: CONNECTOR_BRIDGE_LIMITS.approvalWaitMs,

    async hashInput(tx, row) {
      const call = await waiting(tx, row);
      if (!call) return [null];
      return [
        call.id,
        call.workSessionId,
        call.promptId,
        call.generation,
        call.authorUserId,
        call.requesterUserId,
        call.sponsorAgentId,
        call.serverId,
        call.toolName,
        call.logicalTool,
        sha256Hex(call.argumentsCanonical),
        call.accountId,
        call.readOnly,
      ];
    },

    canDecide: async (tx, userId, row) => (await deciders(tx, row)).includes(userId),
    /** Asked when the grant is used: the rule, the taint and the decider's own access are read again. */
    canConsume: async (tx, row) => !!row.decidedBy && (await deciders(tx, row)).includes(row.decidedBy),

    async audience(tx, row) {
      const call = await callOf(tx, row);
      const view = call && (await deps.sessions.connectorTurnView(tx, leaseOf(call)));
      // Also after the end, so nobody keeps a request on screen that cannot be decided any more.
      return view ? peopleToAsk(tx, call, view.readers, view.turn?.tainted ?? true) : [];
    },

    async gone(tx, row) {
      const call = await waiting(tx, row);
      const view = call && (await deps.sessions.connectorTurnView(tx, leaseOf(call)));
      return view?.turn ? null : "call_ended";
    },

    async view(tx, row, viewerId): Promise<ApprovalView> {
      const title = await titleOf(tx, row);
      const call = (await deciders(tx, row)).includes(viewerId) ? await waiting(tx, row) : null;
      const place = await placeOf(tx, row, viewerId);
      const where = place ? { call: place } : {};
      if (!call) return { type: "fields", title, fields: [], ...where };
      const mine = viewerId === call.authorUserId;
      const author = await nameOf(tx, call.authorUserId);
      const account = !call.ownAccount
        ? call.accountLabel
        : mine
          ? `${call.accountLabel} (your account)`
          : `${cut(author, 200)}'s own account`;
      // A bot writes its sponsor's prompts for whoever asked it: the sponsor sees for whom his account is used.
      const app =
        call.serverId === MINI_APPS_SERVICE_ID
          ? await deps.apps?.nameOf(tx, parse(call.argumentsCanonical).appId)
          : null;
      const { fields, sent } = detailsOf(call, account, [
        ...(app ? [{ label: "App", value: cut(app, 200) }] : []),
        ...(mine ? [] : [{ label: "Prompt by", value: cut(author, 200) }]),
        ...(call.requesterUserId === call.authorUserId
          ? []
          : [{ label: "Asked by", value: cut(await nameOf(tx, call.requesterUserId), 200) }]),
      ]);
      return { type: "fields", title, fields, sent, ...where };
    },

    async headline(tx, row) {
      return {
        title: await titleOf(tx, row),
        context: "Work Zone",
        requester: row.requestedForUserId ? cut(await nameOf(tx, row.requestedForUserId), 200) : "",
        tags: [],
      };
    },

    /**
     * Never posted: a session has no conversation card. The inbox asks it whether a yes or a no is enough here, which it
     * is not when the fields do not show everything as it is sent.
     */
    async card(tx, row) {
      const call = await waiting(tx, row);
      const title = await titleOf(tx, row);
      const card: AgentCardInput = {
        kind: "approval",
        title,
        fields: [],
        status: "pending",
        actions: [],
        summary: title,
      };
      // Counted with both lines about people, the most any decider sees.
      const people = ["Prompt by", "Asked by"].map((label) => ({ label, value: "-" }));
      return { card, inlineDecision: !!call && sentAsShown(detailsOf(call, "-", people).sent) };
    },

    isPrivate: async () => true,
  };
}
