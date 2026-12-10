import { BOARD_DATE_CARDS_PER_RUN } from "@ocw/contracts";
import { automationConversations, automationRuns, automations, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { findAgent } from "../agent";
import { boardDateFieldDefs, createConversationAccess, dueBoardCards } from "../chat";
import type { PermissionService } from "../organization";
import type { AutomationRow, RunRow, SettledFireResult } from "./actions";
import { decideAccess, type FireDecision, localDate, runsToday } from "./budget";
import { externalKeyHash, itemKeySecret } from "./fan-out";
import { writeReminderNotice } from "./reminder";
import type { AutomationService } from "./service";

/**
 * Phase 07.24 (D-16, D-17, D-22, D-27, D-34; AGS2-05): "N days before a date" on a board. A `board_date` automation runs
 * once a day at its time (its daily grid, the runner's usual tick and `automation.fire`); each run handles the board's
 * live cards whose template date is the run's local day + N:
 *
 * - `decideBoardDate` is the fire decision of every run, re-taken in the fire transaction as the run-as person under
 *   the run's and the automation's locks: `decideAccess` (active, the person may still create automations, the target
 *   for the person and the bot; a personal bot's board passes only as a date source, D-34), then the person must still
 *   read the board (`board_not_readable`, before anything is read from it), then the automation's own daily run budget
 *   in its zone (`runs_per_day`), exactly as `decideFire` counts it.
 * - `boardDateFire` reads the due cards through the chat module (`dueBoardCards`; this module never queries board
 *   tables), keys each (automation, card, date) in `automation_conversations` by the HMAC of `card:<cardId>:<date>`
 *   (a re-run doubles nothing, a moved date is a new key), drops the keys already handled, and acts on at most
 *   `BOARD_DATE_CARDS_PER_RUN` cards: a team bot's agent turn gets one queued row per card, rooted on the card in the
 *   board, and one ids-only `automation.item` job (the card's own tainted `automation_item` turn, ADR-0039, in its
 *   thread); a personal bot never gets a row in the board (D-34: the board is only its source); a reminder writes one
 *   `reminder` notice per card for its person (dedupe `run:<runId>:card:<cardId>`, the card's title and date, then the
 *   note) and starts no turn. Nothing is posted in the board by the platform. The run settles `answered` (no reply is
 *   awaited on the run itself).
 */

/** Due cards read per run at most, before the keys already handled are dropped and the per-run cap applies. */
const BOARD_DATE_SCAN_MAX = 500;

/** The `YYYY-MM-DD` day `days` after `day`. */
function addDays(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface BoardDateDeps {
  core: Core;
  perms: PermissionService;
}

/** Whether the run-as person still reads the automation's board (a missing or hidden board reads the same). */
async function readsBoard(tx: Tx, core: Core, a: AutomationRow): Promise<boolean> {
  if (a.conversationId === null) return false;
  return createConversationAccess(core).isReadable(tx, a.runAsUserId, a.conversationId, {
    kinds: ["channel"],
  });
}

/**
 * Whether `run` of the board-date automation `a` may fire now (module doc). Called inside the fire transaction, opened
 * as the run-as person, with the run and the automation rows locked.
 */
export async function decideBoardDate(
  tx: Tx,
  deps: BoardDateDeps,
  p: { automation: AutomationRow; run: RunRow; now: Date },
): Promise<FireDecision> {
  const a = p.automation;
  const access = await decideAccess(tx, deps.perms, a);
  if (!access.ok) {
    // A target refused because the person lost the board says that, not "can't post there".
    if (
      (access.reason === "target_not_postable" || access.reason === "agent_not_member") &&
      !(await readsBoard(tx, deps.core, a))
    ) {
      return { ok: false, reason: "board_not_readable" };
    }
    return access;
  }
  if (!(await readsBoard(tx, deps.core, a))) return { ok: false, reason: "board_not_readable" };
  if ((await runsToday(tx, a, p.now, p.run.id)) >= a.maxRunsPerDay)
    return { ok: false, reason: "runs_per_day" };
  return { ok: true };
}

/** The cards of this run (module doc): the due ones not handled yet, at most `BOARD_DATE_CARDS_PER_RUN`, with their key. */
async function freshCards(tx: Tx, core: Core, a: AutomationRow, run: RunRow, now: Date) {
  const zone = a.timeZone ?? "UTC";
  const offset = a.boardDateOffsetDays ?? 0;
  const today = localDate(run.scheduledFor ? new Date(run.scheduledFor) : now, zone);
  const date = addDays(today, offset);
  // A card whose day came closer than N before it could be handled (filed late, or past the cap) is still handled
  // while its date has not passed; never one due before the automation existed.
  const since = addDays(localDate(new Date(a.createdAt), zone), offset);
  const cards = await dueBoardCards(tx, {
    boardId: a.conversationId as string,
    fieldKey: a.boardDateField as string,
    date,
    from: since > today ? since : today,
    limit: BOARD_DATE_SCAN_MAX,
  });
  if (cards.length === 0) return [];
  const secret = itemKeySecret(core.env.OCW_ENCRYPTION_KEY);
  const keyed = cards.map((card) => ({
    card,
    hash: externalKeyHash(secret, {
      organizationId: a.organizationId,
      automationId: a.id,
      key: `card:${card.messageId}:${card.date}`,
    }),
  }));
  const known = new Set(
    (
      await tx
        .select({ hash: automationConversations.externalKeyHash })
        .from(automationConversations)
        .where(
          and(
            eq(automationConversations.automationId, a.id),
            inArray(
              automationConversations.externalKeyHash,
              keyed.map((k) => k.hash),
            ),
          ),
        )
    ).map((r) => r.hash),
  );
  return keyed.filter((k) => !known.has(k.hash)).slice(0, BOARD_DATE_CARDS_PER_RUN);
}

/**
 * One run of a board-date automation, in the runner's fire transaction after `decideBoardDate` (module doc). Settles
 * the run `answered` itself, audited `automation.board_date_run` with ids and counts only.
 */
export async function boardDateFire(
  tx: Tx,
  deps: BoardDateDeps & { service: Pick<AutomationService, "announceRun"> },
  p: { run: RunRow; automation: AutomationRow; now: Date },
): Promise<SettledFireResult> {
  const { core } = deps;
  const { run, automation: a } = p;
  const bot = await findAgent(tx, a.agentId);
  // D-34: a personal bot's board is only its date source; nothing of its run lands in the board.
  const inBoard = a.actionKind === "agent_turn" && bot?.scope === "team";
  let items = 0;
  if (inBoard) {
    for (const { card, hash } of await freshCards(tx, core, a, run, p.now)) {
      const [row] = await tx
        .insert(automationConversations)
        .values({
          organizationId: a.organizationId,
          automationId: a.id,
          runId: run.id,
          externalKeyHash: hash,
          conversationId: a.conversationId as string,
          rootMessageId: card.messageId,
        })
        .onConflictDoNothing({
          target: [automationConversations.automationId, automationConversations.externalKeyHash],
        })
        .returning({ id: automationConversations.id });
      if (!row) continue;
      // Ids only: the item's own turn reads the card itself, as the run-as person.
      await core.jobs.sendInTx(tx, "automation.item", { organizationId: a.organizationId, itemId: row.id });
      items += 1;
    }
  } else if (a.actionKind === "reminder") {
    // D-16: one notice per due card for the person, no turn. The keyed row (already `delivered`, no job) is the dedupe
    // only: it carries no root, so the card's thread is never marked as holding outside content by a private reminder.
    const fresh = await freshCards(tx, core, a, run, p.now);
    const boardId = a.conversationId as string;
    const label =
      fresh.length === 0
        ? null
        : ((await boardDateFieldDefs(tx, [boardId])).get(boardId)?.find((f) => f.key === a.boardDateField)
            ?.label ?? null);
    const note = a.reminderNote?.trim() ?? "";
    for (const { card, hash } of fresh) {
      const [row] = await tx
        .insert(automationConversations)
        .values({
          organizationId: a.organizationId,
          automationId: a.id,
          runId: run.id,
          externalKeyHash: hash,
          conversationId: boardId,
          status: "delivered",
        })
        .onConflictDoNothing({
          target: [automationConversations.automationId, automationConversations.externalKeyHash],
        })
        .returning({ id: automationConversations.id });
      if (!row) continue;
      const line = `${card.title} · ${label ?? "Date"}: ${card.date}`;
      await writeReminderNotice(tx, core, a, {
        runId: run.id,
        dedupeKey: `run:${run.id}:card:${card.messageId}`,
        body: note === "" ? line : `${line}\n\n${note}`,
      });
      items += 1;
    }
  }
  const at = new Date().toISOString();
  const [settled] = await tx
    .update(automationRuns)
    .set({ status: "answered", deliveredAt: at, answeredAt: at, updatedAt: sql`now()` })
    .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, "queued")))
    .returning({ id: automationRuns.id });
  if (!settled) return { status: "answered" };
  // A run that went through is a success for the breaker.
  await tx.update(automations).set({ consecutiveFailures: 0 }).where(eq(automations.id, a.id));
  await core.audit.record(tx, {
    action: "automation.board_date_run",
    resourceType: "automation_run",
    resourceId: run.id,
    actorKind: run.trigger === "manual" ? "user" : "system",
    userId: a.runAsUserId,
    agentId: a.agentId,
    // Ids and counts only: never a card's title, date or field.
    metadata: { automationId: a.id, runId: run.id, trigger: run.trigger, actionKind: a.actionKind, items },
  });
  await deps.service.announceRun(tx, a, run.id);
  return { status: "answered" };
}
