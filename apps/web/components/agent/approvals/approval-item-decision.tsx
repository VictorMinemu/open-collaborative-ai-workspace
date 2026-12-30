"use client";
import type { ApprovalScope } from "@ocw/contracts";
import {
  type AgentCard,
  APPROVAL_NOTE_MAX,
  type ApprovalDetail,
  type ApprovalSummary,
  type InboxItem,
  MINI_APP_APPROVAL_KINDS,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUpRight,
  Ban,
  Check,
  CircleCheck,
  Gavel,
  Hourglass,
  type LucideIcon,
  Play,
  X,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, type Ref, type RefObject, useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ApprovalDuration,
  ApprovalPrediction,
  approvalReceipt,
  scopeRequest,
} from "@/components/approvals/approval-duration";
import { PrivateQuorumReview, runsWithText } from "@/components/approvals/approval-review";
import { ArgumentsView } from "@/components/approvals/arguments-view";
import { shortToolName } from "@/components/approvals/tool-call-view";
import {
  deviceStateOf,
  failedStartText,
  liveStartBlock,
  proposalStartText,
  startBlockedText,
} from "@/components/approvals/work-zone-proposal-view";
import { automationFailedText } from "@/components/chat/agent-card";
import { useFolderReview } from "@/components/local-folders/folder-write-review";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { isApiError } from "@/lib/api";
import { failedReason, readerSentence, useApproval, useDecideApproval } from "@/lib/approval-queries";
import { decideCard } from "@/lib/card-queries";
import { inboxKeys } from "@/lib/inbox-queries";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useDevices, useWorkZoneOrgSync } from "@/lib/workzone-queries";

/** An inbox entry that is an approval-module request (questions answer with their own options, plan 32). */
export type InboxApprovalItem = Extract<InboxItem, { type: "approval" }>;

/**
 * Where a decision goes (D-03): the item's card route when the server pointed at a card the viewer reads, else the
 * request's own route. Both are the routes the in-chat card and the review already use; nothing else is ever called.
 */
export type DecisionTarget = { kind: "card"; messageId: string } | { kind: "approval"; id: string };

export function inboxDecisionTarget(item: InboxApprovalItem): DecisionTarget {
  return item.pointer
    ? { kind: "card", messageId: item.pointer.cardMessageId }
    : { kind: "approval", id: item.approval.id };
}

/** One kind's buttons, exactly as its in-chat card names them (UI-SPEC § 3.3); "Reject" is this repo's Deny (N1). */
export interface KindLabels {
  approve: string;
  deny: string;
  icon: LucideIcon;
  /** The card's own review link, when the card shows one beside its decisions. */
  review: { label: string; href: (id: string) => string } | null;
}

const KIND_LABELS: Readonly<Record<string, KindLabels>> = {
  "tool.call": { approve: "Approve", deny: "Deny", icon: Check, review: null },
  "memory.write": {
    approve: "Approve",
    deny: "Deny",
    icon: Check,
    review: { label: "Review changes", href: (id) => `/memory/proposals/${encodeURIComponent(id)}` },
  },
  "automation.create": { approve: "Create automation", deny: "Discard", icon: Check, review: null },
  "work_project.create": { approve: "Create", deny: "Cancel", icon: Check, review: null },
  "work_project.update": { approve: "Give access", deny: "Cancel", icon: Check, review: null },
  "work_zone.start": {
    approve: "Start session",
    deny: "Dismiss",
    icon: Play,
    review: { label: "Review", href: (id) => `/approvals/${encodeURIComponent(id)}` },
  },
};

const FINDING_LABELS: KindLabels = {
  approve: "Start",
  deny: "Discard",
  icon: Play,
  review: { label: "See prompt", href: (id) => `/approvals/${encodeURIComponent(id)}` },
};

/** The kind's labels, or null for a kind this page cannot decide in place (it then only opens, fail closed). */
export function decisionLabelsOf(kind: string): KindLabels | null {
  // Opening the full review binds one decision to the inspected change and live quorum.
  if (MINI_APP_APPROVAL_KINDS.some((k) => k === kind)) return null;
  return KIND_LABELS[kind] ?? null;
}

/** `/approvals/<id>`: the 07.5 review, which decides every kind (and forwards a memory proposal to its own page). */
export const openHrefOf = (id: string) => `/approvals/${encodeURIComponent(id)}`;

/**
 * 07.26-32 (D-61, U-4, UI-SPEC § 2.5): where an item's Open goes. A profile is decided on its card, so Open is the card's
 * message (the pointer's route, only when the server sent one, D-36). A kind decided on a page of its own (HR's) opens it
 * when the server says the viewer may. Every other kind, and a profile without a pointer, opens the 07.5 review.
 */
export function itemOpenHref(item: InboxApprovalItem): string {
  // 07.27 (D-27, UI-SPEC § 6.4): a skill to save is decided on its card too.
  const onCard = item.approval.kind === "memory.profile" || item.approval.kind === "skill.save";
  if (onCard && item.pointer) return item.pointer.route;
  return item.approval.headline?.open?.target ?? openHrefOf(item.approval.id);
}

/** The confirmation of one outcome: the in-chat card's title, sentence and confirm button, and whether it takes a note. */
export interface DialogCopy {
  title: string;
  body: string;
  confirm: string;
  note: boolean;
  placeholder?: string;
}

/** The kinds whose confirmation needs the request's detail before Approve can be pressed (values, device, project). */
const NEEDS_DETAIL: ReadonlySet<string> = new Set([
  "tool.call",
  "work_zone.start",
  "work_project.create",
  "work_project.update",
]);

const fieldOf = (fields: readonly { label: string; value: string }[], label: string) =>
  fields.find((f) => f.label === label)?.value ?? null;

/** The memory a proposal goes to, from its headline context ("You & Nova · Private"), worded as the linked card does. */
function memoryScopeText(context: string | null | undefined): string {
  if (!context) return "memory";
  const [label = context, tag] = context.split(" · ");
  if (tag === "Private" && label.startsWith("You & ")) return `your private memory with ${label.slice(6)}`;
  if (tag === "Bot") return label;
  return `${label} memory`;
}

/** The name an automation proposal's title quotes ("Automation “Weekly digest”" → "Weekly digest"). */
const quotedName = (title: string) => /“(.+)”/.exec(title)?.[1] ?? title;

/** What one item knows for its copy: the summary always, the detail once loaded (never required for a Deny). */
export interface CopyContext {
  approval: ApprovalSummary;
  detail: ApprovalDetail | null;
  /** The agent's display name ("Nova"); "The agent" for a system request. */
  agent: string;
  meId: string | null;
}

/**
 * The confirmation copy of each kind, word for word the in-chat card's (`CardDecision`, `LinkedDecisionButtons`), built
 * from the summary and, where the card reads a field the summary lacks, from the request's detail.
 */
export function confirmCopyOf({
  approval,
  detail,
  agent,
  meId,
}: CopyContext): Record<"approved" | "denied", DialogCopy> {
  const view = detail?.view ?? null;
  const title = approval.headline?.title ?? "Approval request";
  switch (approval.kind) {
    case "work_project.create":
    case "work_project.update": {
      const confirm =
        approval.kind === "work_project.create"
          ? "Create"
          : title.startsWith("Add ")
            ? "Add folder"
            : "Give access";
      const summary =
        view?.type === "fields" ? view.fields.map((f) => f.label + " · " + f.value).join(" / ") : "";
      return {
        approved: { title: title + "?", body: summary, confirm, note: false },
        denied: {
          title: "Cancel this proposal?",
          body: "Nothing will change.",
          confirm: "Cancel proposal",
          note: false,
        },
      };
    }
    case "tool.call": {
      const tool = view?.type === "tool_call" ? view : null;
      const bot = tool?.agent.displayName ?? agent;
      const browser = tool?.browser ?? null;
      const forId = tool?.requestedFor.id ?? approval.requestedBy.userId;
      const mine = meId !== null && forId === meId;
      const person = tool?.requestedFor.displayName ?? "The person who asked";
      return {
        approved: {
          title: "Approve this action?",
          body: !tool
            ? ""
            : tool.folder
              ? `${bot} may make only the reviewed change to ${tool.folder.call.path}.`
              : browser
                ? `${bot} does it once, while the page is open${browser.signedIn ? `, signed in to ${browser.host} as you` : ""}.`
                : `${bot} can run ${shortToolName(tool.tool)} once, with exactly these values, within 15 minutes. ${runsWithText(tool, meId)}`,
          confirm: tool?.folder ? "Approve once" : "Approve",
          note: true,
        },
        denied: {
          title: "Deny this action?",
          body: mine ? `${bot} won't run it.` : `${bot} won't run it. ${person} sees that you denied it.`,
          confirm: "Deny",
          note: true,
          placeholder: "Tell them why",
        },
      };
    }
    case "memory.write": {
      const scope = memoryScopeText(approval.headline?.context);
      const readers = view?.type === "memory_proposal" ? ` ${readerSentence(view.proposal)}.` : "";
      return {
        approved: {
          title: "Approve and apply?",
          body: `“${title}” is saved to ${scope}.${readers}`,
          confirm: "Approve and apply",
          note: true,
        },
        denied: {
          title: "Deny this proposal?",
          body: `Nothing changes in ${scope}. Everyone in this conversation sees that you denied it.`,
          confirm: "Deny",
          note: true,
          placeholder: "Tell them why",
        },
      };
    }
    case "automation.create": {
      const draft = view?.type === "automation_draft" ? view : null;
      const name = draft?.draft.name ?? quotedName(title);
      const firstRun = draft ? fieldOf(draft.fields, "First run") : null;
      const bot = draft?.draft.agent.displayName ?? agent;
      return {
        approved: {
          title: `Create “${name}”?`,
          body: `It runs as you${firstRun ? ` from ${firstRun}` : ""}, with your permissions. You can pause or delete it in Bots › Automations.`,
          confirm: "Create automation",
          note: false,
        },
        denied: {
          title: `Discard “${name}”?`,
          body: `Nothing is created. ${bot} is told you discarded it.`,
          confirm: "Discard",
          note: false,
        },
      };
    }
    default: {
      // work_zone.start (the only other kind this page decides in place).
      const wz = view?.type === "work_zone_proposal" ? view : null;
      const bot = wz?.agent.displayName ?? agent;
      return {
        approved: {
          title: "Start this session?",
          body: wz
            ? proposalStartText({
                runtime: wz.runtime.label || "The runtime",
                bot,
                project: wz.project.name,
                device: wz.device.name,
              })
            : "",
          confirm: "Start session",
          note: false,
        },
        denied: {
          title: "Dismiss this proposal?",
          body: `No session starts. ${bot} is told you dismissed it.`,
          confirm: "Dismiss",
          note: true,
        },
      };
    }
  }
}

/**
 * The in-chat card's toast once the server took the decision (UI-SPEC § 3.4 "Decided here"), by the status it answered:
 * a request approved but not applied (`failed`) says why in the kind's words.
 */
function decidedToast(
  ctx: CopyContext,
  outcome: "approved" | "denied",
  status: string | null | undefined,
  resultCode: string | null | undefined,
): void {
  const { approval, detail, agent } = ctx;
  const view = detail?.view ?? null;
  const title = approval.headline?.title ?? "Approval request";
  switch (approval.kind) {
    case "work_project.create":
    case "work_project.update":
      if (outcome === "denied") toast("Proposal cancelled.");
      else if (status === "failed") toast.error("Couldn’t apply the project change.");
      else
        toast.success(approval.kind === "work_project.create" ? "Creating the project…" : "Project updated.");
      return;
    case "tool.call":
      if (outcome === "approved") toast.success(`Approved. ${agent} runs it once.`);
      else toast(`Denied. ${agent} won't run it.`);
      return;
    case "memory.write":
      if (outcome === "denied") toast("Proposal denied");
      else if (status === "failed") toast.error(failedReason(resultCode, agent));
      else toast.success(view?.type === "memory_proposal" ? `Applied to ${view.proposal.path}` : "Applied.");
      return;
    case "automation.create": {
      const draft = view?.type === "automation_draft" ? view : null;
      const name = draft?.draft.name ?? quotedName(title);
      const firstRun = draft ? fieldOf(draft.fields, "First run") : null;
      if (outcome === "denied") toast("Discarded.");
      else if (status === "failed") {
        const conversation = (draft && fieldOf(draft.fields, "Deliver to")) ?? "this conversation";
        toast.error(automationFailedText(resultCode, draft?.draft.agent.displayName ?? agent, conversation));
      } else toast.success(firstRun ? `Created “${name}”. First run ${firstRun}.` : `Created “${name}”.`);
      return;
    }
    default: {
      const wz = view?.type === "work_zone_proposal" ? view : null;
      if (outcome === "denied") toast(wz?.finding ? "Discarded" : "Proposal dismissed");
      else if (status === "failed")
        toast.error(wz ? failedStartText(resultCode, wz) : "Couldn't start the session.");
      else if (status === "approved")
        toast(`Asked the owner of ${wz?.device.name ?? "the device"} to allow it`);
      else toast.success(`Session started on ${wz?.device.name ?? "the device"}`);
    }
  }
}

const ACTION =
  "h-auto min-w-0 whitespace-normal py-2 [overflow-wrap:anywhere] max-lg:min-h-11 max-lg:min-w-11";

/** Open → the 07.5 review (or a profile's card): the only action of a kind that needs more than a yes or a no (D-03). */
export function quorumAction(progress: ApprovalSummary["quorum"]) {
  if (!progress?.canDecide || progress.state !== "pending") return null;
  return progress.requesterConfirmation?.canConfirm ? "Review and confirm" : "Review and vote";
}
function OpenLink({ href, label = "Review request" }: { href: string; label?: string | undefined }) {
  return (
    <Link
      href={href}
      data-testid="approval-item-open"
      className={cn(buttonVariants({ variant: "outline", size: "sm" }), ACTION, "ml-auto max-md:w-full")}
    >
      <ArrowUpRight />
      {label}
    </Link>
  );
}

/**
 * 07.26-32 (D-61, U-14, UI-SPEC § 7.5): Review → the connector proposal's review sheet, opened in place over Approvals
 * by the page. Approving needs a test there, so a proposal is never decided inline. 07.27 (D-46, UI-SPEC § 6.4): a
 * skill version to publish opens the skill review sheet the same way (`gavel`: its leading glyph).
 */
function ReviewButton({ onReview, gavel = false }: { onReview: () => void; gavel?: boolean }) {
  return (
    <Button
      size="sm"
      variant="outline"
      className={cn(ACTION, "ml-auto max-md:w-full")}
      data-testid="approval-item-review"
      onClick={onReview}
    >
      {gavel ? <Gavel /> : null}
      Review
      {gavel ? null : <ArrowRight />}
    </Button>
  );
}

/**
 * The decision buttons of one item: the card's review link (memory, Work Zone), the deny side (`outline`) and the
 * approve side (default). Phones: the decisions first, each half the width, the review link under them (DOM order
 * follows what is seen, never CSS `order`). While deciding, the pressed button spins and every button is disabled. A
 * blocked approve (Work Zone Start) stays focusable, `aria-disabled` and described by its visible reason.
 */
export function DecisionButtons({
  id,
  labels,
  deciding,
  blockedBy,
  desktop,
  onAsk,
  approveRef,
  denyRef,
}: {
  id: string;
  labels: KindLabels;
  deciding: "approved" | "denied" | null;
  /** The id of the visible reason a blocked approve is described by; null when it may be pressed. */
  blockedBy: string | null;
  desktop: boolean;
  onAsk: (outcome: "approved" | "denied") => void;
  approveRef?: RefObject<HTMLButtonElement | null>;
  denyRef?: RefObject<HTMLButtonElement | null>;
}) {
  const busy = deciding !== null;
  const ApproveIcon = labels.icon;
  const review = labels.review ? (
    <Link
      href={labels.review.href(id)}
      data-testid="approval-item-review"
      className={cn(buttonVariants({ variant: "ghost", size: "sm" }), ACTION, "max-md:w-full")}
    >
      <ArrowUpRight />
      {labels.review.label}
    </Link>
  ) : null;
  return (
    <div className="ml-auto flex flex-wrap items-center gap-2 max-md:w-full">
      {desktop ? review : null}
      <Button
        ref={denyRef}
        size="sm"
        variant="ghost"
        className={cn(ACTION, "max-md:flex-1")}
        data-testid="approval-item-deny"
        disabled={busy}
        onClick={() => onAsk("denied")}
      >
        {deciding === "denied" ? <Spinner /> : <X />}
        {labels.deny}
      </Button>
      <Button
        ref={approveRef}
        size="sm"
        className={cn(ACTION, "max-md:flex-1 aria-disabled:cursor-not-allowed aria-disabled:opacity-50")}
        data-testid="approval-item-approve"
        disabled={busy}
        aria-disabled={blockedBy ? true : undefined}
        aria-describedby={blockedBy ?? undefined}
        onClick={() => (blockedBy ? undefined : onAsk("approved"))}
      >
        {deciding === "approved" ? <Spinner /> : <ApproveIcon />}
        {labels.approve}
      </Button>
      {desktop ? null : review}
    </div>
  );
}

/**
 * What a refused decision means for the item (UI-SPEC § 3.4): someone decided first (`already`), it expired, its action
 * changed since it was listed, or the viewer may no longer decide it. Each is shown on the item in words.
 */
export type ItemOutcomeKind = "already" | "expired" | "changed" | "not_yours";

/** Every way a decision can fail: an item outcome, the browser offline, or anything else (a toast; the item stays). */
export type DecisionFailure = ItemOutcomeKind | "offline" | "error";

/** What the decision ended in, for the item: it leaves (decided here) or shows why it could not be decided. */
export type ItemDecisionResult = "decided" | ItemOutcomeKind;

/** The words of each outcome, on the item and in the page's status node. */
export const OUTCOME_WORDS: Readonly<Record<ItemOutcomeKind, string>> = {
  already: "Already decided",
  expired: "Expired",
  changed: "This request changed. Open it to review again.",
  not_yours: "You can't decide this anymore.",
};

export const OFFLINE_TEXT = "You're offline. Try again when you're back online.";
export const SAVE_FAILED_TEXT = "Couldn't save the decision. Try again.";

/**
 * A refused decision as an item outcome. Both routes answer with the approval's own codes (the card route decides
 * through the approval module, see `cardDecisionError`), so one mapping serves both. Local on purpose: the review's
 * `decisionError` in `components/approvals/` stays as it is (D-28).
 */
export function itemOutcomeOf(err: unknown): DecisionFailure {
  if (!isApiError(err)) return "error";
  if (err.isNetwork) return "offline";
  if (err.status === 409) {
    switch (err.code) {
      case "approval_already_decided":
        return "already";
      case "approval_expired":
        return "expired";
      case "approval_action_changed":
        return "changed";
    }
  }
  if (err.status === 403) return "not_yours";
  return "error";
}

const OUTCOME_LINE: Readonly<
  Record<Exclude<ItemOutcomeKind, "changed">, { icon: LucideIcon; testId: string }>
> = {
  already: { icon: CircleCheck, testId: "approval-item-already" },
  expired: { icon: Hourglass, testId: "approval-item-expired" },
  not_yours: { icon: Ban, testId: "approval-item-not-yours" },
};

/**
 * The line that replaces an item's decisions after a refused decision. Already decided, Expired and "You can't decide
 * this anymore." stand alone (the item leaves 3 s later); a changed request keeps Open to its review and never offers
 * Approve again (the request is never decided by itself). Focusable (`tabIndex=-1`) so focus can land on it.
 */
export function ItemOutcome({
  outcome,
  id,
  ref,
}: {
  outcome: ItemOutcomeKind;
  id: string;
  ref?: Ref<HTMLDivElement>;
}) {
  if (outcome === "changed") {
    return (
      <div
        ref={ref}
        tabIndex={-1}
        data-testid="approval-item-changed"
        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 outline-none max-md:w-full"
      >
        <p className="min-w-0 flex-1 text-[13px] text-muted-foreground">{OUTCOME_WORDS.changed}</p>
        <Link
          href={openHrefOf(id)}
          data-testid="approval-item-open"
          className={cn(buttonVariants({ variant: "outline", size: "sm" }), ACTION, "max-md:w-full")}
        >
          <ArrowUpRight />
          Open
        </Link>
      </div>
    );
  }
  const { icon: Icon, testId } = OUTCOME_LINE[outcome];
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-testid={testId}
      className="flex min-h-8 min-w-0 items-center gap-1.5 font-medium text-[13px] outline-none"
    >
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      {OUTCOME_WORDS[outcome]}
    </div>
  );
}

/** Whether the confirmation may decide yet: nothing to wait for (null), or the request's detail. */
export type DetailGate =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "changed" }
  | { state: "ready" };

export interface DecisionConfirmViewProps {
  folderReview?: ReactNode;
  outcome: "approved" | "denied";
  copy: DialogCopy;
  duration?: import("react").ReactNode;
  /** "Values {Agent} will send". */
  agent: string;
  approveIcon: LucideIcon;
  gate: DetailGate | null;
  /** The exact canonical arguments of a tool call, once its detail is shown. */
  values: { json: string; bytes: number } | null;
  failedText: string;
  openHref: string;
  /** Why approve is unavailable now (Work Zone Start), shown and keeping the confirm button disabled. */
  block: string | null;
  note: string;
  onNote: (note: string) => void;
  noteId: string;
  busy: boolean;
  cancelRef?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

/** The note counter shows from this many characters (the card's). */
const NOTE_COUNTED = 200;

/**
 * The inside of an item's confirmation (UI-SPEC § 3.3 "Confirmation"): the in-chat card's title, sentence, optional
 * note (280, counter from 200) and buttons, Cancel focused first. Approving a tool call shows the exact values the agent
 * will send (`ArgumentsView` in a bounded region) and the confirm button stays disabled until they are on screen (U-2):
 * a skeleton while they load, Open to the review when they cannot be loaded or the request changed since.
 */
export function DecisionConfirmView({
  folderReview,
  outcome,
  copy,
  duration,
  agent,
  approveIcon: ApproveIcon,
  gate,
  values,
  failedText,
  openHref,
  block,
  note,
  onNote,
  noteId,
  busy,
  cancelRef,
  onCancel,
  onConfirm,
}: DecisionConfirmViewProps) {
  const approving = outcome === "approved";
  const waiting = gate !== null && gate.state !== "ready";
  const blocked = approving && block !== null;
  const counted = note.length >= NOTE_COUNTED;
  const open = (
    <Link
      href={openHref}
      data-testid="approval-item-open"
      className={cn(buttonVariants({ variant: "outline", size: "sm" }), ACTION, "shrink-0")}
    >
      <ArrowUpRight />
      Open
    </Link>
  );
  return (
    <>
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        {copy.body ? (
          <DialogDescription>{copy.body}</DialogDescription>
        ) : gate?.state === "loading" ? (
          <Skeleton className="h-4 w-4/5" />
        ) : null}
      </DialogHeader>
      {gate?.state === "loading" ? <Skeleton className="h-24" /> : null}
      {gate?.state === "failed" || gate?.state === "changed" ? (
        <div
          data-testid="approval-item-values-unavailable"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-3 py-2.5"
        >
          <p className="min-w-0 flex-1 text-[13px] text-muted-foreground">
            {gate.state === "failed" ? failedText : OUTCOME_WORDS.changed}
          </p>
          {open}
        </div>
      ) : null}
      {folderReview}
      {values ? (
        <div
          role="region"
          aria-label={`Values ${agent} will send`}
          data-testid="approval-item-values"
          className="max-h-64 overflow-auto rounded-lg bg-muted/50 p-3 dark:bg-white/[0.03]"
        >
          <ArgumentsView json={values.json} bytes={values.bytes} />
        </div>
      ) : null}
      {blocked && gate?.state === "ready" ? (
        <p className="text-[13px] text-muted-foreground">{block}</p>
      ) : null}
      {approving && !waiting ? duration : null}
      {copy.note ? (
        <div className="grid gap-2">
          <Label htmlFor={noteId}>Note (optional)</Label>
          <Textarea
            id={noteId}
            data-testid="approval-item-note-input"
            value={note}
            maxLength={APPROVAL_NOTE_MAX}
            rows={3}
            className="min-h-20"
            placeholder={copy.placeholder}
            aria-describedby={counted ? `${noteId}-count` : undefined}
            disabled={busy}
            onChange={(e) => onNote(e.target.value)}
          />
          {counted ? (
            <p
              id={`${noteId}-count`}
              data-testid="approval-item-note-count"
              className="justify-self-end text-muted-foreground text-xs tabular-nums"
            >
              {note.length}/{APPROVAL_NOTE_MAX}
            </p>
          ) : null}
        </div>
      ) : null}
      <DialogFooter className="max-sm:flex-col sm:flex-wrap pb-[env(safe-area-inset-bottom)]">
        <Button ref={cancelRef} variant="outline" className={ACTION} disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant={approving ? "default" : "destructive"}
          className={ACTION}
          disabled={busy || waiting || blocked}
          data-testid="approval-item-confirm-submit"
          onClick={onConfirm}
        >
          {busy ? <Spinner /> : approving ? <ApproveIcon /> : <X />}
          {copy.confirm}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * One approval item's decisions (07.24 D-03; UI-SPEC § 3.3): the kind's own labels, its card's confirmation and its
 * card's route (`decideCard` with a pointer, `useDecideApproval` without one), always with the summary's `actionHash`
 * so the server refuses anything that changed since. `decision: "open"`, or a kind this page does not know, only opens.
 *
 * `onOutcome` reports the end once the confirmation has closed: `decided` (the kind's success toast was shown) or the
 * item outcome of a refused decision; offline and other failures are a toast and the buttons return. `onActive` is
 * true while a confirmation is open or a decision is in flight, so the page keeps the item on screen meanwhile.
 */
export function ApprovalItemDecision({
  item,
  desktop = true,
  onOutcome,
  onActive,
  onReview,
}: {
  item: InboxApprovalItem;
  desktop?: boolean;
  onOutcome: (result: ItemDecisionResult) => void;
  onActive?: (active: boolean) => void;
  /**
   * 07.26-32: opens a `connector.add` (07.27: `skill.publish`) item's review sheet in place; without it the item only
   * opens (fail closed).
   */
  onReview?: ((item: InboxApprovalItem) => void) | undefined;
}) {
  // 07.26-32 (D-61, C2): a profile is decided on its card, a connector proposal in its review sheet; never inline.
  // The exact change is available only on the separately authorized review.
  if (item.approval.kind === "agent.delegate_change") return <OpenLink href={openHrefOf(item.approval.id)} />;
  if (item.approval.kind === "connector.add" && onReview) {
    return <ReviewButton onReview={() => onReview(item)} />;
  }
  // 07.27 (D-46, UI-SPEC § 6.4): a skill version to publish in the skill review sheet; a skill to save on its card.
  if (item.approval.kind === "skill.publish" && onReview) {
    return <ReviewButton gavel onReview={() => onReview(item)} />;
  }
  if (item.approval.quorum) {
    const label = quorumAction(item.approval.quorum);
    return label && item.approval.kind === "tool.call" ? (
      <PrivateQuorumReview pointer={item.approval} label={label} onActive={onActive} />
    ) : (
      <OpenLink href={itemOpenHref(item)} label={label ?? "Review request"} />
    );
  }
  let labels = decisionLabelsOf(item.approval.kind);
  if (
    labels &&
    item.approval.kind === "work_project.update" &&
    item.approval.headline?.title.startsWith("Add ")
  )
    labels = { ...labels, approve: "Add folder" };
  const open = <OpenLink href={itemOpenHref(item)} label={item.approval.headline?.open?.label} />;
  if (labels && item.approval.kind === "work_zone.start")
    return <WorkZoneDecision {...{ item, labels, desktop, onOutcome, onActive }} open={open} />;
  if (item.decision === "open" || !labels) return open;
  const props = { item, labels, desktop, onOutcome, onActive };
  return <InlineDecision {...props} block={null} />;
}

type InlineProps = {
  item: InboxApprovalItem;
  labels: KindLabels;
  desktop: boolean;
  onOutcome: (result: ItemDecisionResult) => void;
  onActive?: ((active: boolean) => void) | undefined;
};

/**
 * Work Zone Start (UI-SPEC § 3.3): the proposal's detail is read at once, and Start stays `aria-disabled` with the
 * card's visible reason while the device (live from `useDevices`), its runtime or the project blocks it. The API decides
 * again on Start whatever this says.
 *
 * ADR-0181: an order the list may not decide only opens. A finding of a review is the exception (ADR-0173): the item
 * itself shows all of its order, read from the review, so it is answered here, in one press, on the review's route.
 */
function WorkZoneDecision({ open, ...props }: InlineProps & { open: ReactNode }) {
  useWorkZoneOrgSync();
  const approval = props.item.approval;
  const detail = useApproval(approval.id);
  const devices = useDevices();
  const view = detail.data?.view.type === "work_zone_proposal" ? detail.data.view : null;
  let block: string | null = null;
  if (view) {
    const live = devices.data?.find((d) => d.id === view.device.id) ?? null;
    const device = deviceStateOf(view, live, devices.isSuccess);
    const blocked = liveStartBlock(view, device, approval.viewerCan.includes("decide"));
    block = blocked ? startBlockedText(blocked, view, device) : null;
  }
  if (view?.finding && detail.data?.actionHash === approval.actionHash)
    return <InlineDecision {...props} labels={FINDING_LABELS} block={block} oneTap read />;
  if (props.item.decision === "open") return open;
  return <InlineDecision {...props} block={block} />;
}

/** If the dialog never reports its close (no animation event), the item still gets its result after this long. */
const REPORT_FALLBACK_MS = 600;

function InlineDecision({
  item,
  labels,
  desktop,
  block,
  oneTap = false,
  read = false,
  onOutcome,
  onActive,
}: InlineProps & {
  /** No confirmation: the press decides. */
  oneTap?: boolean;
  /** The whole action is on the item, loaded from the review: the decision goes there. */
  read?: boolean;
  /** Why approve is unavailable now, in words (Work Zone Start); null when it may be pressed. */
  block: string | null;
}) {
  const qc = useQueryClient();
  const decide = useDecideApproval();
  const meId = useMe({ enabled: false }).data?.user.id ?? null;
  const reasonId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const pressedRef = useRef<HTMLButtonElement>(null);
  // The end of the last decision, reported to the item once the confirmation has closed (focus is settled by then).
  const resultRef = useRef<ItemDecisionResult | null>(null);
  const reportedRef = useRef(true);
  const fallbackRef = useRef<number | null>(null);
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  // The button that opened the confirmation: it spins while the decision is in flight.
  const [pressed, setPressed] = useState<"approved" | "denied" | null>(null);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<ApprovalScope>("once");
  const approval = item.approval;
  const eager = approval.kind === "work_zone.start";
  // The detail is read once a confirmation first opens, and kept (Work Zone: at once, for its Start block).
  const detail = useApproval(pressed || eager ? approval.id : null);
  const agent =
    approval.headline?.agent?.displayName ??
    (approval.requestedBy.agentId ? approval.requestedBy.displayName : "The agent");
  const [note, setNote] = useState("");
  const noteId = useId();
  const ctx: CopyContext = { approval, detail: detail.data ?? null, agent, meId };
  const copy = confirmCopyOf(ctx);
  // The dialog keeps the last outcome's words while it closes.
  const shown = asking ?? pressed ?? "approved";
  // U-2: approving a tool call (or starting a session) waits for the request's detail, and only for the same action
  // the item was listed with: a newer hash means it changed since, and the item never decides values it did not show.
  let gate: DetailGate | null = null;
  if (shown === "approved" && NEEDS_DETAIL.has(approval.kind)) {
    if (detail.isError) gate = { state: "failed" };
    else if (!detail.isSuccess) gate = { state: "loading" };
    else if (detail.data.actionHash !== approval.actionHash) gate = { state: "changed" };
    else gate = { state: "ready" };
  }
  const toolView = detail.data?.view.type === "tool_call" ? detail.data.view : null;
  if (gate?.state === "ready" && approval.kind === "tool.call" && !toolView) gate = { state: "changed" };
  const folder = useFolderReview(
    detail.data,
    toolView,
    meId,
    asking === "approved" && gate?.state === "ready",
  );
  const values =
    !folder.required && gate?.state === "ready" && toolView
      ? { json: toolView.argumentsJson, bytes: toolView.argumentsBytes }
      : null;

  const ask = (outcome: "approved" | "denied") => {
    pressedRef.current = outcome === "approved" ? approveRef.current : denyRef.current;
    if (fallbackRef.current !== null) window.clearTimeout(fallbackRef.current);
    fallbackRef.current = null;
    resultRef.current = null;
    reportedRef.current = false;
    onActive?.(true);
    setNote("");
    setScope("once");
    setPressed(outcome);
    if (oneTap) void confirm(outcome);
    else setAsking(outcome);
  };

  const close = () => {
    setAsking(null);
    if (oneTap) {
      report();
      return;
    }
    if (fallbackRef.current === null) fallbackRef.current = window.setTimeout(report, REPORT_FALLBACK_MS);
  };

  /** Once per confirmation: the result (if any) to the item, then the item may leave the page's hold. */
  const report = () => {
    if (reportedRef.current) return;
    reportedRef.current = true;
    const result = resultRef.current;
    if (result) onOutcome(result);
    onActive?.(false);
  };

  const confirm = async (outcome: "approved" | "denied") => {
    if (!oneTap && outcome === "approved" && (folder.blocked || (gate && gate.state !== "ready"))) return;
    const target: DecisionTarget = read ? { kind: "approval", id: approval.id } : inboxDecisionTarget(item);
    const sent = copy[outcome].note ? note.trim() || undefined : undefined;
    setBusy(true);
    try {
      let status: string | null | undefined;
      let resultCode: string | null | undefined;
      if (target.kind === "card") {
        const decided: AgentCard = await decideCard(qc, target.messageId, {
          outcome,
          actionHash: approval.actionHash,
          ...scopeRequest(outcome, scope),
          note: sent,
        });
        status = decided.approval?.status;
        resultCode = decided.approval?.resultCode;
      } else {
        const decided = await decide.mutateAsync({
          id: approval.id,
          outcome,
          actionHash: approval.actionHash,
          ...scopeRequest(outcome, scope),
          ...(sent ? { note: sent } : {}),
        });
        status = decided.status;
        resultCode = decided.resultCode;
      }
      resultRef.current = "decided";
      if (scope !== "once" && outcome === "approved" && status !== "failed")
        toast.success(approvalReceipt(scope));
      else decidedToast(ctx, outcome, status, resultCode);
    } catch (err) {
      const failure = itemOutcomeOf(err);
      if (failure === "offline") toast.error(OFFLINE_TEXT);
      else if (failure === "error") toast.error(SAVE_FAILED_TEXT);
      else resultRef.current = failure;
      // Offline or another failure: the buttons return. An outcome replaces them once the dialog has closed.
      if (failure === "offline" || failure === "error") setBusy(false);
    } finally {
      close();
      // The server is the truth either way: a decided, expired or changed request leaves or updates on refetch.
      if (target.kind === "card") void qc.invalidateQueries({ queryKey: inboxKeys.all });
    }
  };

  return (
    <>
      <DecisionButtons
        id={approval.id}
        labels={labels}
        deciding={busy ? pressed : null}
        blockedBy={block ? reasonId : null}
        desktop={desktop}
        onAsk={ask}
        approveRef={approveRef}
        denyRef={denyRef}
      />
      {block ? (
        <p
          id={reasonId}
          data-testid="approval-item-blocked"
          className="basis-full text-[12px] text-muted-foreground"
        >
          {block}
        </p>
      ) : null}
      <Dialog
        open={asking !== null}
        onOpenChange={(o) => !busy && !o && close()}
        onOpenChangeComplete={(open) => (open ? undefined : report())}
      >
        <DialogContent
          data-testid="approval-item-confirm"
          data-outcome={shown}
          initialFocus={cancelRef}
          // Back to the pressed button, unless the decision ended: the item then leaves or shows its outcome, and
          // focus moves with it (the page, the item).
          finalFocus={() => (resultRef.current ? false : (pressedRef.current ?? true))}
        >
          <DecisionConfirmView
            outcome={shown}
            copy={
              scope !== "once" && toolView && shown === "approved"
                ? {
                    ...copy[shown],
                    body: `${agent} can repeat ${shortToolName(toolView.tool)} with exactly these values. ${runsWithText(toolView, meId)}`,
                  }
                : copy[shown]
            }
            duration={
              toolView && gate?.state === "ready" ? (
                <>
                  <ApprovalPrediction shadow={detail.data?.shadow} />
                  <ApprovalDuration
                    busy={busy}
                    scopes={detail.data?.reusableScopes}
                    value={scope}
                    onChange={setScope}
                  />
                </>
              ) : null
            }
            agent={agent}
            approveIcon={labels.icon}
            gate={gate}
            values={values}
            folderReview={shown === "approved" && gate?.state === "ready" ? folder.content : null}
            failedText={
              approval.kind === "tool.call"
                ? "Couldn't load the values. Open it to review."
                : "Couldn't load the proposal. Open it to review."
            }
            openHref={openHrefOf(approval.id)}
            block={folder.blocked && shown === "approved" ? "Review the file before approving." : block}
            note={note}
            onNote={setNote}
            noteId={noteId}
            busy={busy}
            cancelRef={cancelRef}
            onCancel={close}
            onConfirm={() => (asking ? void confirm(asking) : undefined)}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
