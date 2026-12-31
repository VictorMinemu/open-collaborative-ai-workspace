import {
  AGENT_CARD_TITLE_MAX,
  type AgentChannelWatchReport,
  type AutomationRunWatch,
  type AutomationWatch,
  BackgroundFailureCause,
  composeNoticeTitle,
  inertMarkdown,
  inQuietHours,
  WATCH_LIMITS,
  type WatchItem,
} from "@ocw/contracts";
import {
  agents,
  agentToolCalls,
  automationRuns,
  automations,
  automationWatchItems,
  mcpServers,
  messages,
  type Tx,
} from "@ocw/db";
import { and, asc, desc, eq, gte, inArray, isNull, lt, max, min, ne } from "drizzle-orm";
import type { Core } from "../../core";
import type { PlatformCardInput } from "../../lib/chat-agent-bridge";
import { markRunAnswered } from "../agent-channel";
import { markChatTainted } from "../chat";
import type { AutomationRow, RunRow } from "./actions";
import { localDate, localDayStart, writeAutomationNotice } from "./budget";
import { externalKeyHash, itemKeySecret } from "./fan-out";
import { defuseMentions } from "./inbound-card";
import { localWallTime, storedSchedule } from "./schedule";
import { type AnchorDeps, isRefusal, privateChatFor, type RunAnchor } from "./targets";
import { isSummaryRun } from "./watch-clock";

/**
 * Watches (ADR-0157): an ordinary schedule of a personal agent that looks at its owner's sources and speaks only when it
 * matters. A watch has one chat with one standing card, the anchor of every run, so a check with nothing to say leaves
 * no trace there. Its turn only reads (`turnPolicy`), and ends with `ocw_watch_report`: the model says what it found, and
 * `report` decides what the person hears. What they already know is dropped, an alert is one message whatever it
 * lists, and what is minor, over the daily cap or in quiet hours waits for the summary.
 */

const DAY_MS = 86_400_000;
/** A watch paused for weeks does not read weeks of mail when it comes back. */
const SINCE_MAX_MS = 7 * DAY_MS;
/** The episode of an account that failed without the agent naming its service. */
const UNNAMED_SERVICE = "\u0000connection";

const SIGN_IN = "It needs you to connect it again in Settings, Connections.";
const NO_ANSWER = "I couldn't read it. I'll keep trying.";
/** Refusals that leave a service unread; the others are about the tool the agent asked for. */
const SIGN_IN_REFUSALS = ["not_connected", "needs_reconnect"];
const UNREAD_REFUSALS = [
  ...SIGN_IN_REFUSALS,
  "account_not_found",
  "account_choice_required",
  "connector_unavailable",
  "cap_reached",
];

/** The services this turn tried to read and never could, from the platform's own record of its calls. */
async function unreadServices(tx: Tx, eventId: string): Promise<{ name: string; signIn: boolean }[]> {
  const calls = await tx
    .select({
      id: agentToolCalls.sourceId,
      name: mcpServers.name,
      reason: agentToolCalls.reason,
      status: agentToolCalls.status,
    })
    .from(agentToolCalls)
    .innerJoin(mcpServers, eq(mcpServers.id, agentToolCalls.sourceId))
    .where(and(eq(agentToolCalls.eventId, eventId), eq(agentToolCalls.sourceKind, "mcp")))
    .orderBy(asc(agentToolCalls.createdAt), asc(agentToolCalls.id));
  const read = new Set(calls.filter((c) => c.status === "ok").map((c) => c.id));
  const failed = new Map<string, { name: string; signIn: boolean }>();
  for (const c of calls) {
    if (!c.id || read.has(c.id)) continue;
    const refused = c.reason !== null && UNREAD_REFUSALS.includes(c.reason);
    if (!refused && c.status !== "error" && c.status !== "blocked") continue;
    const signIn = c.status === "blocked" || (c.reason !== null && SIGN_IN_REFUSALS.includes(c.reason));
    failed.set(c.id, { name: c.name, signIn: signIn || !!failed.get(c.id)?.signIn });
  }
  return [...failed.values()];
}

/** The watch's chat and its standing card, posted by the first run and again if its owner deleted it. */
export async function watchAnchor(
  tx: Tx,
  deps: AnchorDeps,
  a: AutomationRow,
  run: Pick<RunRow, "id">,
): Promise<RunAnchor> {
  const conversationId = await privateChatFor(tx, deps, a, { key: `watch:${a.id}`, tainted: false });
  const anchor = (messageId: string): RunAnchor => ({
    anchorMessageId: messageId,
    conversationId,
    threadRootId: messageId,
    delivery: "dm",
    boardCardMessageId: null,
  });
  if (a.runLogMessageId) {
    const [live] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, a.runLogMessageId),
          eq(messages.conversationId, conversationId),
          isNull(messages.deletedAt),
        ),
      )
      .limit(1);
    if (live) return anchor(live.id);
  }
  const summary = `Alerts and summaries of “${a.name}” arrive in this chat.`;
  const posted = await deps.core.chatAgent.postAgentMessageIn(tx, {
    agentId: a.agentId,
    conversationId,
    threadRootId: null,
    body: summary,
    idempotencyKey: `watchlog:${run.id}`,
    onBehalfOfUserId: a.runAsUserId,
    origin: { kind: "automation", refId: a.id, turnEventId: null },
    cardPlatformOwned: true,
    card: {
      kind: "automation",
      title: a.name.slice(0, AGENT_CARD_TITLE_MAX),
      summary,
      status: "info",
      statusLabel: "Watching",
      fields: [],
      actions: [{ kind: "open", label: "Open automation", target: `/bots/automations?edit=${a.id}` }],
    } satisfies PlatformCardInput,
  });
  await tx.update(automations).set({ runLogMessageId: posted.messageId }).where(eq(automations.id, a.id));
  return anchor(posted.messageId);
}

/** Alerts told since the watch's local midnight: messages, not items. A summary is not an interruption. */
async function alertsToday(tx: Tx, a: AutomationRow, now: Date): Promise<number> {
  const since = localDayStart(now, a.timeZone ?? "UTC").toISOString();
  return tx.$count(
    automationWatchItems,
    and(
      eq(automationWatchItems.automationId, a.id),
      eq(automationWatchItems.kind, "alert"),
      gte(automationWatchItems.toldAt, since),
    ),
  );
}

const instant = (v: string | null) => (v === null ? null : new Date(v));

/** What one run of a watch is told: whether it writes the summary, since when to look, and the alerts left. */
export async function watchFacts(
  tx: Tx,
  a: AutomationRow,
  watch: AutomationWatch,
  run: Pick<RunRow, "id" | "scheduledFor">,
  now: Date,
): Promise<AutomationRunWatch> {
  const summary = isSummaryRun(storedSchedule(a), watch, instant(run.scheduledFor));
  // A summary goes back to the last summary, whatever its time was then; a check, to whatever looked last.
  const [last] = summary
    ? await tx
        .select({ at: max(automationWatchItems.createdAt) })
        .from(automationWatchItems)
        .where(and(eq(automationWatchItems.automationId, a.id), eq(automationWatchItems.kind, "summary")))
    : await tx
        .select({ at: max(automationRuns.createdAt) })
        .from(automationRuns)
        .where(and(eq(automationRuns.automationId, a.id), eq(automationRuns.status, "answered")));
  // While an account was down nobody read it: the first check after the repair goes back to before it failed.
  const [down] = await tx
    .select({ at: min(automationWatchItems.createdAt) })
    .from(automationWatchItems)
    .where(and(eq(automationWatchItems.automationId, a.id), eq(automationWatchItems.kind, "service")));
  const [worked] = down?.at
    ? await tx
        .select({ createdAt: automationRuns.createdAt })
        .from(automationRuns)
        .where(
          and(
            eq(automationRuns.automationId, a.id),
            eq(automationRuns.status, "answered"),
            lt(automationRuns.createdAt, down.at),
          ),
        )
        .orderBy(desc(automationRuns.createdAt))
        .limit(1)
    : [];
  const day = now.getTime() - DAY_MS;
  const looked = last?.at ? new Date(last.at).getTime() : day;
  const beforeDown = !down?.at
    ? looked
    : worked
      ? new Date(worked.createdAt).getTime()
      : new Date(down.at).getTime() - DAY_MS;
  const since = Math.max(Math.min(looked, beforeDown), now.getTime() - SINCE_MAX_MS);
  return {
    kind: summary ? "summary" : "check",
    since: new Date(since).toISOString(),
    alertsLeft: Math.max(0, watch.alertsPerDay - (await alertsToday(tx, a, now))),
    summary: watch.summaryAt !== null,
  };
}

/** Everything the watch told or holds. Its owner's transaction (the rows are private to them). */
export async function forgetWatch(tx: Tx, automationId: string): Promise<void> {
  await tx.delete(automationWatchItems).where(eq(automationWatchItems.automationId, automationId));
}

export interface WatchReportInput {
  /** `cellAuditBase(cell)`: the client kind and session of the cell's audit rows. */
  auditBase: { clientKind: string; sessionId: string };
  turn: { eventId: string; agentId: string; conversationId: string };
  runId: string;
  report: Pick<AgentChannelWatchReport, "items" | "summary" | "unavailable">;
}

export interface AutomationWatches {
  /**
   * Settles one watch run with what it found, in its owner's transaction and under the run's and the automation's locks.
   * Null when the run already ended (reported, or swept as unanswered).
   */
  report(
    tx: Tx,
    p: WatchReportInput,
    now?: Date,
  ): Promise<{ told: number; held: number; known: number } | null>;
  /** True when `err`, thrown by `report`, is chat's refusal of the post. */
  isPostRefusal(err: unknown): boolean;
}

interface Line {
  title: string;
  reason: string;
}

/** Model and mail text as inert Markdown that mentions nobody. */
const inert = (s: string) => inertMarkdown(defuseMentions(s));

/** The message: the overview, then one line per item. */
export function watchMessage(summary: string | null, lines: readonly Line[]): string {
  const list = lines.map((l) => `- **${inert(l.title)}**: ${inert(l.reason)}`).join("\n");
  return [summary ? inert(summary) : "", list].filter((s) => s !== "").join("\n\n");
}

/** The notice: counts only. What the mail said stays in the private chat it opens. */
export function watchNotice(n: { summary: boolean; items: number; services: number }): string {
  const count = (k: number, one: string, many: string) => (k === 0 ? "" : k === 1 ? one : `${k} ${many}`);
  return [
    n.summary ? "Your summary is ready." : count(n.items, "1 new alert.", "new alerts."),
    count(n.services, "1 service could not be read.", "services could not be read."),
  ]
    .filter((x) => x !== "")
    .join(" ");
}

export function createAutomationWatches(core: Core): AutomationWatches {
  const secret = itemKeySecret(core.env.OCW_ENCRYPTION_KEY);
  return {
    isPostRefusal: isRefusal,

    async report(tx, { auditBase, turn, runId, report }, now = new Date()) {
      const [run] = await tx.select().from(automationRuns).where(eq(automationRuns.id, runId)).limit(1);
      if (run?.status !== "delivered") return null;
      const [a] = await tx.select().from(automations).where(eq(automations.id, run.automationId)).limit(1);
      const watch = a?.watch;
      if (!a || !watch) return null;
      const hash = (key: string) =>
        externalKeyHash(secret, { organizationId: a.organizationId, automationId: a.id, key });
      const mine = (kind: "item" | "service") =>
        and(eq(automationWatchItems.automationId, a.id), eq(automationWatchItems.kind, kind));
      const toldNow = { toldRunId: run.id, toldAt: now.toISOString(), heldTitle: null, heldReason: null };
      const row = (kind: (typeof automationWatchItems.$inferSelect)["kind"], keyHash: string) => ({
        organizationId: a.organizationId,
        userId: a.runAsUserId,
        agentId: a.agentId,
        automationId: a.id,
        kind,
        keyHash,
      });

      const summary = isSummaryRun(storedSchedule(a), watch, instant(run.scheduledFor));
      const manual = run.trigger === "manual";
      const quiet =
        !summary && !manual && inQuietHours(watch.quiet, localWallTime(now, a.timeZone ?? "UTC").slice(11));
      const capped = !summary && !manual && (await alertsToday(tx, a, now)) >= watch.alertsPerDay;
      // After its last run nothing would carry what waits, so that run tells it all.
      const last = a.endedAt !== null;
      // Paused while it was looking: its owner asked for silence, so what it found waits.
      const mute = a.status !== "active" || (quiet && !last);

      const found = new Map(report.items.map((i) => [hash(i.key), i]));
      const statusOf = (i: WatchItem) => (i.status ? hash(`status:${i.status.toLowerCase()}`) : null);
      const stored = found.size
        ? await tx
            .select({
              keyHash: automationWatchItems.keyHash,
              statusHash: automationWatchItems.statusHash,
              toldAt: automationWatchItems.toldAt,
            })
            .from(automationWatchItems)
            .where(and(mine("item"), inArray(automationWatchItems.keyHash, [...found.keys()])))
        : [];
      // Told, and still as it was: an order told as due on Friday is news again once it is cancelled.
      const before = new Map(stored.map((r) => [r.keyHash, r]));
      const known = new Set(
        [...found].flatMap(([key, i]) => {
          const [was, status] = [before.get(key), statusOf(i)];
          return was?.toldAt && (!status || status === was.statusHash) ? [key] : [];
        }),
      );
      const fresh = [...found].filter(([key]) => !known.has(key));
      // Without a summary nothing else would ever carry a minor item, so it is told like the rest.
      const all = summary || last || watch.summaryAt === null;
      const alerts = fresh.filter(([, i]) => all || manual || i.urgent);
      const speaks = !mute && (!capped || last);
      const telling = new Map(speaks ? alerts.slice(0, WATCH_LIMITS.linesPerMessage) : []);

      // Waiting items leave with the summary or, when there is none, with the next alert the cap allows.
      const waiting =
        speaks && all
          ? (
              await tx
                .select()
                .from(automationWatchItems)
                .where(and(mine("item"), isNull(automationWatchItems.toldAt)))
                .orderBy(asc(automationWatchItems.createdAt), asc(automationWatchItems.id))
                .limit(WATCH_LIMITS.linesPerMessage)
            )
              .filter((r) => !telling.has(r.keyHash))
              .slice(0, WATCH_LIMITS.linesPerMessage - telling.size)
          : [];
      const lines: Line[] = [
        ...telling.values(),
        ...waiting.map((r) => ({ title: r.heldTitle ?? "", reason: r.heldReason ?? "" })),
      ];

      let held = 0;
      for (const [key, item] of fresh) {
        const told = telling.has(key);
        if (!told) held += 1;
        const state = {
          statusHash: statusOf(item) ?? before.get(key)?.statusHash ?? null,
          ...(told
            ? toldNow
            : { toldRunId: null, toldAt: null, heldTitle: item.title, heldReason: item.reason }),
        };
        await tx
          .insert(automationWatchItems)
          .values({ ...row("item", key), ...state })
          .onConflictDoUpdate({
            target: [
              automationWatchItems.automationId,
              automationWatchItems.kind,
              automationWatchItems.keyHash,
            ],
            set: state,
          });
      }
      if (waiting.length > 0)
        await tx
          .update(automationWatchItems)
          .set(toldNow)
          .where(
            inArray(
              automationWatchItems.id,
              waiting.map((r) => r.id),
            ),
          );

      const services = await episode();
      // What the next runs count: the alerts of the day, and when the last summary looked.
      const told = summary ? "summary" : lines.length > 0 ? "alert" : null;
      if (told)
        await tx
          .insert(automationWatchItems)
          .values({ ...row(told, hash(run.id)), ...toldNow, createdAt: run.createdAt });
      const overview = summary && speaks ? (report.summary ?? null) : null;
      const said = [...lines, ...services];
      if (overview || said.length > 0) {
        await core.chatAgent.postAgentMessageIn(tx, {
          agentId: a.agentId,
          conversationId: turn.conversationId,
          threadRootId: null,
          body: watchMessage(overview, said),
          idempotencyKey: `watch:${run.id}`,
          onBehalfOfUserId: a.runAsUserId,
          origin: { kind: "automation", refId: a.id, turnEventId: turn.eventId },
        });
        // What it tells was written from what it read (ADR-0039 § 7 does the same for a run log).
        await markChatTainted(tx, turn.conversationId);
        const [agent] = await tx
          .select({ name: agents.name })
          .from(agents)
          .where(eq(agents.id, a.agentId))
          .limit(1);
        await core.notices?.write(tx, {
          userId: a.runAsUserId,
          kind: "agent.notice",
          agentId: a.agentId,
          sourceRef: { type: "automation_run", id: run.id },
          title: composeNoticeTitle("agent.notice", { agent: agent?.name ?? "Your agent" }),
          body: watchNotice({ summary, items: lines.length, services: services.length }),
          link: { kind: "conversation", conversationId: turn.conversationId },
          dedupeKey: `watch:${run.id}`,
        });
      }

      // A lost account was told above and must not fail the run: the other sources worked.
      await tx
        .update(automationRuns)
        .set({ reason: overview || said.length > 0 ? null : "nothing_new" })
        .where(eq(automationRuns.id, run.id));
      await markRunAnswered(tx, { core }, run.id);
      await tx
        .delete(automationWatchItems)
        .where(
          and(
            eq(automationWatchItems.automationId, a.id),
            ne(automationWatchItems.kind, "service"),
            lt(
              automationWatchItems.toldAt,
              new Date(now.getTime() - WATCH_LIMITS.memoryDays * DAY_MS).toISOString(),
            ),
          ),
        );
      const out = { told: lines.length, held, known: known.size };
      // Counts only: never a key, a title, a reason or a service.
      await core.audit.record(tx, {
        ...auditBase,
        action: "automation.watch_reported",
        resourceType: "automation_run",
        resourceId: run.id,
        actorKind: "agent",
        actorId: turn.agentId,
        agentId: turn.agentId,
        userId: a.runAsUserId,
        metadata: {
          automationId: a.id,
          runId: run.id,
          eventId: turn.eventId,
          kind: summary ? "summary" : "check",
          ...out,
          services: services.length,
        },
      });
      return out;

      /**
       * The services to tell about: each once, from when it stops working until a check where everything worked. Closing
       * them together keeps a service the agent names in two ways from being told on every check. One that fails while
       * the watch must stay silent is kept, and told by the next check that finds it failing.
       */
      async function episode(): Promise<Line[]> {
        if (!a || !run) return [];
        const blocked = BackgroundFailureCause.safeParse(run.reason).success;
        const lost = new Map<string, Line & { blip: boolean }>();
        const unread = await unreadServices(tx, turn.eventId);
        for (const u of report.unavailable) {
          // "your Gmail" is the Gmail the platform saw fail.
          const seen = unread.find((s) => {
            const [x, y] = [s.name.toLowerCase(), u.service.toLowerCase()];
            return x.includes(y) || y.includes(x);
          });
          const service = seen?.name ?? u.service;
          lost.set(hash(service.toLowerCase()), { title: service, reason: u.fix, blip: false });
        }
        for (const s of unread) {
          const key = hash(s.name.toLowerCase());
          if (lost.has(key)) continue;
          // A read that fails once may work in an hour. A summary has no check soon after it.
          lost.set(key, {
            title: s.name,
            reason: s.signIn ? SIGN_IN : NO_ANSWER,
            blip: !s.signIn && !summary,
          });
        }
        if (lost.size === 0 && !blocked) {
          await tx.delete(automationWatchItems).where(mine("service"));
          return [];
        }
        const open = new Map(
          (
            await tx
              .select({ keyHash: automationWatchItems.keyHash, toldAt: automationWatchItems.toldAt })
              .from(automationWatchItems)
              .where(mine("service"))
          ).map((r) => [r.keyHash, r.toldAt]),
        );
        // `createdAt` is this run's: the first check after the repair looks from the one before it (`watchFacts`).
        const lose = (key: string) => ({ ...row("service", key), createdAt: run.createdAt });
        // An account failed and nobody knows which: the platform's own notice opens the way to repair it.
        const unnamed = hash(UNNAMED_SERVICE);
        if (lost.size === 0 && ![...open.values()].some((at) => at !== null))
          lost.set(unnamed, { title: "A service", reason: SIGN_IN, blip: false });
        const out: Line[] = [];
        for (const [key, s] of lost) {
          if (open.get(key)) continue;
          const tell = !mute && (open.has(key) || !s.blip);
          const state = tell
            ? toldNow
            : {
                toldRunId: null,
                toldAt: null,
                heldTitle: s.title.slice(0, WATCH_LIMITS.titleMax),
                heldReason: s.reason,
              };
          await tx
            .insert(automationWatchItems)
            .values({ ...lose(key), ...state })
            .onConflictDoUpdate({
              target: [
                automationWatchItems.automationId,
                automationWatchItems.kind,
                automationWatchItems.keyHash,
              ],
              set: state,
            });
          if (tell && key !== unnamed) out.push({ title: s.title, reason: s.reason });
          if (tell && key === unnamed)
            await writeAutomationNotice(tx, core, a, {
              kind: "automation.run_failed",
              dedupeKey: `automation:${a.id}:service:${localDate(now, a.timeZone ?? "UTC")}`,
              runId: run.id,
            });
        }
        return out;
      }
    },
  };
}
