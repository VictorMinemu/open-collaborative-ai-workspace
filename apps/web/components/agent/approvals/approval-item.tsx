"use client";

import {
  APP_COMPANY_KIND,
  APP_SHARE_KIND,
  type ApprovalSummary,
  ASK_LIMITS,
  advancedInboxMeta,
  connectLanguage,
  connectText,
  type InboxItem,
  type InboxWhere,
  SETTINGS_CHANGE_KIND,
} from "@ocw/contracts";
import {
  Archive,
  ArrowUpRight,
  ChevronRight,
  FolderPlus,
  FolderSync,
  Globe,
  Hand,
  IdCard,
  LayoutGrid,
  type LucideIcon,
  Mail,
  MailOpen,
  MessageCircle,
  MessageCircleQuestionMark,
  NotebookPen,
  Package,
  Plug,
  PlugZap,
  Puzzle,
  Settings2,
  SquareTerminal,
  TriangleAlert,
  Wallet,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { toast } from "sonner";
import { expiringMinutes } from "@/components/approvals/approval-review";
import { EmailProviderIcon } from "@/components/approvals/email-provider";
import { LongText } from "@/components/approvals/long-text";
import { QuorumProgress } from "@/components/approvals/quorum-progress";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { QuestionCard } from "@/components/chat/question-card";
import { useMinuteClock } from "@/components/chat/views/all-view";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useIsDesktop } from "@/hooks/use-media-query";
import { ADVANCED_SETTINGS_HREF } from "@/lib/advanced-queries";
import { usePersonalAgents, useUpdateAgentChat } from "@/lib/agent-queries";
import { useApproval } from "@/lib/approval-queries";
import { clockFormat } from "@/lib/clock";
import { cn } from "@/lib/utils";
import { useDevices } from "@/lib/workzone-queries";
import { agentChatActions } from "../agent-chat-menu";
import { AgentColorDot } from "../agent-color-dot";
import {
  ApprovalItemDecision,
  type InboxApprovalItem,
  type ItemDecisionResult,
  ItemOutcome,
  type ItemOutcomeKind,
  itemOpenHref,
  OUTCOME_WORDS,
} from "./approval-item-decision";

const language = () => connectLanguage(typeof navigator === "undefined" ? null : navigator.language);

/** What a kind is called on an item, with its glyph (UI-SPEC § 3.2 "Kind"). Unknown kinds read "Request". */
export function kindMeta(kind: string): { label: string; icon: LucideIcon } {
  if (kind === "connection_request")
    return { label: connectText(language(), "advanced_title"), icon: PlugZap };
  if (kind === "tool.call") return { label: "Action", icon: Hand };
  if (kind === "memory.write") return { label: "Memory", icon: NotebookPen };
  if (kind === "automation.create") return { label: "Automation", icon: Workflow };
  if (kind === "work_project.create") return { label: "Project", icon: FolderPlus };
  if (kind === "work_project.update") return { label: "Project", icon: FolderSync };
  if (kind === "work_zone.start" || kind === "work_zone.change")
    return { label: "Work Zone", icon: SquareTerminal };
  if (kind === APP_SHARE_KIND || kind === APP_COMPANY_KIND) return { label: "Mini app", icon: LayoutGrid };
  if (kind === SETTINGS_CHANGE_KIND) return { label: "Settings", icon: Settings2 };
  if (kind === "question") return { label: "Question", icon: MessageCircleQuestionMark };
  // 07.26 (D-61, UI-SPEC § 2.5, § 7.5).
  if (kind === "memory.profile") return { label: "Profile", icon: IdCard };
  if (kind === "connector.add" || kind === "work_connector.call") return { label: "Connector", icon: Plug };
  // 07.27 (D-27, D-46, UI-SPEC § 6.4): a skill to save (its card) or to publish (its review sheet).
  if (kind === "skill.save" || kind === "skill.publish") return { label: "Skill", icon: Puzzle };
  if (kind.startsWith("hr.")) return { label: "HR", icon: Wallet };
  // Phase 34 (D-03): a send to the member's own WhatsApp.
  if (kind === "whatsapp.send") return { label: "WhatsApp", icon: MessageCircle };
  return { label: "Request", icon: Hand };
}

/**
 * Where the item was raised (UI-SPEC § 3.2 "Where raised"): "in «Supplier contract»", "in #ops", "in your DM with Nova",
 * "in a group DM", "in an AI chat". Only ever called with the pointer the server sent for a conversation the viewer can
 * read (D-36): without one the item names no conversation.
 */
export function whereText(where: InboxWhere): string {
  switch (where.kind) {
    case "agent_chat":
      return where.name ? `in «${where.name}»` : "in a chat";
    case "channel":
    case "thread":
      return where.name ? `in #${where.name}` : "in a channel";
    case "dm":
      return where.name ? `in your DM with ${where.name}` : "in a DM";
    case "group":
      return "in a group DM";
    case "ai_chat":
      return "in an AI chat";
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The item's age, short (UI-SPEC Copywriting › Approvals item): "just now", "5 min ago", "2 h ago", "3 days ago". */
export function itemAge(iso: string, now: number): string {
  const ms = Math.max(0, now - new Date(iso).getTime());
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  const days = Math.floor(ms / DAY);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

const fullFmt = clockFormat("en", { dateStyle: "full", timeStyle: "short" });

/** A question was posted `expiryDays` before it expires (D-11); the view carries only its expiry. */
const QUESTION_LIFETIME_MS = ASK_LIMITS.expiryDays * DAY;

export function itemCreatedAt(item: InboxItem): string {
  if (item.type === "connection_request") return item.request.openedAt;
  if (item.type === "approval") return item.approval.createdAt;
  return new Date(Date.parse(item.question.expiresAt) - QUESTION_LIFETIME_MS).toISOString();
}

/** The facts every item shows, from either kind of entry. */
function itemFacts(item: InboxItem) {
  if (item.type === "connection_request") {
    const request = item.request;
    return {
      id: request.id,
      kind: item.type,
      title: connectText(language(), "summary_turn_on"),
      context: advancedInboxMeta(language(), request),
      person: null,
      agent: null,
      createdAt: itemCreatedAt(item),
      expiresAt: request.expiresAt,
      chips: [],
    };
  }
  if (item.type === "question") {
    const q = item.question;
    return {
      id: q.id,
      kind: "question",
      title: q.question,
      context: null,
      person: null,
      agent: { id: item.agent.id, name: item.agent.name, color: item.agent.color },
      createdAt: itemCreatedAt(item),
      expiresAt: q.expiresAt,
      chips: [] as NonNullable<NonNullable<ApprovalSummary["headline"]>["chips"]>,
    };
  }
  const a = item.approval;
  const h = a.headline ?? null;
  const agentName = h?.agent?.displayName ?? (a.requestedBy.agentId ? a.requestedBy.displayName : null);
  return {
    id: a.id,
    kind: a.kind,
    title: a.subagent
      ? `${a.subagent.name} requested ${h?.title ?? "an approval"}`
      : (h?.title ?? "Approval request"),
    context: h?.context ?? null,
    // 07.42-17: a runtime asks for the person who wrote its prompt.
    person: a.kind === "work_connector.call" ? a.requestedBy.displayName : null,
    agent:
      a.requestedBy.agentId && agentName ? { id: a.requestedBy.agentId, name: agentName, color: null } : null,
    createdAt: itemCreatedAt(item),
    expiresAt: a.expiresAt,
    chips: h?.chips ?? [],
  };
}

/** The item's title as the page announces it ("New: {title}"). */
export const itemTitle = (item: InboxItem): string => itemFacts(item).title;

const CHIP_ICON: Record<string, LucideIcon> = { plug: Plug, globe: Globe, package: Package };

type ItemChip = ReturnType<typeof itemFacts>["chips"][number];

/**
 * A Work Zone item's device chip (the only kind with one): the server's word when the list was read, replaced by the
 * live device (`useDevices`, the list Start's reason reads) once it is loaded, so the chip never says Online beside
 * "is offline" (07.24-40). Reads the proposal the item's decision already reads (same query, no extra request).
 */
function DeviceChip({ chip, approvalId }: { chip: ItemChip; approvalId: string | null }) {
  const detail = useApproval(approvalId);
  const devices = useDevices();
  const view = detail.data?.view.type === "work_zone_proposal" ? detail.data.view : null;
  const live = view ? devices.data?.find((d) => d.id === view.device.id) : undefined;
  const online = live ? live.status === "online" : chip.state !== "offline";
  return (
    <Badge variant="outline" className="h-5 max-w-full px-1.5">
      <span
        aria-hidden
        className={cn(
          "inline-flex size-1.5 shrink-0 rounded-full",
          online ? "bg-emerald-500" : "bg-muted-foreground/50",
        )}
      />
      <span className="truncate">
        {chip.label} · {online ? "Online" : "Offline"}
      </span>
    </Badge>
  );
}

/** The headline chips with the 07.5 inbox row's Badge markup: source, device with its state, outside content. */
function ItemChips({ chips, approvalId }: { chips: ItemChip[]; approvalId: string | null }) {
  if (chips.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {chips.map((chip) => {
        if (chip.kind === "tainted") {
          return (
            <Badge key={`t-${chip.label}`} variant="warning" className="h-5 px-1.5">
              <TriangleAlert aria-hidden /> Outside content
            </Badge>
          );
        }
        if (chip.kind === "device") {
          return <DeviceChip key={`d-${chip.label}`} chip={chip} approvalId={approvalId} />;
        }
        const Icon = chip.icon ? CHIP_ICON[chip.icon] : Plug;
        return (
          <span
            key={`s-${chip.label}`}
            className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
          >
            <EmailProviderIcon name={chip.label} fallback={Icon ?? Plug} />
            <span className="[overflow-wrap:anywhere]">{chip.label}</span>
          </span>
        );
      })}
    </div>
  );
}

/** ADR-0173: why a review proposes it, what could go wrong and the whole order, to answer without opening it. */
function FindingBrief({ approvalId }: { approvalId: string }) {
  const { data } = useApproval(approvalId);
  const promptId = useId();
  const finding = data?.view.type === "work_zone_proposal" ? data.view.finding : null;
  if (data?.view.type !== "work_zone_proposal" || !finding) return null;
  return (
    <div data-testid="approval-item-finding" className="grid min-w-0 gap-1 text-[13px] leading-5">
      <UntrustedText text={finding.cause} clampLines={3} />
      <p className="text-muted-foreground">
        <span className="font-medium">Risk:</span> <UntrustedText text={finding.risk} />
      </p>
      <p className="text-muted-foreground text-xs">
        Written from what people put in {finding.app.name}. Read the prompt before you start it.
      </p>
      <p id={promptId} className="mt-1 text-muted-foreground text-xs">
        Prompt
      </p>
      <LongText
        labelledBy={promptId}
        testId="approval-item-prompt"
        className="whitespace-pre-wrap px-3 py-2"
        maxHeight="max-h-28"
        more="Show the whole order"
      >
        <UntrustedText text={data.view.prompt} />
      </LongText>
    </div>
  );
}

/** Archives the chat an item waits in, with the same toast and Undo as the chat's own Archive. */
function ArchiveChatButton({
  chatId,
  agentId,
  onArchived,
}: {
  chatId: string;
  agentId: string;
  onArchived: () => void;
}) {
  const { mutateAsync, isPending } = useUpdateAgentChat();
  const { toggleArchive } = agentChatActions(
    { agentId, pinnedAt: null, unread: false, archived: false },
    {
      update: (patch) => mutateAsync({ chatId, agentId, patch }),
      markRead: async () => undefined,
      markUnread: async () => undefined,
      onArchived,
    },
  );
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid="approval-item-archive"
      disabled={isPending}
      className="text-muted-foreground max-lg:h-11"
      onClick={() => void toggleArchive()}
    >
      <Archive />
      Archive chat
    </Button>
  );
}

/**
 * One entry of the Approvals page (07.24 D-02, D-03; UI-SPEC § 3.2): who asked and what kind, where it was raised (only
 * with a pointer, D-36), how long it has waited or that it expires within the hour, the title as plain text (never
 * Markdown or HTML: it was composed from what an agent asked), the headline's chips, then the actions.
 *
 * Deciding (D-03, 07.24-27): `ApprovalItemDecision` offers the kind's own decisions through its card's route; on success
 * the item leaves (`onLeave`) and the page announces it. A refused decision (`outcome`, held by the page) replaces the
 * decisions with its words: Already decided, Expired and "You can't decide this anymore." until the page lets the item
 * go 3 s later, a changed request with Open (and never Approve) until it is reviewed. Focus moves to that line when it
 * came from this item's own decision. `decision: "open"` is never upgraded: the item offers only Open, to the 07.5
 * review.
 *
 * A question (07.24-32, D-11; UI-SPEC § 5.4 Inbox variant) is answered in place by the same `QuestionCard` and the same
 * `useAnswerQuestion` as its card in the conversation: the question is the item's title, its options replace the
 * decisions, and Go to message stays. Answered here: the toast "Answer sent." and the item leaves. Answered first
 * elsewhere: "Already answered" for 3 s, then the item leaves; expired: the card says so, then the item leaves. Without
 * a pointer (a conversation the viewer can no longer read) the question shows as text only: there is no card to answer.
 */
export function ApprovalItem({
  item,
  onLeave,
  announce,
  outcome = null,
  onOutcome,
  onActive,
  onReview,
  leaving = false,
  read,
  onToggleRead,
}: {
  read?: boolean | undefined;
  onToggleRead?: (() => void) | undefined;
  item: InboxItem;
  onLeave: (id: string) => void;
  announce: (text: string) => void;
  /** The outcome of a refused decision, kept by the page while the item shows it. */
  outcome?: ItemOutcomeKind | null;
  onOutcome?: (outcome: ItemOutcomeKind) => void;
  /** True while a confirmation is open or a decision is in flight: the page keeps the item on screen meanwhile. */
  onActive?: (active: boolean) => void;
  /** 07.26-32: opens a `connector.add` (07.27: `skill.publish`) item's review sheet in place over the page (U-14). */
  onReview?: ((item: InboxApprovalItem) => void) | undefined;
  /** The item is leaving (a 150 ms fade, none under reduced motion). */
  leaving?: boolean;
}) {
  const now = useMinuteClock();
  const facts = itemFacts(item);
  const personal = usePersonalAgents();
  const meta = kindMeta(facts.kind);
  const KindIcon = meta.icon;
  const color =
    facts.agent?.color ?? personal.data?.bots.find((b) => b.id === facts.agent?.id)?.color ?? null;
  const minutes = expiringMinutes(facts.expiresAt, now);
  const readLabel = read ? "Mark as unread" : "Mark as read";
  const ReadIcon = read ? MailOpen : Mail;
  const titleId = `${facts.id}-title`;
  const pointer = item.pointer;
  // Phones put the decisions first, in the DOM too (focus follows what is seen; never CSS `order`).
  const desktop = useIsDesktop();

  // D-36: Go to message only with the pointer the server sent for a conversation the viewer reads; nothing else (no
  // other item, field or cached conversation) ever names or links one. A profile's Open is that message already (U-4),
  // and so is a skill to save (07.27, § 6.4).
  const goToMessage =
    pointer &&
    item.type !== "connection_request" &&
    facts.kind !== "memory.profile" &&
    facts.kind !== "skill.save" ? (
      <Link
        href={pointer.route}
        data-testid="approval-item-go"
        className={cn(
          buttonVariants({ variant: "ghost", size: "sm" }),
          "text-muted-foreground max-lg:h-11 max-md:w-full",
        )}
      >
        <ArrowUpRight />
        View conversation
      </Link>
    ) : null;
  // ADR-0156: put the chat away from here too. An agent's first chat always stays, and a deleted agent's has no list.
  const bot = personal.data?.bots.find((b) => b.id === facts.agent?.id);
  const archiveChat =
    pointer &&
    item.type !== "connection_request" &&
    pointer.where.kind === "agent_chat" &&
    bot &&
    bot.dmId !== pointer.conversationId ? (
      <ArchiveChatButton
        chatId={pointer.conversationId}
        agentId={bot.id}
        onArchived={() => announce("Chat archived. Nothing was decided.")}
      />
    ) : null;
  const links =
    goToMessage || archiveChat ? (
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-md:w-full max-md:[&>*]:flex-1">
        {goToMessage}
        {archiveChat}
      </div>
    ) : null;
  // Focus lands on the outcome line when this item's own decision was refused (the pressed button is gone).
  const outcomeRef = useRef<HTMLDivElement>(null);
  const focusOutcome = useRef(false);
  useEffect(() => {
    if (outcome && focusOutcome.current) {
      focusOutcome.current = false;
      outcomeRef.current?.focus();
    }
  }, [outcome]);
  const onDecision = (result: ItemDecisionResult) => {
    if (result === "decided") {
      onLeave(facts.id);
      announce(`Decided: ${facts.title}`);
      return;
    }
    focusOutcome.current = true;
    if (onOutcome) onOutcome(result);
    else announce(OUTCOME_WORDS[result]);
  };

  // A question with a card the viewer reads is answered in place; the page keeps the item on screen while an answer
  // is in flight (`onBusy`) and while its outcome shows (the card reports `onSettled` after its 3 s).
  const answerable = item.type === "question" && pointer !== null;

  let decisions: ReactNode = null;
  if (item.type === "connection_request") {
    decisions = (
      <Link
        href={pointer?.route ?? ADVANCED_SETTINGS_HREF}
        className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-lg:h-11 max-md:w-full")}
      >
        {connectText(language(), pointer ? "advanced_open" : "advanced_open_settings")}
      </Link>
    );
  }
  if (item.type === "approval") {
    decisions =
      outcome === "changed" ? (
        <ItemOutcome ref={outcomeRef} outcome="changed" id={facts.id} />
      ) : (
        <ApprovalItemDecision
          item={item}
          desktop={desktop}
          onOutcome={onDecision}
          onActive={onActive}
          onReview={onReview}
        />
      );
  }
  // Already decided, Expired, not yours any more: the whole actions row is that line until the item leaves.
  const settled = item.type === "approval" && outcome !== null && outcome !== "changed";

  return (
    <li
      className={cn(
        "transition-opacity duration-150 motion-reduce:transition-none",
        leaving && "pointer-events-none opacity-0",
      )}
    >
      <article
        aria-labelledby={titleId}
        data-testid="approval-item"
        data-id={facts.id}
        data-kind={facts.kind}
        data-type={item.type}
        className="grid min-w-0 grid-cols-1 gap-2.5 rounded-xl border bg-card p-3 transition-colors focus-within:border-ring/50 motion-reduce:transition-none sm:p-4"
        data-read={read}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground text-xs">
          {facts.agent ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <PrincipalAvatar kind="agent" name={facts.agent.name} className="size-5" />
              {color ? <AgentColorDot color={color} /> : null}
              <span className="min-w-0 truncate font-medium text-foreground">{facts.agent.name}</span>
            </span>
          ) : (
            <span className="font-medium text-foreground">{facts.person ?? "System"}</span>
          )}
          <span aria-hidden>·</span>
          <span className="flex shrink-0 items-center gap-1">
            <KindIcon aria-hidden className="size-3" />
            {meta.label}
          </span>
          {pointer && item.type !== "connection_request" ? (
            <span
              data-testid="approval-item-where"
              className="min-w-0 truncate max-md:basis-full max-md:order-last"
            >
              {whereText(pointer.where)}
            </span>
          ) : null}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 tabular-nums">
            {minutes !== null ? (
              <span className="text-amber-800 dark:text-amber-300">Expires in {minutes} min</span>
            ) : (
              <time dateTime={facts.createdAt} title={fullFmt.format(new Date(facts.createdAt))}>
                {itemAge(facts.createdAt, now)}
              </time>
            )}
            {onToggleRead ? (
              <Tooltip content={readLabel}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  data-testid="approval-item-read"
                  aria-label={readLabel}
                  aria-describedby={titleId}
                  className={cn("-my-1 -mr-1 max-lg:size-11", !read && "text-primary")}
                  onClick={onToggleRead}
                >
                  <ReadIcon className="size-4" aria-hidden />
                </Button>
              </Tooltip>
            ) : null}
          </span>
        </div>

        {answerable && item.type === "question" && pointer ? (
          <QuestionCard
            messageId={pointer.cardMessageId}
            question={item.question}
            variant="inbox"
            titleId={titleId}
            onBusy={(busy) => onActive?.(busy)}
            onAnswered={() => {
              toast.success("Answer sent.");
              onLeave(facts.id);
              announce(`Answered: ${facts.title}`);
            }}
            onSettled={() => onLeave(facts.id)}
          />
        ) : (
          <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            <h2 id={titleId} className="font-semibold text-[15px] leading-5 tracking-tight">
              {item.type === "approval" &&
              item.approval.kind === "tool.call" &&
              pointer &&
              item.decision === "inline" &&
              !item.approval.quorum &&
              !outcome ? (
                <Link
                  href={itemOpenHref(item)}
                  data-testid="approval-title-link"
                  className="flex min-h-7 items-center justify-between gap-2 rounded-sm outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
                >
                  <span className="min-w-0">{facts.title}</span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium tracking-normal text-primary">
                    Review <ChevronRight aria-hidden className="size-3.5" />
                  </span>
                </Link>
              ) : item.type === "question" ? (
                <UntrustedText text={facts.title} />
              ) : (
                facts.title
              )}
            </h2>
            {facts.context ? <p className="text-[13px] text-muted-foreground">{facts.context}</p> : null}
            {facts.kind === "work_zone.start" ? <FindingBrief approvalId={facts.id} /> : null}
          </div>
        )}

        {item.type === "approval" ? <QuorumProgress value={item.approval.quorum} /> : null}
        <ItemChips chips={facts.chips} approvalId={item.type === "approval" ? item.approval.id : null} />

        {settled && outcome ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <ItemOutcome ref={outcomeRef} outcome={outcome} id={facts.id} />
          </div>
        ) : links || decisions ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {desktop ? links : null}
            {decisions}
            {desktop ? null : links}
          </div>
        ) : null}
      </article>
    </li>
  );
}
