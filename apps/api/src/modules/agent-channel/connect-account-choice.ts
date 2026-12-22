import { randomUUID } from "node:crypto";
import { CONNECT_LIMITS, type ConnectLanguage, connectText, Id } from "@ocw/contracts";
import { agentTurns, connectRequests, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { type AccountCandidate, accountCandidates } from "../connectors";
import type { AgentTurnRow } from "./claim";
import { failConnectRequest } from "./connect-complete";
import { CONNECT_STATION, labelKindOf } from "./connect-pipeline";
import {
  type ConnectRequestRow,
  ConnectStoredChoice,
  type ConnectStoredOption,
  expiresAtFor,
  loadConnectRequest,
  optionById,
  optionsFor,
  transition,
} from "./connect-requests";
import { postConnectCard, updateConnectCard } from "./connect-view";

/**
 * Phase 07.41-22 (R-06, D-03; CC-11, CC-12): when a bot's connector call meets 07.40's `account_choice_required` (two or
 * more accounts fit equally), the person who asked gets ONE "Which mailbox?" choice card instead of a bare refusal.
 *
 * - `planAccountChoice` (in the call's transaction, as the asker): whether to post a card. Never while one of the
 *   asker's account-choice cards for this conversation and server waits with the same accounts (dedupe, T-07.41-22-04);
 *   a waiting card that offers other accounts (the asker's access changed) is replaced by the new one.
 * - `postAccountChoice`: the card and its `account_choice` request (owner-only RLS), posted as the turn's bot in the
 *   turn's thread. The options are exactly the tie `pickAccount` refused with (`accountChoiceTie`: the accounts the
 *   asker may use here, after the per-tool conversation filter), each an opaque option id whose account id stays on the
 *   server; the hash binds the request, the server, the shown account ids and the option ids (one use). The model gets
 *   the refusal code, `accountChoiceAsked` and the card's labels only (T-07.41-22-03).
 * - `resumeAccountChoice` (the account_choice branch of `choose`): the tapped account must still be one of the asker's
 *   candidates on the server (`app.connector_account_candidates`), else the card fails `not_allowed` (never a widening,
 *   T-07.41-22-01). The card stays the choice widget, done, with the option checked; the bot gets one card action
 *   (`connected {service, label}`) for the asker, carrying the request's taint, so its turn runs the call again.
 * - `latestAccountChoice`: the asker's newest done choice in this conversation for this server, read under owner RLS.
 *   The connector proxy passes it to `pickAccount` as `chosenAccountId`, which only settles a tie among the accounts
 *   usable now: 07.40 decides again on every call, and a choice whose account is no longer usable is ignored.
 *
 * Security review: a choice never launders a turn's marks (they only ever go up). The request keeps the taint (`tainted`)
 * and the member-data and session-output marks (`candidate.marks`) of the turn that posted it, raised by every turn that
 * reuses the waiting card and carried into a card that replaces it; the posting transaction re-reads the turn's taint
 * (`postConnectCard`), and the tap re-reads the originating turn. The re-run turn starts with all three marks.
 *
 * Only a turn a person is waiting on posts a card (`accountChoiceTurn`): an automation run, a consultation, a Work Zone
 * wake-up or a private helper keeps 07.40's refusal unchanged. Ids and codes only in audits.
 */

/**
 * The model's sentence when the person was asked on a card (the 409 keeps 07.40's `account_choice_required` code), in
 * the card's language (`model_account_choice_asked` in `CONNECT_COPY`).
 */
export const accountChoiceAsked = (language: ConnectLanguage): string =>
  connectText(language, "model_account_choice_asked");

/** The turns a person is waiting on, in a conversation they read: only these post a card. */
const CARD_ORIGINS: ReadonlySet<string> = new Set(["mention", "reply_mode", "question_answer", "task"]);

/** Whether a refused tie on this turn may become a choice card. */
export const accountChoiceTurn = (turn: Pick<AgentTurnRow, "privateKind" | "originKind">): boolean =>
  !turn.privateKind && CARD_ORIGINS.has(turn.originKind);

/** The marks a turn's continuation carries: its taint, a member's sign-in data and a Work Zone session's output. */
export interface TurnMarks {
  tainted: boolean;
  memberData: boolean;
  sessionOutputRead: boolean;
}

const NO_MARKS: TurnMarks = { tainted: false, memberData: false, sessionOutputRead: false };

/** What a request keeps in `candidate` (unused otherwise by an account choice): the marks besides `tainted`. */
const StoredMarks = z.object({
  marks: z.object({ memberData: z.boolean(), sessionOutputRead: z.boolean() }),
});

const unionMarks = (a: TurnMarks, b: TurnMarks): TurnMarks => ({
  tainted: a.tainted || b.tainted,
  memberData: a.memberData || b.memberData,
  sessionOutputRead: a.sessionOutputRead || b.sessionOutputRead,
});

const sameMarks = (a: TurnMarks, b: TurnMarks): boolean =>
  a.tainted === b.tainted && a.memberData === b.memberData && a.sessionOutputRead === b.sessionOutputRead;

/** The marks a request carries. */
function marksOf(row: Pick<ConnectRequestRow, "tainted" | "candidate">): TurnMarks {
  const stored = StoredMarks.safeParse(row.candidate ?? {});
  return {
    tainted: row.tainted,
    memberData: stored.success && stored.data.marks.memberData,
    sessionOutputRead: stored.success && stored.data.marks.sessionOutputRead,
  };
}

const storedMarks = (m: TurnMarks) => ({
  marks: { memberData: m.memberData, sessionOutputRead: m.sessionOutputRead },
});

/** A turn's marks as they stand now (none when the turn is gone). */
async function liveMarks(tx: Tx, eventId: string): Promise<TurnMarks> {
  const [row] = await tx
    .select({
      tainted: agentTurns.tainted,
      memberData: agentTurns.memberData,
      sessionOutputRead: agentTurns.sessionOutputRead,
    })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId))
    .limit(1);
  return row ?? NO_MARKS;
}

/** An option's server-held value: the account it stands for. */
const AccountOptionValue = z.strictObject({ kind: z.literal("account"), accountId: Id });

const accountIdsOf = (options: readonly ConnectStoredOption[]): string[] =>
  options
    .flatMap((o) => {
      const v = AccountOptionValue.safeParse(o.value);
      return v.success ? [v.data.accountId] : [];
    })
    .sort();

/** The hash a tap must carry: the request, the server, the shown account ids (sorted) and the option ids. */
export function accountChoiceHashOf(p: {
  requestId: string;
  serverId: string;
  options: readonly ConnectStoredOption[];
}): string {
  return canonicalHash({
    v: 1,
    requestId: p.requestId,
    intent: "account_choice",
    serverId: p.serverId,
    accountIds: accountIdsOf(p.options),
    options: p.options.map((o) => o.id),
  });
}

interface ChoiceKey {
  askerId: string;
  conversationId: string;
  serverId: string;
}

const lapsed = (row: Pick<ConnectRequestRow, "expiresAt">, now = Date.now()): boolean =>
  row.expiresAt !== null && new Date(row.expiresAt).getTime() <= now;

/**
 * The account the asker chose for this server in this conversation (their newest done account choice), or null. Read
 * as the transaction's user under the owner-only policy: another person's choice is never seen.
 */
export async function latestAccountChoice(tx: Tx, p: ChoiceKey): Promise<string | null> {
  if (tenantOf(tx).userId !== p.askerId) return null;
  const [row] = await tx
    .select({ accountId: connectRequests.accountId })
    .from(connectRequests)
    .where(
      and(
        eq(connectRequests.askerUserId, p.askerId),
        eq(connectRequests.conversationId, p.conversationId),
        eq(connectRequests.serverId, p.serverId),
        eq(connectRequests.intent, "account_choice"),
        eq(connectRequests.state, "done"),
        isNotNull(connectRequests.accountId),
      ),
    )
    .orderBy(desc(connectRequests.updatedAt))
    .limit(1);
  return row?.accountId ?? null;
}

/**
 * What `planAccountChoice` decided: post a card (replacing a waiting one), or nothing (the person is already asked).
 * `language` is the card's: the new one's, or the waiting one's the model is told about.
 */
export type AccountChoicePlan =
  | { post: true; replaces: string | null; language: ConnectLanguage; marks: TurnMarks }
  | { post: false; language: ConnectLanguage };

/**
 * In the call's transaction, as the asker: whether the tie `tie` needs a new card. A waiting (idle or pending, not
 * expired) account-choice card of the asker for this conversation and server with the same accounts answers "no", and
 * takes on this turn's marks (`turnEventId`, read now); a card that replaces a waiting one carries both turns' marks.
 */
export async function planAccountChoice(
  tx: Tx,
  p: ChoiceKey & { tie: readonly AccountCandidate[]; turnEventId: string },
): Promise<AccountChoicePlan> {
  if (tenantOf(tx).userId !== p.askerId || p.tie.length < 2) return { post: false, language: "en" };
  const mine = await tx
    .select()
    .from(connectRequests)
    .where(
      and(
        eq(connectRequests.askerUserId, p.askerId),
        eq(connectRequests.conversationId, p.conversationId),
        eq(connectRequests.serverId, p.serverId),
        eq(connectRequests.intent, "account_choice"),
        eq(connectRequests.widget, "choice"),
        inArray(connectRequests.state, ["idle", "pending"]),
      ),
    )
    .orderBy(desc(connectRequests.createdAt))
    .for("update");
  const waiting = mine.find((r) => !lapsed(r));
  const wanted = p.tie.map((c) => c.accountId).sort();
  const turn = await liveMarks(tx, p.turnEventId);
  if (waiting) {
    const shown = accountIdsOf(waiting.options as ConnectStoredOption[]);
    const same = shown.length === wanted.length && shown.every((id, i) => id === wanted[i]);
    if (waiting.state === "pending" || same) {
      // The person is already asked: the waiting card takes on this turn's marks (they only ever go up).
      const before = marksOf(waiting);
      const after = unionMarks(before, turn);
      if (!sameMarks(before, after)) {
        // Only ever up: the taint is OR-ed in SQL (a transition never lowers or sets it), on the row read above.
        const raised = await tx
          .update(connectRequests)
          .set({
            tainted: sql`${connectRequests.tainted} or ${after.tainted}`,
            candidate: storedMarks(after),
            updatedAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(connectRequests.id, waiting.id),
              eq(connectRequests.askerUserId, p.askerId),
              eq(connectRequests.updatedAt, waiting.updatedAt),
            ),
          )
          .returning({ id: connectRequests.id });
        if (raised.length !== 1) throw new Error("account choice marks not raised");
      }
      return { post: false, language: waiting.language as ConnectLanguage };
    }
  }
  // The card speaks the language of the asker's newest connect card (English when there is none).
  const [last] = await tx
    .select({ language: connectRequests.language })
    .from(connectRequests)
    .where(eq(connectRequests.askerUserId, p.askerId))
    .orderBy(desc(connectRequests.createdAt))
    .limit(1);
  return {
    post: true,
    replaces: waiting?.id ?? null,
    language: (last?.language ?? "en") as ConnectLanguage,
    marks: unionMarks(turn, waiting ? marksOf(waiting) : NO_MARKS),
  };
}

/**
 * Posts the choice card for the tie and its request (see the file's comment); true when the card is in the chat. A
 * waiting card it replaces becomes `superseded` by the new one. Never throws: a card that cannot be posted (the turn
 * was stopped, the bot left) leaves 07.40's refusal as the answer.
 */
export async function postAccountChoice(
  core: Core,
  p: {
    organizationId: string;
    turn: AgentTurnRow;
    server: { id: string; name: string };
    tie: readonly AccountCandidate[];
    plan: Extract<AccountChoicePlan, { post: true }>;
  },
): Promise<boolean> {
  const { turn, server, plan } = p;
  const service = server.name
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, CONNECT_LIMITS.serviceMax);
  if (service.length < 2) return false;
  const requestId = randomUUID();
  const options = optionsFor(
    p.tie.map((c) => ({
      label: c.label.slice(0, 120),
      detail: c.audienceKind === "owner" ? connectText(plan.language, "account_yours") : null,
      value: { kind: "account", accountId: c.accountId },
    })),
  );
  const change: ConnectStoredChoice = {
    kind: "choice",
    question: p.tie.every((c) => labelKindOf(c.label) === "mailbox") ? "which_mailbox" : "which_account",
    multi: false,
    searchable: null,
    commit: null,
    selectedIds: [],
    total: options.length,
  };
  const posted = await postConnectCard(core, {
    organizationId: p.organizationId,
    turn,
    // One card per (turn, server): a retry of the same call answers the card already posted.
    idempotencyKey: `${turn.eventId}:account_choice:${server.id}`,
    request: {
      id: requestId,
      agentId: turn.agentId,
      turnEventId: turn.eventId,
      conversationId: turn.conversationId,
      threadRootId: turn.messageId,
      intent: "account_choice",
      station: CONNECT_STATION.resume,
      widget: "choice",
      state: "idle",
      service,
      serverId: server.id,
      label: null,
      options,
      change: change as unknown as Record<string, unknown>,
      actionHash: accountChoiceHashOf({ requestId, serverId: server.id, options }),
      // The posting transaction raises `tainted` again from the turn as it stands then (`postConnectCard`).
      tainted: plan.marks.tainted || turn.tainted,
      candidate: storedMarks(plan.marks),
      language: plan.language,
      expiresAt: expiresAtFor("choice"),
    },
  });
  if (!posted.posted || !posted.requestId) return posted.posted;
  if (plan.replaces) {
    const replaces = plan.replaces;
    const newId = posted.requestId;
    await core.db
      .withTenant({ organizationId: p.organizationId, userId: turn.userId }, async (tx) => {
        const old = await loadConnectRequest(tx, replaces, { lock: true });
        if (old?.widget !== "choice" || (old.state !== "idle" && old.state !== "failed")) return;
        const moved = await transition(
          tx,
          old,
          { widget: "choice", state: "superseded" },
          { supersededBy: newId },
        );
        if (moved) await updateConnectCard(tx, core, moved);
      })
      .catch((err: unknown) => {
        core.log.warn({ code: (err as { code?: string })?.code ?? "error" }, "account choice not superseded");
      });
  }
  return true;
}

/**
 * Whether the tapped option of an account-choice request names an account the asker may still use on its server (one
 * of their candidates now). The option's value is the server's own; nothing the caller sent.
 */
export async function accountChoiceAllowed(
  tx: Tx,
  row: ConnectRequestRow,
  option: ConnectStoredOption,
): Promise<boolean> {
  const value = AccountOptionValue.safeParse(option.value);
  const { userId } = tenantOf(tx);
  if (!value.success || !row.serverId || userId !== row.askerUserId) return false;
  const candidates = await accountCandidates(tx, {
    serverId: row.serverId,
    userId: row.askerUserId,
    agentId: row.agentId,
  });
  return candidates.some((c) => c.accountId === value.data.accountId);
}

/** How a resumed account choice ended. */
export type AccountChoiceResume = "done" | "not_allowed" | "moved";

/**
 * The account_choice branch of `choose` (the card already pending under this tap): decided again as the asker, the
 * request becomes the done choice with the account and the option checked, and the bot's turn re-runs (see the file's
 * comment). `not_allowed`: the account is no longer the asker's to use (the card failed). `moved`: the request is not a
 * pending account choice any more.
 */
export async function resumeAccountChoice(
  core: Core,
  ctx: { organizationId: string; userId: string },
  requestId: string,
  optionId: string,
): Promise<AccountChoiceResume> {
  return core.db.withTenant(ctx, async (tx) => {
    const row = await loadConnectRequest(tx, requestId, { lock: true });
    if (row?.intent !== "account_choice" || row.widget !== "choice" || row.state !== "pending")
      return "moved";
    const option = optionById(row.options as ConnectStoredOption[], optionId);
    const detail = ConnectStoredChoice.safeParse(row.change);
    const value = AccountOptionValue.safeParse(option?.value);
    if (!option || !detail.success || !value.success || !(await accountChoiceAllowed(tx, row, option))) {
      await failConnectRequest(tx, core, row, "not_allowed");
      return "not_allowed";
    }
    const label = option.label.slice(0, CONNECT_LIMITS.labelMax);
    const done = await transition(
      tx,
      row,
      { widget: "choice", state: "done" },
      {
        accountId: value.data.accountId,
        label,
        resultCode: null,
        change: { ...detail.data, selectedIds: [option.id] } as unknown as Record<string, unknown>,
      },
    );
    if (!done) return "moved";
    await updateConnectCard(tx, core, done);
    // Security review: the re-run carries every asking turn's marks, the originating turn's read again now.
    const marks = unionMarks(marksOf(done), await liveMarks(tx, done.turnEventId));
    if (done.cardMessageId) {
      await core.chatAgent.emitCardAction(
        tx,
        {
          messageId: done.cardMessageId,
          outcome: "approved",
          actorUserId: ctx.userId,
          turnUserId: ctx.userId,
          connected: { service: done.service, label },
          // A choice asked from a marked turn continues in a turn with the same marks (set before the append).
          tainted: marks.tainted,
          memberData: marks.memberData,
          sessionOutputRead: marks.sessionOutputRead,
        },
        tenantOf(tx).afterCommit,
      );
    }
    return "done";
  });
}
