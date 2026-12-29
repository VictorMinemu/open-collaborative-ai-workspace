"use client";

import {
  type AgentColor,
  type AgentList,
  agentColorOf,
  modelRefusalText,
  type Notice,
  type NoticeTab,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlarmClock,
  Ban,
  BotMessageSquare,
  Check,
  CircleCheck,
  Eye,
  FolderClock,
  ListChecks,
  type LucideIcon,
  Newspaper,
  Plug,
  Puzzle,
  ShieldAlert,
  Target,
  Undo2,
  UserRound,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { type ComponentProps, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { useMinuteClock } from "@/components/chat/views/all-view";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/use-media-query";
import { usePersonalAgents } from "@/lib/agent-queries";
import { botKeys } from "@/lib/bots-queries";
import { useChannels } from "@/lib/chat-queries";
import { type ClockFormat, clockFormat } from "@/lib/clock";
import { noticeHref, useNoticeZone, useUpdateNotice } from "@/lib/notice-queries";
import { safeRecoveryRow } from "@/lib/notice-recovery";
import { type SkillOfferView, useDecideSkillOffer, useSkillOffer } from "@/lib/skill-surface-queries";
import { cn } from "@/lib/utils";
import { AgentColorDot } from "../agent-color-dot";
import { noticeTime, untilText } from "../time";
import { NoticeRowMenu, WIDE_ROW_QUERY } from "./notice-row-menu";
import { RecoveryAction } from "./recovery-action";
import { SnoozeMenu } from "./snooze-menu";

export { untilText };

/** The security system kinds: an amber shield, never muted (UI-SPEC § 6.2, § 6.4). */
const SECURITY_KINDS: ReadonlySet<Notice["kind"]> = new Set([
  "system.account_needs_sign_in",
  "system.setup_token_expiring",
]);

/**
 * Kinds whose body is shown (D-25): an agent's note, a reminder's note and the daily summary's lines; 07.26 (UI-SPEC
 * § 7.6): a proposal's note, a rejection's reason and the paused interview's sentence, all plain text.
 */
const BODY_KINDS: ReadonlySet<Notice["kind"]> = new Set([
  "work_session.scratch_expiring",
  "agent.notice",
  "automation.model_refused",
  "reminder",
  "digest.daily",
  "connector.proposed",
  "connector.rejected",
  "onboarding.paused",
  // 07.27 (UI-SPEC § 4.2): an offer shows the skill's description, plain text.
  "skill.offered",
]);

/** The connector proposal kinds (07.26 UI-SPEC § 7.6): one Plug tile. */
const CONNECTOR_KINDS: ReadonlySet<Notice["kind"]> = new Set([
  "connector.proposed",
  "connector.approved",
  "connector.rejected",
  "connector.expired",
]);

/** The skill kinds (07.27 UI-SPEC § 4.2, § 6.5): one Puzzle tile. */
const SKILL_KINDS: ReadonlySet<Notice["kind"]> = new Set([
  "skill.offered",
  "skill.required",
  "skill.review_requested",
  "skill.review_decided",
]);

/** The tile icon of a notice that is not an agent's own (UI-SPEC § 6.2 "Source icon"). */
function sourceIcon(n: Pick<Notice, "kind" | "source">): { icon: LucideIcon; name: string } {
  if (n.kind === "work_session.scratch_expiring") return { icon: FolderClock, name: "temporary-folder" };
  if (SECURITY_KINDS.has(n.kind)) return { icon: ShieldAlert, name: "security" };
  if (n.kind === "system.agent_chat_opened") return { icon: BotMessageSquare, name: "chat-opened" };
  if (n.kind === "digest.daily") return { icon: Newspaper, name: "summary" };
  if (CONNECTOR_KINDS.has(n.kind)) return { icon: Plug, name: "connector" };
  if (SKILL_KINDS.has(n.kind)) return { icon: Puzzle, name: "skill" };
  if (n.kind === "onboarding.paused") return { icon: UserRound, name: "interview" };
  switch (n.source) {
    case "automation":
      return { icon: Workflow, name: "automation" };
    case "task":
      return { icon: Target, name: "task" };
    case "reminder":
      return { icon: AlarmClock, name: "reminder" };
    case "follow_up":
      return { icon: ListChecks, name: "follow-up" };
    default:
      return { icon: BotMessageSquare, name: "system" };
  }
}

/**
 * The source line (UI-SPEC § 6.2): "{Agent}" for an agent's note; "{Agent} · Automation" / "{Agent} · Task" (the
 * agent's name only when it is known, else the source alone); "Reminder", "System", "Daily summary".
 */
export function noticeSourceLine(n: Pick<Notice, "kind" | "source">, agentName: string | null): string {
  const by = (what: string) => (agentName ? `${agentName} · ${what}` : what);
  switch (n.source) {
    case "agent":
      return agentName ?? "Your agent";
    case "automation":
      return by("Automation");
    case "task":
      return by("Task");
    case "reminder":
      return "Reminder";
    case "follow_up":
      return "Follow-up";
    default:
      return n.kind === "digest.daily" ? "Daily summary" : "System";
  }
}

/** The agent behind a notice, by id: one of the person's own agents, else a bot the page already knows. */
function useNoticeAgent(agentId: string | null): { name: string; color: AgentColor } | null {
  const personal = usePersonalAgents();
  const qc = useQueryClient();
  if (!agentId) return null;
  const mine = personal.data?.bots.find((b) => b.id === agentId);
  if (mine) return { name: mine.name, color: mine.color };
  const known = qc.getQueryData<AgentList>(botKeys.agents)?.agents.find((a) => a.id === agentId);
  return known ? { name: known.name, color: agentColorOf(known) } : null;
}

/** Whether a conversation is one of the person's channels (a task's link may be a channel or a direct chat). */
function useIsChannel(): (conversationId: string) => boolean {
  const channels = useChannels().data?.channels;
  return useMemo(() => {
    const ids = new Set(channels?.map((c) => c.id) ?? []);
    return (id: string) => ids.has(id);
  }, [channels]);
}

const fullFormats = new Map<string, ClockFormat>();

/** "Thu 10 Dec 2026, 12:42" in the zone: the time's tooltip. */
function fullTime(instant: Date, timeZone: string): string {
  let f = fullFormats.get(timeZone);
  if (!f) {
    f = clockFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    });
    fullFormats.set(timeZone, f);
  }
  return f.format(instant);
}

/**
 * Before a row leaves its tab: when focus is inside it, move focus to the next row's focus target (its title link, else
 * its main action), else the previous row's, else the selected tab (UI-SPEC Interaction Contract § Notices).
 */
function focusAfterLeave(article: HTMLElement | null): void {
  if (!article?.contains(document.activeElement)) return;
  const li = article.closest("li");
  const pick = (el: Element | null | undefined) =>
    el?.querySelector<HTMLElement>("[data-notice-focus]") ?? null;
  const target =
    pick(li?.nextElementSibling) ??
    pick(li?.previousElementSibling) ??
    document.querySelector<HTMLElement>('[data-testid="notices-tabs"] [aria-selected="true"]');
  target?.focus();
}

/**
 * Desktop row actions other than the main one appear on hover, focus within the row, or while their menu is open
 * (UI-SPEC § 6.2); below 1024 the row's actions are always shown.
 */
const REVEAL =
  "lg:opacity-0 lg:focus-visible:opacity-100 lg:group-focus-within/notice:opacity-100 lg:group-hover/notice:opacity-100 lg:data-popup-open:opacity-100";

/** An icon action with its tooltip on desktop (the accessible name says the notice it acts on). */
function IconAction({
  tip,
  children,
  ...props
}: { tip: string; children: ReactNode } & ComponentProps<typeof Button>) {
  return (
    <Tooltip content={tip}>
      <Button variant="ghost" size="icon-sm" {...props}>
        {children}
      </Button>
    </Tooltip>
  );
}

/** The skill a `skill.offered` notice offers (its link, by id only), else null. */
function offeredSkillId(n: Notice): string | null {
  return n.kind === "skill.offered" && n.link?.kind === "skill" ? n.link.skillId : null;
}

const OFFER_ACT = "max-lg:h-11 max-lg:w-full";

/**
 * 07.27-35 (D-18, UI-SPEC § 4.2, U-19): a `skill.offered` row's acts, from the viewer's own offer (`useSkillOffer`, the
 * skill page's per-viewer answer): Install, Reject and View while it waits; what happened once it was acted on (here or
 * elsewhere); "No longer shared with you." when the skill is gone. Nothing is offered while the offer is read. Install
 * and Reject are one server call each and move the notice to Done (`useDecideSkillOffer`). From 1024 the acts sit in a
 * row (Install, Reject, View); below it they stack full width at 44 px (Install, View, Reject), DOM order as seen.
 */
function SkillOfferActs({
  notice,
  skillId,
  offer,
  wide,
}: {
  notice: Notice;
  skillId: string;
  offer: SkillOfferView | undefined;
  wide: boolean;
}) {
  const decide = useDecideSkillOffer();
  if (!offer) return null;
  if (offer.state !== "pending") {
    const Icon = offer.state === "installed" ? CircleCheck : Ban;
    const words =
      offer.state === "installed"
        ? "Installed"
        : offer.state === "rejected"
          ? "Rejected"
          : "No longer shared with you.";
    return (
      <p
        data-testid="notice-offer-state"
        data-offer={offer.state}
        className="relative z-10 flex items-center gap-1.5 text-[12px] text-muted-foreground"
      >
        {offer.state === "unshared" ? null : <Icon aria-hidden className="size-3.5" />}
        {words}
      </p>
    );
  }
  const title = offer.title ?? "the skill";
  const pressed = decide.isPending ? decide.variables?.outcome : null;
  const act = (outcome: "install" | "reject") => decide.mutate({ skillId, outcome, title, notice });
  const install = (
    <Button
      size="sm"
      data-testid="notice-offer-install"
      aria-label={`Install ${title}`}
      className={OFFER_ACT}
      disabled={decide.isPending}
      aria-busy={pressed === "install" || undefined}
      onClick={() => act("install")}
    >
      Install
    </Button>
  );
  const reject = (
    <Button
      size="sm"
      variant="ghost"
      data-testid="notice-offer-reject"
      aria-label={`Reject ${title}`}
      className={OFFER_ACT}
      disabled={decide.isPending}
      aria-busy={pressed === "reject" || undefined}
      onClick={() => act("reject")}
    >
      Reject
    </Button>
  );
  const view = (
    <Link
      href={`/skills/${encodeURIComponent(skillId)}`}
      data-testid="notice-offer-view"
      className={cn(buttonVariants({ variant: "outline", size: "sm" }), OFFER_ACT)}
    >
      View
    </Link>
  );
  return (
    <div
      data-testid="notice-offer-actions"
      className={cn("relative z-10 mt-1.5", wide ? "flex flex-wrap items-center gap-2" : "grid gap-2")}
    >
      {install}
      {wide ? reject : view}
      {wide ? view : reject}
    </div>
  );
}

/**
 * One notice (07.24 D-05, D-07, D-25; UI-SPEC § 6.2). Unseen notices in Open have a dot (read as "(new)") and a 600
 * title; seen ones are dimmed. The title is a link when the notice leads somewhere (in-app paths from ids only); the
 * whole text area follows it and following it marks the notice seen. The body (agents, reminders and the daily summary
 * only) is plain text, never Markdown or HTML, clamped to two lines with Show more. The time is the person's. Actions
 * by tab, from 1024: Open — Mark as seen (unseen only), Snooze, Done, More; Snoozed — Unsnooze, Snooze, Done, More;
 * Done — Move back to Open. Below 1024 the row keeps Done and More (44 × 44, plus Unsnooze on Snoozed rows) and More
 * holds Open, Mark as seen / Mark as new and Snooze… (`NoticeRowMenu`, which also holds Mute everywhere). Each is
 * optimistic (`useUpdateNotice`, `useSnoozeNotice`).
 */
export function NoticeRow({
  notice: stored,
  tab,
  checking = false,
}: {
  notice: Notice;
  tab: NoticeTab;
  checking?: boolean;
}) {
  const notice =
    stored.recovery === undefined && stored.kind === "automation.model_refused"
      ? { ...stored, ...modelRefusalText(stored.link) }
      : safeRecoveryRow(stored, checking);
  const titleId = `notice-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const article = useRef<HTMLElement>(null);
  const update = useUpdateNotice();
  const agent = useNoticeAgent(notice.agentId);
  const href = noticeHref(notice, useIsChannel());
  const { timeZone, browserZone } = useNoticeZone();
  const now = new Date(useMinuteClock());
  const [snoozing, setSnoozing] = useState(false);
  const wide = useMediaQuery(WIDE_ROW_QUERY, true);
  const offerSkillId = offeredSkillId(notice);
  const offer = useSkillOffer(offerSkillId ?? "", { enabled: offerSkillId !== null }).data;

  const unseen = notice.state === "open" && notice.seenAt === null;
  const security = SECURITY_KINDS.has(notice.kind);
  const body = BODY_KINDS.has(notice.kind) ? notice.body : null;
  // 07.27 (UI-SPEC § 4.2): an offer names who shared it, when known.
  const source =
    offerSkillId && offer?.by ? `${offer.by} · Skills` : noticeSourceLine(notice, agent?.name ?? null);

  const shownAt =
    tab === "snoozed" && notice.snoozedUntil
      ? notice.snoozedUntil
      : tab === "done" && notice.doneAt
        ? notice.doneAt
        : notice.createdAt;
  const shownDate = new Date(shownAt);
  const zoneOpts = { timeZone, now, browserZone };
  const until = notice.snoozedUntil ? untilText(new Date(notice.snoozedUntil), zoneOpts) : null;
  const time = tab === "snoozed" && until ? `Until ${until}` : noticeTime(shownDate, zoneOpts);

  const leave = (change: Parameters<typeof update.mutate>[0]["update"]) => {
    focusAfterLeave(article.current);
    update.mutate({ notice, update: change });
  };
  const markSeen = () => {
    // The Mark as seen button goes away with the dot: keep focus in the row, on Done.
    const done = article.current?.querySelector<HTMLElement>('[data-testid="notice-done"]');
    if (article.current?.contains(document.activeElement)) done?.focus();
    update.mutate({ notice, update: { state: "seen" } });
  };

  let Tile: ReactNode;
  if (notice.source === "agent" && agent) {
    Tile = (
      <span className="relative flex size-8 shrink-0" data-source-icon="agent">
        <PrincipalAvatar kind="agent" name={agent.name} className="size-8 rounded-lg" />
        <AgentColorDot
          color={agent.color}
          className="absolute -right-0.5 -bottom-0.5 ring-2 ring-background"
        />
      </span>
    );
  } else {
    const { icon: Icon, name } = sourceIcon(notice);
    Tile = (
      <span
        data-source-icon={name}
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-lg",
          security
            ? "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
            : "bg-muted text-muted-foreground",
        )}
      >
        <Icon className="size-4" />
      </span>
    );
  }

  const primaryFocus = href ? undefined : "";
  return (
    <li>
      <article
        ref={article}
        aria-labelledby={titleId}
        data-testid="notice-row"
        data-id={notice.id}
        data-kind={notice.kind}
        data-state={notice.state}
        data-seen={String(!unseen)}
        className="group/notice relative grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1 rounded-lg px-3 py-3 hover:bg-muted/40 dark:hover:bg-white/[0.03]"
      >
        <div aria-hidden className="col-start-1 row-span-2 row-start-1 flex items-start gap-1.5">
          {unseen ? (
            <span data-testid="notice-unseen-dot" className="mt-3 size-2 shrink-0 rounded-full bg-primary" />
          ) : (
            <span className="w-2 shrink-0" />
          )}
          {Tile}
        </div>

        <div className="col-start-2 row-start-1 grid min-w-0 gap-0.5 lg:row-span-2">
          <h2
            id={titleId}
            className={cn(
              "line-clamp-2 break-words text-[14px] leading-5",
              unseen ? "font-semibold text-foreground" : "text-foreground/70",
            )}
          >
            {href ? (
              <Link
                href={href}
                data-notice-focus=""
                className="rounded-sm outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-[3px] focus-visible:after:ring-ring/40"
                onClick={() => {
                  if (unseen) update.mutate({ notice, update: { state: "seen" } });
                }}
              >
                {notice.title}
                {unseen ? <span className="sr-only"> (new)</span> : null}
              </Link>
            ) : (
              <>
                {notice.title}
                {unseen ? <span className="sr-only"> (new)</span> : null}
              </>
            )}
          </h2>
          {notice.recovery ? <RecoveryAction id={notice.id} recovery={notice.recovery} /> : null}
          {body ? (
            <div className="relative z-10 text-[13px] text-muted-foreground leading-5">
              <UntrustedText text={body} clampLines={2} data-testid="notice-body" />
            </div>
          ) : null}
          <p className="truncate text-[12px] text-muted-foreground">
            {tab === "snoozed" && until ? `${source} · Snoozed until ${until}` : source}
          </p>
          {offerSkillId ? (
            <SkillOfferActs notice={notice} skillId={offerSkillId} offer={offer} wide={wide} />
          ) : null}
        </div>

        <time
          dateTime={shownAt}
          title={fullTime(shownDate, timeZone)}
          className="col-start-3 row-start-1 whitespace-nowrap text-right text-[12px] text-muted-foreground tabular-nums leading-5"
        >
          {time}
        </time>

        <div className="relative z-10 col-span-2 col-start-2 row-start-2 flex items-center justify-end gap-1 lg:col-span-1 lg:col-start-3 lg:gap-0.5">
          {wide && tab === "open" && unseen ? (
            <IconAction
              tip="Mark as seen"
              data-testid="notice-seen"
              aria-label={`Mark ${notice.title} as seen`}
              className={REVEAL}
              onClick={markSeen}
            >
              <Eye />
            </IconAction>
          ) : null}
          {tab === "snoozed" ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid="notice-unsnooze"
              aria-label={`Unsnooze ${notice.title}`}
              className="max-lg:h-11"
              onClick={() => leave({ state: "open" })}
            >
              Unsnooze
            </Button>
          ) : null}
          {tab !== "done" ? (
            <SnoozeMenu
              notice={notice}
              open={snoozing}
              onOpenChange={setSnoozing}
              onSnoozed={() => focusAfterLeave(article.current)}
              sheet={!wide}
              trigger={
                wide ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="Snooze"
                    data-testid="notice-snooze"
                    aria-label={`Snooze ${notice.title}`}
                    className={REVEAL}
                  >
                    <AlarmClock />
                  </Button>
                ) : undefined
              }
            />
          ) : null}
          {tab === "done" ? (
            <IconAction
              tip="Move back to Open"
              data-testid="notice-reopen"
              data-notice-focus={primaryFocus}
              aria-label={`Move back to Open: ${notice.title}`}
              className="max-lg:size-11"
              onClick={() => leave({ state: "open" })}
            >
              <Undo2 />
            </IconAction>
          ) : (
            <IconAction
              tip="Done"
              data-testid="notice-done"
              data-notice-focus={primaryFocus}
              aria-label={`Done: ${notice.title}`}
              className="max-lg:size-11"
              onClick={() => leave({ state: "done" })}
            >
              <Check />
            </IconAction>
          )}
          {tab !== "done" ? (
            <NoticeRowMenu
              notice={notice}
              tab={tab}
              href={href}
              onSnooze={() => setSnoozing(true)}
              className={REVEAL}
            />
          ) : null}
        </div>
      </article>
    </li>
  );
}
