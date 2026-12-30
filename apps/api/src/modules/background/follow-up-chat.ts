import { randomUUID } from "node:crypto";
import { FollowUpTerms, type SettingsChange } from "@ocw/contracts";
import { followUps as F, followUpRevisions as R, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, ne } from "drizzle-orm";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { distinctNames, type SettingsAreaHandler, type SettingsFact } from "../agent-settings";
import { localWallTime } from "../automation";
import { noticePreferences } from "../notice";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { confirmFollowUp } from "./follow-up-decisions";
import { followUpView } from "./follow-up-views";
import { type Agreement, createFollowUp, followOwner, ongoing, reviseFollowUp } from "./follow-ups";

/**
 * ADR-0184: follow-ups kept by talking (area `follow_ups` of `ocw_settings`). The same functions as their page, as the
 * person who asks: draft and confirmation in one, a new day as a revision, and the page's own ways to end one. Only a
 * day is followed from here and only rules check it, so nothing the chat starts can use a model or read a source.
 */

const LISTED = 50;
const STATES: Readonly<Record<Agreement["status"], string>> = {
  draft: "draft",
  active: "open",
  ready: "due",
  paused: "paused",
  closed: "finished",
  stopped: "stopped",
};
/** Without the name of a card or a feed: other people write those. */
const FOLLOWS = {
  date: "a day",
  board: "a board card",
  mail: "a mail feed",
  webhook: "a web feed",
} as const;
const DAY = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeZone: "UTC" });

const open = ({ status }: Agreement) => status === "active" || status === "ready" || status === "paused";
const dayOf = ({ source }: FollowUpTerms) => (source.kind === "date" ? source.date : null);
const gone = () => notFound("It is not one of their open follow-ups. Read them again", "follow_up_gone");

export function followUpsArea(deps: BackgroundDeps): SettingsAreaHandler {
  const nowOf = (tx: Tx) => {
    const { organizationId, userId = null } = tenantOf(tx);
    return backgroundNow(deps.core, { organizationId, userId });
  };

  /** Every follow-up they confirmed with this agent, newest first. A draft waits for its review on the page. */
  async function agreements(tx: Tx, agentId: string) {
    const { actor } = await followOwner(tx, deps, agentId);
    const found = await tx
      .select({ row: F, terms: R.terms })
      .from(F)
      .innerJoin(R, and(eq(R.followUpId, F.id), eq(R.revision, F.revision)))
      .where(and(eq(F.userId, actor.userId), eq(F.agentId, agentId), ne(F.status, "draft")))
      .orderBy(desc(F.id));
    return found.map(({ row, terms }) => ({ row, terms: FollowUpTerms.parse(terms) }));
  }

  async function find(tx: Tx, agentId: string, id: string) {
    const found = (await agreements(tx, agentId)).find(({ row }) => row.id === id && open(row));
    if (!found) throw gone();
    return found;
  }

  /** Its first check is a day after it starts, so today would never reach them. */
  function ahead(date: string, timeZone: string, now: Date): void {
    if (date <= localWallTime(now, timeZone).slice(0, 10))
      throw badRequest(
        "A follow-up comes back tomorrow at the earliest. For today set a reminder",
        "date_too_soon",
      );
  }

  /** What the page does in two steps, after the review the person made in the chat. */
  async function confirm(tx: Tx, id: string, now: Date): Promise<void> {
    const { version: expectedVersion, actionHash } = await followUpView(tx, deps, id, now);
    await confirmFollowUp(
      tx,
      deps,
      id,
      { action: "confirm", requestId: randomUUID(), expectedVersion, actionHash },
      now,
    );
  }

  const remind = (reminderDays: number | null): Pick<FollowUpTerms, "reminderDays" | "actions"> => ({
    reminderDays,
    actions: ["read", "compare", "record", ...(reminderDays ? (["remind"] as const) : [])],
  });

  async function applyOne(tx: Tx, userId: string, agentId: string, change: SettingsChange): Promise<void> {
    const now = nowOf(tx);
    switch (change.op) {
      case "follow_ups.create": {
        const { what, date, remindEveryDays = null } = change.values;
        const timeZone = change.values.timeZone ?? (await noticePreferences(tx, userId)).timeZone;
        if (!timeZone)
          throw badRequest(
            "Their time zone is not known. Ask where they are and pass timeZone",
            "time_zone_needed",
          );
        ahead(date, timeZone, now);
        const terms: FollowUpTerms = {
          objective: what,
          source: { kind: "date", date },
          timeZone,
          reviewDays: 1,
          criteria: [{ id: randomUUID(), label: "Its day has come", test: "date_reached" }],
          requiresApproval: ["close", "external_action"],
          assessment: "deterministic",
          ...remind(remindEveryDays),
        };
        await confirm(tx, await createFollowUp(tx, deps, agentId, { terms, requestId: randomUUID() }), now);
        return;
      }
      case "follow_ups.change": {
        const { row, terms } = await find(tx, agentId, change.id);
        const {
          what = terms.objective,
          date = dayOf(terms),
          remindEveryDays = terms.reminderDays,
        } = change.values;
        // Confirming again would accept a source or a model they can only review there.
        if (terms.source.kind !== "date" || terms.assessment !== "deterministic" || !date)
          throw conflict(
            "This one follows a card or a feed, or a model checks it. It is changed on the Follow-ups page",
            "follow_up_on_page",
          );
        if (what === terms.objective && date === dayOf(terms) && remindEveryDays === terms.reminderDays)
          return;
        if (change.values.date !== undefined) ahead(date, terms.timeZone, now);
        const next = {
          ...terms,
          objective: what,
          source: { kind: "date" as const, date },
          ...remind(remindEveryDays),
        };
        const { version: expectedVersion } = row;
        await reviseFollowUp(
          tx,
          deps,
          row.id,
          { terms: next, requestId: randomUUID(), expectedVersion },
          now,
        );
        await confirm(tx, row.id, now);
        return;
      }
      case "follow_ups.finish": {
        const { row } = await find(tx, agentId, change.id);
        const { criteria } = await followUpView(tx, deps, row.id, now);
        // It closes only with its evidence. Before that their word ends it, and the record says that it stopped.
        const proved = ongoing(row) && criteria.every((c) => c.outcome === "met");
        await confirmFollowUp(
          tx,
          deps,
          row.id,
          { action: proved ? "close" : "stop", requestId: randomUUID(), expectedVersion: row.version },
          now,
        );
        return;
      }
      default:
        throw badRequest("Not a follow-up", "not_allowed");
    }
  }

  return {
    async read(tx, _userId, search, agentId): ReturnType<SettingsAreaHandler["read"]> {
      const all = await agreements(tx, agentId).catch((err: unknown) => {
        if (err instanceof HttpError && err.statusCode === 404) return null;
        throw err;
      });
      if (!all)
        return { canChange: false, askInstead: [], current: {}, missing: ["Follow-ups are off for them"] };
      const part = search?.toLowerCase();
      const found = all.filter(
        ({ row, terms }) => open(row) && (!part || terms.objective.toLowerCase().includes(part)),
      );
      return {
        canChange: true,
        askInstead: [],
        current: {
          followUps: found.slice(0, LISTED).map(({ row, terms }) => ({
            id: row.id,
            what: terms.objective,
            state: STATES[row.status],
            follows: FOLLOWS[terms.source.kind],
            date: dayOf(terms),
            remindEveryDays: terms.reminderDays,
            nextLook: row.nextReviewAt && new Date(row.nextReviewAt).toISOString(),
          })),
          /** The rest are found with search. */
          more: Math.max(0, found.length - LISTED),
        },
        missing: [],
      };
    },
    // The ended ones too, so that finishing one reads as what became of it.
    async facts(tx, _userId, agentId) {
      const all = await agreements(tx, agentId);
      const names = distinctNames(all.map(({ row, terms }) => ({ id: row.id, name: terms.objective })));
      return all.map(({ row, terms }): SettingsFact => {
        const date = dayOf(terms);
        const { reminderDays } = terms;
        return {
          key: row.id,
          label: names.get(row.id) ?? terms.objective,
          parts: [
            ["Name", terms.objective],
            ["Comes back to you", date ? DAY.format(new Date(date)) : `with ${FOLLOWS[terms.source.kind]}`],
            [
              "Reminders",
              reminderDays ? (reminderDays === 1 ? "every day" : `every ${reminderDays} days`) : "",
            ],
            ["State", STATES[row.status]],
          ],
        };
      });
    },
    async apply(tx, userId, changes, agentId) {
      for (const change of changes) await applyOne(tx, userId, agentId, change);
    },
    // The agent reads it again on another day, as words of the person it works for.
    keeps(changes) {
      const words = changes.flatMap((c) =>
        c.op === "follow_ups.create" || c.op === "follow_ups.change" ? (c.values.what ?? []) : [],
      );
      return words.length ? words.join("\n") : null;
    },
  };
}
