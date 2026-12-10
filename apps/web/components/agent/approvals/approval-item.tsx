"use client";

import type { ApprovalSummary, InboxItem, InboxWhere } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Check,
  Globe,
  Hand,
  type LucideIcon,
  MessageCircleQuestionMark,
  NotebookPen,
  Package,
  Plug,
  SquareTerminal,
  TriangleAlert,
  Wallet,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { expiringMinutes } from "@/components/approvals/approval-review";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { useMinuteClock } from "@/components/chat/views/all-view";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { usePersonalAgents } from "@/lib/agent-queries";
import { decisionErrorText, useDecideApproval } from "@/lib/approval-queries";
import { inboxKeys } from "@/lib/inbox-queries";
import { cn } from "@/lib/utils";
import { AgentColorDot } from "../agent-color-dot";

/** What a kind is called on an item, with its glyph (UI-SPEC § 3.2 "Kind"). Unknown kinds read "Request". */
export function kindMeta(kind: string): { label: string; icon: LucideIcon } {
  if (kind === "tool.call") return { label: "Action", icon: Hand };
  if (kind === "memory.write") return { label: "Memory", icon: NotebookPen };
  if (kind === "automation.create") return { label: "Automation", icon: Workflow };
  if (kind === "work_zone.start") return { label: "Work Zone", icon: SquareTerminal };
  if (kind === "question") return { label: "Question", icon: MessageCircleQuestionMark };
  if (kind.startsWith("hr.")) return { label: "HR", icon: Wallet };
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

const fullFmt = new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "short" });

/** A question was posted `expiryDays` before it expires (D-11); the view carries only its expiry. */
const QUESTION_LIFETIME_MS = 7 * DAY;

/** The facts every item shows, from either kind of entry. */
function itemFacts(item: InboxItem) {
  if (item.type === "question") {
    const q = item.question;
    return {
      id: q.id,
      kind: "question",
      title: q.question,
      context: null,
      agent: { id: item.agent.id, name: item.agent.name, color: item.agent.color },
      createdAt: new Date(new Date(q.expiresAt).getTime() - QUESTION_LIFETIME_MS).toISOString(),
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
    title: h?.title ?? "Approval request",
    context: h?.context ?? null,
    agent:
      a.requestedBy.agentId && agentName ? { id: a.requestedBy.agentId, name: agentName, color: null } : null,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    chips: h?.chips ?? [],
  };
}

const CHIP_ICON: Record<string, LucideIcon> = { plug: Plug, globe: Globe, package: Package };

/** The headline chips with the 07.5 inbox row's Badge markup: source, device with its state, outside content. */
function ItemChips({ chips }: { chips: ReturnType<typeof itemFacts>["chips"] }) {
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
          const online = chip.state !== "offline";
          return (
            <Badge key={`d-${chip.label}`} variant="outline" className="h-5 max-w-full px-1.5">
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
        const Icon = chip.icon ? CHIP_ICON[chip.icon] : Plug;
        return (
          <Badge key={`s-${chip.label}`} variant="outline" className="h-5 max-w-full px-1.5">
            {Icon ? <Icon aria-hidden /> : null}
            <span className="truncate">{chip.label}</span>
          </Badge>
        );
      })}
    </div>
  );
}

/**
 * One entry of the Approvals page (07.24 D-02, D-03; UI-SPEC § 3.2): who asked and what kind, where it was raised (only
 * with a pointer, D-36), how long it has waited or that it expires within the hour, the title as plain text (never
 * Markdown or HTML: it was composed from what an agent asked), the headline's chips, then the actions.
 *
 * Deciding (D-03): an inline item offers Approve and Deny, each behind a confirmation, and decides only through the
 * existing `POST /approvals/:id/decision` with the hash of the summary on screen (`useDecideApproval`), so the server
 * recomputes it and refuses a changed action; on success the item leaves (`onLeave`) and the page announces it. A failure
 * keeps the item and says why. `decision: "open"` is never upgraded: the item offers only Open, to the 07.5 review. A
 * question shows its text; its option buttons come with the question card.
 */
export function ApprovalItem({
  item,
  onLeave,
  announce,
}: {
  item: InboxItem;
  onLeave: (id: string) => void;
  announce: (text: string) => void;
}) {
  const now = useMinuteClock();
  const facts = itemFacts(item);
  const personal = usePersonalAgents();
  const meta = kindMeta(facts.kind);
  const KindIcon = meta.icon;
  const color =
    facts.agent?.color ?? personal.data?.bots.find((b) => b.id === facts.agent?.id)?.color ?? null;
  const minutes = expiringMinutes(facts.expiresAt, now);
  const titleId = `${facts.id}-title`;
  const pointer = item.pointer;

  return (
    <li>
      <article
        aria-labelledby={titleId}
        data-testid="approval-item"
        data-id={facts.id}
        data-kind={facts.kind}
        data-type={item.type}
        className="grid gap-3 rounded-lg border bg-card p-4 shadow-xs"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-muted-foreground">
          {facts.agent ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <PrincipalAvatar kind="agent" name={facts.agent.name} className="size-5" />
              {color ? <AgentColorDot color={color} /> : null}
              <span className="min-w-0 truncate font-medium text-foreground">{facts.agent.name}</span>
            </span>
          ) : (
            <span className="font-medium text-foreground">System</span>
          )}
          <span aria-hidden>·</span>
          <span className="flex shrink-0 items-center gap-1">
            <KindIcon aria-hidden className="size-3" />
            {meta.label}
          </span>
          {pointer ? (
            <span
              data-testid="approval-item-where"
              className="min-w-0 truncate max-md:basis-full max-md:order-last"
            >
              {whereText(pointer.where)}
            </span>
          ) : null}
          <span className="ml-auto shrink-0 tabular-nums">
            {minutes !== null ? (
              <span className="text-amber-800 dark:text-amber-300">Expires in {minutes} min</span>
            ) : (
              <time dateTime={facts.createdAt} title={fullFmt.format(new Date(facts.createdAt))}>
                {itemAge(facts.createdAt, now)}
              </time>
            )}
          </span>
        </div>

        <div className="grid gap-1">
          <h2 id={titleId} className="line-clamp-2 break-words font-semibold text-[14px] leading-5">
            {facts.title}
          </h2>
          {facts.context ? <p className="text-[13px] text-muted-foreground">{facts.context}</p> : null}
        </div>

        <ItemChips chips={facts.chips} />

        {pointer || item.type === "approval" ? (
          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            {pointer ? (
              <Link
                href={pointer.route}
                data-testid="approval-item-go"
                className={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "max-lg:h-11 max-md:order-last max-md:w-full",
                )}
              >
                <ArrowUpRight />
                Go to message
              </Link>
            ) : null}
            {item.type === "approval" ? (
              item.decision === "inline" ? (
                <InlineDecision
                  approval={item.approval}
                  title={facts.title}
                  onLeave={onLeave}
                  announce={announce}
                />
              ) : (
                <Link
                  href={`/approvals/${encodeURIComponent(item.approval.id)}`}
                  data-testid="approval-item-open"
                  className={cn(
                    buttonVariants({ variant: "outline", size: "sm" }),
                    "ml-auto max-lg:h-11 max-md:w-full",
                  )}
                >
                  <ArrowUpRight />
                  Open
                </Link>
              )
            ) : null}
          </div>
        ) : null}
      </article>
    </li>
  );
}

/**
 * Approve / Deny with a confirmation (Cancel focused first), decided with the summary's hash through the 07.2 decision
 * route. One decision at a time; the dialog cannot close while it is in flight.
 */
function InlineDecision({
  approval,
  title,
  onLeave,
  announce,
}: {
  approval: ApprovalSummary;
  title: string;
  onLeave: (id: string) => void;
  announce: (text: string) => void;
}) {
  const qc = useQueryClient();
  const decide = useDecideApproval();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  const busy = decide.isPending;
  const approving = asking === "approved";

  const confirm = async () => {
    if (!asking) return;
    try {
      await decide.mutateAsync({ id: approval.id, outcome: asking, actionHash: approval.actionHash });
      setAsking(null);
      onLeave(approval.id);
      announce(`Decided: ${title}`);
    } catch (err) {
      setAsking(null);
      toast.error(decisionErrorText(err));
    } finally {
      // The server is the truth either way: a decided, expired or changed request leaves or updates on refetch.
      void qc.invalidateQueries({ queryKey: inboxKeys.all });
    }
  };

  return (
    <div className="ml-auto flex gap-2 max-md:w-full">
      <Button
        size="sm"
        variant="outline"
        className="max-lg:h-11 max-md:flex-1"
        data-testid="approval-item-deny"
        disabled={busy}
        onClick={() => setAsking("denied")}
      >
        <X />
        Deny
      </Button>
      <Button
        size="sm"
        className="max-lg:h-11 max-md:flex-1"
        data-testid="approval-item-approve"
        disabled={busy}
        onClick={() => setAsking("approved")}
      >
        <Check />
        Approve
      </Button>
      <Dialog open={asking !== null} onOpenChange={(o) => !busy && !o && setAsking(null)}>
        <DialogContent
          data-testid="approval-item-confirm"
          data-outcome={asking ?? undefined}
          initialFocus={cancelRef}
        >
          <DialogHeader>
            <DialogTitle>{approving ? `Approve “${title}”?` : `Deny “${title}”?`}</DialogTitle>
            <DialogDescription>
              {approving
                ? "It's decided once, exactly as shown here. The card in its chat shows your decision."
                : "Nothing changes. The card in its chat shows your decision."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={cancelRef}
              variant="outline"
              className="max-lg:h-11"
              disabled={busy}
              onClick={() => setAsking(null)}
            >
              Cancel
            </Button>
            <Button
              variant={approving ? "default" : "destructive"}
              className="max-lg:h-11"
              disabled={busy}
              data-testid="approval-item-confirm-submit"
              onClick={() => void confirm()}
            >
              {busy ? <Spinner /> : approving ? <Check /> : <X />}
              {approving ? "Approve" : "Deny"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
