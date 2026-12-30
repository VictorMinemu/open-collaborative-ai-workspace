"use client";

import type { ApprovalScope } from "@ocw/contracts";
import {
  APP_COMPANY_KIND,
  APP_SHARE_KIND,
  APPROVAL_NOTE_MAX,
  type ApprovalDetail,
  type ApprovalOrigin,
  type ApprovalRequestStatus,
  type ApprovalWorkCall,
  connectText,
  type InboxItem,
  inboxItemId,
  MINI_APP_APPROVAL_KINDS,
  SETTINGS_CHANGE_KIND,
  type ToolCallApprovalView,
  type WhatsAppSendCardView,
  type WorkZoneProposalView as WorkZoneProposal,
} from "@ocw/contracts";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CircleCheck,
  CircleSlash,
  CircleX,
  Hand,
  Hash,
  Hourglass,
  type LucideIcon,
  MessageSquare,
  Play,
  RotateCcw,
  TriangleAlert,
  X,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ApprovalDuration,
  ApprovalPrediction,
  approvalReceipt,
  scopeRequest,
} from "@/components/approvals/approval-duration";
import { FieldsView } from "@/components/approvals/fields-view";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { sendLanguageOf, WhatsAppSendCard, WhatsAppSendView } from "@/components/chat/whatsapp-send-view";
import { EmptyState } from "@/components/common/empty-state";
import { useFolderReview } from "@/components/local-folders/folder-write-review";
import { MiniAppApprovalView } from "@/components/mini-apps/mini-app-approval";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useToastClearance } from "@/hooks/use-toast-clearance";
import { accountName } from "@/lib/account-name";
import { isApiError } from "@/lib/api";
import { isProtectedReview } from "@/lib/approval-cache";
import {
  decisionDate,
  MEMORY_KINDS,
  proposalAge,
  useApproval,
  useDecideApproval,
  useReviewUpdates,
} from "@/lib/approval-queries";
import { clockFormat } from "@/lib/clock";
import { emailDraft, leaveRevision } from "@/lib/email-revision";
import { useInbox } from "@/lib/inbox-queries";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { sessionHref } from "@/lib/work-zone-routes";
import { useDevices } from "@/lib/workzone-queries";
import { browserLanguage } from "../chat/connect-card";
import { ConnectorCallItem } from "../work-zone/connector-rows";
import { RUNTIMES } from "../work-zone/meta";
import { ApprovalOutcomeReport } from "./approval-permissions";
import { DelegatedChangeActions, DelegatedChangeView } from "./delegated-change";
import { emailAction } from "./email-provider";
import { LookupReview } from "./lookup-review";
import { matchesPrivateReview, QuorumProgress, type ReviewPointer } from "./quorum-progress";
import { ReviseEmail } from "./revise-email";
import { browserNotUsedText, shortToolName, ToolCallView, waitingFor } from "./tool-call-view";
import {
  askAgainText,
  type DeviceStateKind,
  deviceStateOf,
  failedStartText,
  liveStartBlock,
  runtimeAccountOf,
  startBlockedText,
  WorkZoneProposalView,
  waitingForOwnerText,
} from "./work-zone-proposal-view";

export { approvalWho } from "./tool-call-view";

/**
 * One request's review in `/approvals` (Phase 07.5, D-03, D-04, APPROVE-02, APPROVE-03, UI-SPEC Surface 2): the header
 * (title, status pill, "{bot} for {person}", origin, age, expiry), the kind's body, and a sticky footer with the
 * decision, the waiting line or the decision line. Dispatches on `view.type`: `work_zone_proposal` (07.5-12) and
 * `tool_call` (07.5-13, `ToolCallView`). Every decision asks first and sends the hash of the view on screen (T-07.5-12-02); buttons follow
 * the API's `viewerCan` and `startBlocked`, and the API decides again (T-07.5-12-03). A request the viewer may not
 * open is the shared not-found state (T-07.5-12-04).
 */

// ---------------------------------------------------------------- copy

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Expires in 23 h" (≥ 1 h), "Expires in 12 min" (< 1 h), "Expired" (UI-SPEC "Timer"). */
export function expiresIn(iso: string, now: number = Date.now()): string {
  const left = new Date(iso).getTime() - now;
  if (left <= 0) return "Expired";
  if (left < HOUR) return `Expires in ${Math.max(1, Math.ceil(left / MINUTE))} min`;
  if (left <= 2 * DAY) return `Expires in ${Math.floor(left / HOUR)} h`;
  return `Expires in ${Math.floor(left / DAY)} days`;
}

/** Minutes left when a pending request has under one hour, else null (the row's amber "Expires in {n} min"). */
export function expiringMinutes(iso: string, now: number = Date.now()): number | null {
  const left = new Date(iso).getTime() - now;
  if (left <= 0 || left >= HOUR) return null;
  return Math.max(1, Math.ceil(left / MINUTE));
}

/** "just now", "5 minutes ago", "2 hours ago", "3 days ago": the age as a row's accessible name says it. */
export function ageWords(iso: string, now: number = Date.now()): string {
  const ms = Math.max(0, now - new Date(iso).getTime());
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"} ago`;
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return unit(Math.floor(ms / MINUTE), "minute");
  if (ms < DAY) return unit(Math.floor(ms / HOUR), "hour");
  return unit(Math.floor(ms / DAY), "day");
}

/** Where the bot asked, short (rows): "ops", "DM", "Group DM", "AI chat". */
export function originText(origin: ApprovalOrigin | null | undefined): string | null {
  if (!origin) return null;
  switch (origin.kind) {
    case "dm":
      return "DM";
    case "group":
      return "Group DM";
    case "ai_chat":
      return "AI chat";
    default:
      return origin.name ?? "a channel";
  }
}

export const originIcon = (origin: ApprovalOrigin | null | undefined): LucideIcon =>
  origin?.kind === "channel" || origin?.kind === "thread" ? Hash : MessageSquare;

/** "Scout for you" when the viewer asked, else the server's "{bot} for {person}". */
export function requesterText(
  item: Pick<ApprovalDetail, "requestedBy" | "headline">,
  meId: string | null,
): string {
  const bot = item.headline?.agent?.displayName;
  if (bot && meId && item.requestedBy.userId === meId) return `${bot} for you`;
  return item.headline?.requester || item.requestedBy.displayName;
}

/**
 * The line a viewer who cannot decide sees (UI-SPEC "Non-decider footer"). "You can't approve your own request." is
 * added only when the viewer asked and the API gives them no decision right: self-approval follows the decision right
 * (ADR-0023 §15 as amended, 07.5-07), so a requester who holds it simply decides.
 */
export function waitingLine(
  detail: Pick<ApprovalDetail, "requestedBy" | "viewerCan">,
  meId: string | null,
  waitingFor: string,
): string {
  const own = meId !== null && detail.requestedBy.userId === meId;
  const base = `Waiting for ${waitingFor}.`;
  return own && !detail.viewerCan.includes("decide") ? `${base} You can't approve your own request.` : base;
}

// ---------------------------------------------------------------- status pill

type Pill = { label: string; tone: string; icon: LucideIcon | "dot" | "spinner" };

const TONE = {
  pending: "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300",
  running: "bg-primary/10 text-primary dark:bg-primary/20 dark:text-blue-200",
  done: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300",
  failed: "bg-red-100 text-red-800 dark:bg-red-400/15 dark:text-red-300",
  closed: "bg-muted text-muted-foreground",
} as const;

/**
 * The pill of a request (UI-SPEC "States", R6): Work Zone proposals read Proposed · Waiting for owner · Started · Dismissed ·
 * Failed · Expired; actions Pending · Approved · Used · Not used (an approved grant past its use window) · Denied ·
 * Expired; any other kind the 07.2 labels.
 */
export function pillOf(
  kind: string,
  status: ApprovalRequestStatus,
  useBy: string | null | undefined = null,
  now: number = Date.now(),
): Pill {
  const wz = kind === "work_zone.start";
  const action = kind === "tool.call";
  switch (status) {
    case "pending":
      return { label: wz ? "Proposed" : "Pending", tone: TONE.pending, icon: "dot" };
    case "approved":
      // ADR-0154: an approved start is one the owner of the device still has to allow.
      if (wz) return { label: "Waiting for owner", tone: TONE.pending, icon: "dot" };
      if (action && useBy && new Date(useBy).getTime() < now)
        return { label: "Not used", tone: TONE.closed, icon: Hourglass };
      return {
        label: "Approved",
        tone: action ? TONE.running : TONE.done,
        icon: action ? "dot" : CircleCheck,
      };
    case "applied":
      return { label: wz ? "Started" : action ? "Used" : "Applied", tone: TONE.done, icon: CircleCheck };
    case "denied":
      return wz
        ? { label: "Dismissed", tone: TONE.closed, icon: CircleSlash }
        : { label: "Denied", tone: TONE.closed, icon: CircleX };
    case "failed":
      return { label: "Failed", tone: TONE.failed, icon: CircleX };
    case "expired":
      return { label: "Expired", tone: TONE.closed, icon: Hourglass };
  }
}

export function ApprovalPill({
  kind,
  status,
  useBy,
  finding = false,
  className,
  announce = false,
}: {
  kind: string;
  status: ApprovalRequestStatus;
  useBy?: string | null;
  /** ADR-0186: found by a mini app's review, whose No is Discard. */
  finding?: boolean;
  className?: string;
  /** The review header's pill is a status (`role="status"`); row pills are plain text. */
  announce?: boolean;
}) {
  const plain = pillOf(kind, status, useBy);
  const p = finding && status === "denied" ? { ...plain, label: "Discarded" } : plain;
  const Icon = p.icon === "dot" || p.icon === "spinner" ? null : p.icon;
  return (
    <span
      data-testid="approval-status"
      data-status={status}
      {...(announce ? { role: "status", "aria-label": `Status: ${p.label}` } : {})}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 font-medium text-xs",
        p.tone,
        className,
      )}
    >
      {Icon ? (
        <Icon aria-hidden className="size-3.5 shrink-0" />
      ) : p.icon === "spinner" ? (
        <Spinner className="size-3.5" />
      ) : (
        <span
          aria-hidden
          className={cn(
            "inline-flex size-1.5 shrink-0 rounded-full",
            status === "pending" ? "bg-amber-500" : "bg-primary",
          )}
        />
      )}
      {p.label}
    </span>
  );
}

// ---------------------------------------------------------------- page states

const REVIEW_COLUMN = "mx-auto grid w-full min-w-0 max-w-[880px] gap-6 px-6 py-6 max-md:px-4";

function ReviewSkeleton() {
  return (
    <div data-testid="approval-loading" aria-busy className={REVIEW_COLUMN}>
      <div className="grid gap-2">
        <Skeleton className="h-6 w-2/3 motion-reduce:animate-none" />
        <Skeleton className="h-3.5 w-1/2 motion-reduce:animate-none" />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Skeleton className="h-20 motion-reduce:animate-none" />
        <Skeleton className="h-20 motion-reduce:animate-none" />
      </div>
      <div className="grid gap-2">
        {["w-1/3", "w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5"].map((w) => (
          <Skeleton key={w} className={cn("h-3.5 motion-reduce:animate-none", w)} />
        ))}
      </div>
      <div className="grid gap-1.5 rounded-lg border p-4">
        {["w-1/4", "w-1/2", "w-2/3", "w-1/2", "w-3/5", "w-2/5", "w-1/3", "w-1/5"].map((w, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder lines
          <Skeleton key={`${w}-${i}`} className={cn("h-3 motion-reduce:animate-none", w)} />
        ))}
      </div>
    </div>
  );
}

/** The phone review's top bar: a 44 px "Back to approvals" and the section name (UI-SPEC "Phone at 390"). */
function BackBar({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-1 border-b px-1">
      <Button variant="ghost" size="icon" className="size-11" aria-label="Back to approvals" onClick={onBack}>
        <ArrowLeft />
      </Button>
      <span className="truncate font-semibold text-[15px]">Approvals</span>
    </div>
  );
}

export interface ApprovalReviewProps {
  id: string;
  /** Below 1024: a full screen with "Back to approvals" and a bottom action bar. */
  stacked: boolean;
  onBack?: () => void;
  /** The inbox this review belongs to (the not-found state's "Back to approvals"). */
  inboxHref: string;
  /** Polite announcements (decisions made here or elsewhere). */
  announce: (text: string) => void;
}

export function ApprovalReview({ id, stacked, onBack, inboxHref, announce }: ApprovalReviewProps) {
  const q = useApproval(id);
  useReviewUpdates(q.data, q.refetch);
  const router = useRouter();
  const back = stacked && onBack ? <BackBar onBack={onBack} /> : null;
  const memory = q.data?.kind === MEMORY_KINDS;
  const protectedReview = isProtectedReview(q.data);
  const shown = useRef<string | null>(null);
  const recovery = useRef<HTMLDivElement>(null);
  // A live refresh hides protected details immediately. If access has gone,
  // the confirmation's trigger is gone too. Recover only the review that
  // was actually on screen and never take focus from the inbox or search.
  useEffect(() => {
    if (shown.current !== id) shown.current = null;
    // A vote can replace an authorization read while the detail is hidden.
    if (q.isPending || q.isFetching || q.isPaused) return;
    const lost = q.isError && shown.current === id;
    shown.current = q.isSuccess && protectedReview ? id : null;
    if (!lost) return;
    const heading = recovery.current?.querySelector("h2");
    if (!heading) return;
    if (document.activeElement === document.body) {
      heading.tabIndex = -1;
      heading.focus();
    } else {
      announce(heading.textContent ?? "This approval is unavailable.");
    }
  }, [announce, id, protectedReview, q.isError, q.isPending, q.isFetching, q.isPaused, q.isSuccess]);
  // A memory proposal is reviewed in Memory (UI-SPEC R1): its own inbox, scope tree and diff.
  useEffect(() => {
    if (memory) router.replace(`/memory/proposals/${encodeURIComponent(id)}`);
  }, [memory, id, router]);

  if (q.isPaused && (!q.data || protectedReview)) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {back}
        <p className="p-4 text-sm" role="status">
          Reconnect to review this request.
        </p>
      </div>
    );
  }
  if (q.isPending || memory) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {back}
        <ReviewSkeleton />
      </div>
    );
  }
  if (q.isError) {
    const missing = isApiError(q.error, 404) || isApiError(q.error, 400);
    return (
      <div
        ref={recovery}
        data-testid="approval-review"
        data-state={missing ? "not-found" : "error"}
        className="flex min-h-0 min-w-0 flex-1 flex-col [&_h2:focus-visible]:rounded-sm [&_h2:focus-visible]:outline-2 [&_h2:focus-visible]:outline-ring"
      >
        {back}
        {missing ? (
          <EmptyState
            icon={Hand}
            title="This approval doesn't exist or you can't open it"
            description="It may have been removed, or it was meant for someone else."
          >
            <Link href={inboxHref} className={cn(buttonVariants({ variant: "outline" }), "max-lg:h-11")}>
              Back to approvals
            </Link>
          </EmptyState>
        ) : (
          <EmptyState icon={Hand} title="Couldn't open this approval." description="Check your connection.">
            <Button variant="outline" className="max-lg:h-11" onClick={() => void q.refetch()}>
              <RotateCcw /> Try again
            </Button>
          </EmptyState>
        )}
      </div>
    );
  }
  const detail = q.data;
  const refetch = () => q.refetch();
  if (detail.view.type === "adaptive" || detail.view.type === "delegation") {
    if (q.isFetching)
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {back}
          <ReviewSkeleton />
        </div>
      );
    const { view } = detail;
    const lookup = view.type === "adaptive";
    const state =
      detail.status !== "pending" ? "decided" : detail.viewerCan.includes("decide") ? "decide" : "waiting";
    return (
      <ReviewFrame
        key={detail.actionHash}
        detail={detail}
        title={lookup ? "Review lookup" : "Review bot change"}
        back={back}
        meta={<p className="text-muted-foreground text-xs">{lookup ? "Independent review" : "Once only"}</p>}
        testId={lookup ? "adaptive-lookup-review" : "delegated-change-review"}
        footer={
          <FooterBar stacked={stacked} state={state}>
            <DelegatedChangeActions detail={detail} refetch={q.refetch} announce={announce} />
          </FooterBar>
        }
      >
        {lookup ? <LookupReview review={view.review} /> : <DelegatedChangeView review={view.review} />}
      </ReviewFrame>
    );
  }
  if (MINI_APP_APPROVAL_KINDS.some((kind) => kind === detail.kind)) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {back}
        <MiniAppApprovalView key={detail.id} detail={detail} refetch={refetch} announce={announce} />
      </div>
    );
  }
  if (detail.quorum) return <QuorumReview key={detail.id} detail={detail} back={back} refetch={refetch} />;
  if (detail.view.type === "work_zone_proposal") {
    return (
      <WorkZoneReview
        key={detail.id}
        detail={detail}
        view={detail.view}
        stacked={stacked}
        back={back}
        refetch={refetch}
        announce={announce}
      />
    );
  }
  if (detail.view.type === "tool_call") {
    return (
      <ToolCallReview
        key={detail.id + detail.actionHash}
        detail={detail}
        view={detail.view}
        stacked={stacked}
        back={back}
        refetch={refetch}
        announce={announce}
      />
    );
  }
  // Phase 34 (D-03, UI-SPEC § 6): a WhatsApp draft, read and sent here exactly as on its card.
  if (detail.kind === "whatsapp.send" && detail.view.type === "fields")
    return (
      <WhatsAppSendReview
        key={detail.id + detail.actionHash}
        detail={detail}
        send={detail.view.whatsappSend ?? null}
        back={back}
        refetch={q.refetch}
      />
    );
  if (detail.view.type === "fields" && detail.view.call)
    return <ConnectorCallReview detail={detail} call={detail.view.call} back={back} />;
  if (
    detail.view.type === "fields" &&
    ((detail.kind === "automation.change" && detail.view.automationText) ||
      (detail.kind === "work_zone.change" && detail.view.sessionChange) ||
      detail.kind === APP_SHARE_KIND ||
      detail.kind === APP_COMPANY_KIND ||
      detail.kind === SETTINGS_CHANGE_KIND)
  ) {
    if (q.isFetching) return <ReviewSkeleton />;
    const state =
      detail.status !== "pending" ? "decided" : detail.viewerCan.includes("decide") ? "decide" : "waiting";
    return (
      <ReviewFrame
        key={detail.actionHash}
        detail={detail}
        title={detail.view.title}
        back={back}
        testId={
          detail.kind === "work_zone.change"
            ? "session-change-review"
            : detail.kind === SETTINGS_CHANGE_KIND
              ? "settings-change-review"
              : detail.kind === "automation.change"
                ? "schedule-review"
                : "app-share-review"
        }
        meta={<MetaLine detail={detail} origin={detail.headline?.origin ?? null} />}
        footer={
          <FooterBar stacked={stacked} state={state}>
            <DelegatedChangeActions detail={detail} refetch={q.refetch} announce={announce} />
          </FooterBar>
        }
      >
        <FieldsView view={detail.view} />
      </ReviewFrame>
    );
  }
  // Any other kind: the title and the generic fields, and the way to where it is decided.
  const about = detail.headline?.open ? detail.headline.context : null;
  return (
    <ReviewFrame
      detail={detail}
      title={
        detail.view.type === "memory_proposal"
          ? (detail.headline?.title ?? detail.view.proposal.path)
          : detail.view.title
      }
      back={back}
      testId="approval-review"
      meta={<MetaLine detail={detail} origin={detail.headline?.origin ?? null} />}
      footer={<WayOut detail={detail} stacked={stacked} />}
    >
      {about && about !== detail.headline?.requester ? <p className="text-sm">{about}</p> : null}
      {detail.view.type === "fields" ? <FieldsView view={detail.view} /> : null}
    </ReviewFrame>
  );
}

/**
 * Phase 34 (D-03, UI-SPEC § 6): the owner's `whatsapp.send` review. One press approves exactly the shown hash on the
 * review's own route; the body, its states and its rules are the card's (`WhatsAppSendView`).
 */
export function WhatsAppSendReview({
  detail,
  send,
  back,
  refetch,
}: {
  detail: ApprovalDetail;
  /** The composed view when the server sent one; else the owner's `GET /me/whatsapp/sends/:id` (34-16, 34-20). */
  send: WhatsAppSendCardView | null;
  back: ReactNode;
  refetch: () => unknown;
}) {
  const decide = useDecideApproval();
  const title = detail.view.type === "fields" ? detail.view.title : "";
  return (
    <ReviewFrame
      detail={detail}
      title={title}
      back={back}
      testId="approval-review"
      meta={<MetaLine detail={detail} origin={detail.headline?.origin ?? null} />}
      footer={null}
    >
      <div className="overflow-hidden rounded-xl border bg-card">
        {send ? (
          <WhatsAppSendView
            view={send}
            language={sendLanguageOf(title)}
            actionHash={detail.actionHash}
            canDecide={detail.status === "pending" && detail.viewerCan.includes("decide")}
            decide={(d) => decide.mutateAsync({ id: detail.id, ...d })}
            refresh={() => void refetch()}
            sentAt={detail.decidedAt}
          />
        ) : (
          <WhatsAppSendCard
            approvalId={detail.id}
            language={sendLanguageOf(title)}
            sentAt={detail.decidedAt}
            onChange={() => void refetch()}
            fallback={<p className="px-3.5 py-3 text-muted-foreground text-sm">{title}</p>}
          />
        )}
      </div>
    </ReviewFrame>
  );
}

/**
 * A Work Zone connector call (07.42-17, ADR-0117 §4). The question is the session's own component, so it is answered
 * here by the same rules and on the same route: the server says who may, a change is open to read first, and one tap is
 * one answer to exactly what is on screen. The API adds `call` only for a viewer who reads the session.
 */
function ConnectorCallReview({
  detail,
  call,
  back,
}: {
  detail: ApprovalDetail;
  call: ApprovalWorkCall;
  back: ReactNode;
}) {
  const viewerId = useMe({ enabled: false }).data?.user.id ?? null;
  const language = browserLanguage();
  const view = detail.view.type === "fields" ? detail.view : null;
  // The server's own line, never one that will be sent.
  const service = view?.fields.slice(0, view.sent?.from ?? 0).find((f) => f.label === "Service")?.value;
  return (
    <ReviewFrame
      detail={detail}
      title={
        service
          ? connectText(language, "work_wants_to_use", { runtime: RUNTIMES[call.runtime].label, service })
          : (view?.title ?? "")
      }
      titled={false}
      back={back}
      testId="approval-review"
      meta={<MetaLine detail={detail} origin={null} />}
      footer={null}
    >
      <div className="grid min-w-0 max-w-3xl gap-4">
        <ConnectorCallItem
          sessionId={call.sessionId}
          promptId={call.promptId}
          callId={call.callId}
          runtime={call.runtime}
          author={call.author}
          viewerId={viewerId}
          poll
        />
        <Link
          href={sessionHref(call.sessionId)}
          data-testid="approval-open-session"
          className={cn(buttonVariants({ variant: "outline" }), "w-fit max-lg:h-11 max-md:w-full")}
        >
          {connectText(language, "work_open_session")}
          <ArrowRight aria-hidden />
        </Link>
      </div>
    </ReviewFrame>
  );
}

// ---------------------------------------------------------------- the shared frame

function MetaLine({
  detail,
  origin,
  bot,
  originLong,
}: {
  detail: ApprovalDetail;
  origin: ApprovalOrigin | null;
  bot?: string;
  /** The review names a DM with its bot: "DM with Scout". */
  originLong?: string | null;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const OriginIcon = originIcon(origin);
  const where = originLong ?? originText(origin);
  const agent = bot ?? detail.headline?.agent?.displayName ?? null;
  const items: ReactNode[] = [
    <span key="who" className="inline-flex min-w-0 items-center gap-1.5">
      {agent ? <PrincipalAvatar kind="agent" name={agent} className="size-5" /> : null}
      <span data-testid="approval-requester" className="min-w-0 break-words">
        {requesterText(detail, me)}
      </span>
    </span>,
  ];
  if (where) {
    items.push(
      <span key="where" className="inline-flex items-center gap-1">
        <OriginIcon aria-hidden className="size-3.5 shrink-0" />
        <span>{where}</span>
      </span>,
    );
  }
  items.push(
    <time key="age" dateTime={detail.createdAt}>
      {proposalAge(detail.createdAt)}
    </time>,
  );
  if (detail.status === "pending") items.push(<span key="exp">{expiresIn(detail.expiresAt)}</span>);
  return (
    <p
      data-testid="approval-meta"
      className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground text-xs"
    >
      {/* Each item keeps its separator, so a wrapped line never starts with "·". */}
      {items.map((item, i) => (
        <span key={(item as { key: string }).key} className="inline-flex min-w-0 items-center gap-1.5">
          {item}
          {i < items.length - 1 ? <span aria-hidden>·</span> : null}
        </span>
      ))}
    </p>
  );
}

function ReviewFrame({
  detail,
  title,
  back,
  meta,
  notice,
  children,
  footer,
  testId,
  headingRef,
  titled = true,
}: {
  detail: ApprovalDetail;
  title: string;
  /** False when the body says its own title and state: then the heading is only heard. */
  titled?: boolean;
  back: ReactNode;
  meta: ReactNode;
  notice?: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  testId: string;
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  // These read-only summaries have no focusable content. Their controls stay
  // in the persistent footer, so keyboard users need a tab stop to scroll.
  const scrollAccess = isProtectedReview(detail) ? { role: "region", "aria-label": title, tabIndex: 0 } : {};
  return (
    <div
      data-testid={testId}
      data-review="approval"
      data-status={detail.status}
      data-kind={detail.kind}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {back}
      <div
        {...scrollAccess}
        className="min-h-0 flex-1 overflow-y-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid="approval-scroll"
      >
        <article className={REVIEW_COLUMN}>
          <header className="grid min-w-0 gap-2">
            <div className="flex min-w-0 items-start justify-between gap-3">
              <h1
                ref={headingRef}
                tabIndex={-1}
                data-testid="approval-title"
                className={cn(
                  titled
                    ? "min-w-0 break-words rounded-sm font-semibold text-lg leading-7 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
                    : "sr-only",
                )}
              >
                {title}
              </h1>
              {detail.quorum || !titled ? null : (
                <ApprovalPill
                  kind={detail.kind}
                  status={detail.status}
                  useBy={detail.headline?.useBy ?? null}
                  finding={detail.view.type === "work_zone_proposal" && !!detail.view.finding}
                  className="mt-0.5"
                  announce
                />
              )}
            </div>
            {meta}
          </header>
          {notice}
          {children}
        </article>
      </div>
      {footer}
    </div>
  );
}

/**
 * Desktop: content lined up with the 880 column; phone: a bottom bar with safe-area padding (UI-SPEC). Toasts stack above
 * it: one that lands under the pointer never times out, and would keep Open session covered after a one-press Start.
 */
function FooterBar({ stacked, state, children }: { stacked: boolean; state: string; children: ReactNode }) {
  const bar = useRef<HTMLDivElement>(null);
  useToastClearance(bar);
  return (
    <div
      ref={bar}
      data-testid="approval-footer"
      data-state={state}
      className={cn(
        "shrink-0 border-t bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80",
        stacked && "px-4 pt-3 pb-[max(env(safe-area-inset-bottom),12px)]",
      )}
    >
      <div className={cn(!stacked && "mx-auto w-full max-w-[880px] px-6")}>{children}</div>
    </div>
  );
}

/**
 * Where a request this page cannot decide is decided: the page the server names (HR's month, D-36's rule: only for a
 * viewer who may open it), else the message of its card, only from the pointer the inbox sent. Neither: nothing.
 */
function WayOut({ detail, stacked }: { detail: ApprovalDetail; stacked: boolean }) {
  const inbox = useInbox();
  const item = inbox.data?.items.find((entry) => inboxItemId(entry) === detail.id);
  const message = item?.type === "approval" ? item.pointer?.route : undefined;
  const way =
    detail.headline?.open ?? (message ? { label: "Decide in the conversation", target: message } : null);
  if (!way) return null;
  return (
    <FooterBar stacked={stacked} state="open">
      <div className={cn("flex justify-end", !stacked && "py-3")}>
        <Link
          href={way.target}
          data-testid="approval-open"
          className={cn(buttonVariants(), stacked && "h-11 w-full")}
        >
          <ArrowUpRight />
          {way.label}
        </Link>
      </div>
    </FooterBar>
  );
}

export type Notice = { kind: "changed" } | { kind: "error"; text: string };

export function NoticeBox({ notice, onReload }: { notice: Notice; onReload: () => void }) {
  return (
    <div
      role="alert"
      data-testid="approval-notice"
      data-kind={notice.kind}
      className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 text-sm dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <TriangleAlert aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        {notice.kind === "changed" ? "This request changed while you were reviewing it." : notice.text}
      </span>
      {notice.kind === "changed" ? (
        <Button size="sm" variant="outline" className="max-lg:h-11" onClick={onReload}>
          <RotateCcw /> Reload
        </Button>
      ) : null}
    </div>
  );
}

/** The decision errors in words (UI-SPEC "Decision errors"); never an API code. */
export function decisionError(err: unknown): string {
  if (isApiError(err)) {
    switch (err.code) {
      case "approval_already_decided":
        return "Someone already decided this.";
      case "approval_expired":
        return "This request expired.";
      case "not_approver":
        return "You can't decide this request.";
    }
  }
  return "Couldn't save the decision. Try again.";
}

/**
 * The notice a failed decision leaves on the review (UI-SPEC "Decision errors"): a changed request asks for Reload and
 * never decides by itself (07.2 R4); a request decided elsewhere, expired or no longer the viewer's says so; anything
 * else is a toast (null).
 */
export function decisionNoticeOf(err: unknown): Notice | null {
  if (isApiError(err, 409) && err.code === "approval_action_changed") return { kind: "changed" };
  if (isApiError(err, 409) || isApiError(err, 403)) return { kind: "error", text: decisionError(err) };
  return null;
}

// ---------------------------------------------------------------- Work Zone proposal

const unansweredText = (view: WorkZoneProposal) =>
  view.finding ? "Nobody answered in two weeks." : "No one started it within 24 hours.";

function WorkZoneReview({
  detail,
  view,
  stacked,
  back,
  refetch,
  announce,
}: {
  detail: ApprovalDetail;
  view: WorkZoneProposal;
  stacked: boolean;
  back: ReactNode;
  refetch: () => Promise<unknown>;
  announce: (text: string) => void;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const devices = useDevices();
  const decide = useDecideApproval();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openRef = useRef<HTMLAnchorElement>(null);
  const [asking, setAsking] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const decidedHere = useRef(false);
  const status = detail.status;
  const bot = view.agent.displayName;
  const owner = view.waiting?.ownerName ?? "its owner";
  const canDecide = detail.viewerCan.includes("decide");

  const live = devices.data?.find((d) => d.id === view.device.id) ?? null;
  const device = deviceStateOf(view, live, devices.isSuccess);
  const blocked = status === "pending" ? liveStartBlock(view, device, canDecide) : null;

  // The device's presence changed (org stream → `useDevices`): read the view again so `startBlocked` is the API's.
  const liveStatus = live?.status ?? null;
  const lastLive = useRef(liveStatus);
  useEffect(() => {
    if (lastLive.current === liveStatus) return;
    lastLive.current = liveStatus;
    if (status === "pending") void refetch();
  }, [liveStatus, status, refetch]);

  // A decision made elsewhere (the card, another tab) arrives live: say so politely.
  const lastStatus = useRef(status);
  useEffect(() => {
    if (lastStatus.current === status) return;
    const was = lastStatus.current;
    lastStatus.current = status;
    if (decidedHere.current || was !== "pending") return;
    const by = detail.decidedBy ? (detail.decidedBy.id === me ? "you" : detail.decidedBy.displayName) : null;
    if (status === "applied") announce(by ? `Started by ${by}.` : "Started.");
    else if (status === "approved") announce(waitingForOwnerText(owner, view.device.name));
    else if (status === "denied") {
      const said = view.finding ? "Discarded" : "Dismissed";
      announce(by ? `${said} by ${by}.` : `${said}.`);
    } else if (status === "failed") announce(failedStartText(detail.resultCode, view));
    else if (status === "expired") announce(unansweredText(view));
  }, [status, detail.decidedBy, detail.resultCode, me, view, owner, announce]);

  // A pending proposal turns Expired by the clock, not by an event.
  useEffect(() => {
    if (status !== "pending") return;
    const left = new Date(detail.expiresAt).getTime() - Date.now();
    if (left > DAY) return;
    const t = window.setTimeout(() => void refetch(), Math.max(0, left) + 1000);
    return () => window.clearTimeout(t);
  }, [status, detail.expiresAt, refetch]);

  const confirm = async (outcome: "approved" | "denied", note: string) => {
    decidedHere.current = true;
    try {
      const result = await decide.mutateAsync({
        id: detail.id,
        outcome,
        actionHash: detail.actionHash,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setAsking(false);
      setNotice(null);
      let said: string;
      if (result.status === "applied") {
        said = `Session started on ${view.device.name}`;
        toast.success(said);
      } else if (result.status === "approved") {
        said = `Asked the owner of ${view.device.name} to allow it`;
        toast(said);
      } else if (result.status === "denied") {
        said = view.finding ? "Discarded" : "Proposal dismissed";
        toast(said);
      } else {
        said = failedStartText(result.resultCode, view);
        toast.error(said);
      }
      announce(`${said}.`);
      await refetch();
      // After Start the next step is the session: focus Open session; otherwise the heading.
      window.setTimeout(() => (openRef.current ?? headingRef.current)?.focus(), 0);
    } catch (err) {
      setAsking(false);
      decidedHere.current = false;
      if (isApiError(err, 409) && err.code === "approval_action_changed") {
        setNotice({ kind: "changed" });
      } else if (isApiError(err, 409) || isApiError(err, 403)) {
        setNotice({ kind: "error", text: decisionError(err) });
        void refetch();
      } else {
        toast.error(decisionError(err));
      }
    }
  };

  const noticeNode = (
    <>
      {status === "failed" ? (
        <p
          role="alert"
          data-testid="approval-failed-reason"
          className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800 text-sm dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300"
        >
          <CircleX aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{failedStartText(detail.resultCode, view)}</span>
        </p>
      ) : null}
      {notice ? (
        <NoticeBox
          notice={notice}
          onReload={() => {
            setNotice(null);
            void refetch();
          }}
        />
      ) : null}
    </>
  );

  return (
    <>
      <ReviewFrame
        detail={detail}
        title={view.title}
        back={back}
        testId="work-zone-proposal-view"
        headingRef={headingRef}
        meta={
          <MetaLine
            detail={detail}
            origin={view.origin}
            bot={bot}
            originLong={view.origin?.kind === "dm" ? `DM with ${bot}` : null}
          />
        }
        notice={noticeNode}
        footer={
          <WorkZoneFooter
            detail={detail}
            view={view}
            stacked={stacked}
            canDecide={canDecide}
            blocked={blocked}
            device={device}
            meId={me}
            openRef={openRef}
            busy={decide.isPending}
            // One press starts it: this page already says what runs where, as whom and in which mode (ADR-0154).
            onStart={() => void confirm("approved", "")}
            onDismiss={() => (view.finding ? void confirm("denied", "") : setAsking(true))}
          />
        }
      >
        <WorkZoneProposalView view={view} device={device} account={runtimeAccountOf(view, live)} />
      </ReviewFrame>
      <ConfirmDismiss
        open={asking}
        view={view}
        busy={decide.isPending}
        onCancel={() => setAsking(false)}
        onConfirm={(note) => void confirm("denied", note)}
      />
    </>
  );
}

function WorkZoneFooter({
  detail,
  view,
  stacked,
  canDecide,
  blocked,
  device,
  meId,
  openRef,
  busy,
  onStart,
  onDismiss,
}: {
  detail: ApprovalDetail;
  view: WorkZoneProposal;
  stacked: boolean;
  canDecide: boolean;
  blocked: ReturnType<typeof liveStartBlock>;
  device: DeviceStateKind;
  meId: string | null;
  openRef: React.Ref<HTMLAnchorElement>;
  busy: boolean;
  onStart: () => void;
  onDismiss: () => void;
}) {
  const reasonId = useId();
  const status = detail.status;
  const bot = view.agent.displayName;

  if (status === "pending" && (canDecide || blocked === "not_allowed")) {
    const reason = blocked ? (
      <p
        id={reasonId}
        data-testid="work-zone-start-blocked"
        data-reason={blocked}
        className={cn("min-w-0 text-muted-foreground text-xs", !stacked && "flex-1")}
      >
        {startBlockedText(blocked, view, device)}
      </p>
    ) : null;
    const buttons = (
      <>
        <Button
          variant="outline"
          data-testid="work-zone-dismiss"
          className={cn("max-lg:h-11", stacked && "flex-1")}
          disabled={!canDecide || busy}
          onClick={onDismiss}
        >
          <X /> {view.finding ? "Discard" : "Dismiss…"}
        </Button>
        <Button
          data-testid="work-zone-start"
          // Focusable and described while unavailable (UI-SPEC), but it must look unavailable too.
          className={cn(
            "max-lg:h-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
            stacked && "flex-1",
          )}
          aria-disabled={blocked ? true : undefined}
          aria-describedby={blocked ? reasonId : undefined}
          disabled={busy}
          onClick={() => !blocked && onStart()}
        >
          {busy ? <Spinner /> : <Play />} {view.finding ? "Start" : "Start session"}
        </Button>
      </>
    );
    return (
      <FooterBar stacked={stacked} state="decide">
        {stacked ? (
          <div className="grid gap-2">
            {reason}
            <div className="flex min-h-11 items-center gap-2">{buttons}</div>
          </div>
        ) : (
          <div className="flex h-16 items-center justify-end gap-2">
            {reason}
            {buttons}
          </div>
        )}
      </FooterBar>
    );
  }

  let body: ReactNode;
  if (status === "pending") {
    body = (
      <p data-testid="approval-waiting" className="text-muted-foreground text-sm">
        Only {view.requestedFor.displayName} can start this session.
      </p>
    );
  } else if (status === "approved") {
    body = (
      <p data-testid="work-zone-waiting" className="flex items-start gap-2 text-sm">
        <Hourglass aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          {waitingForOwnerText(view.waiting?.ownerName ?? "its owner", view.device.name)}
        </span>
      </p>
    );
  } else if (status === "applied") {
    const by = detail.decidedBy
      ? detail.decidedBy.id === meId
        ? "you"
        : detail.decidedBy.displayName
      : "you";
    body = (
      <div className={cn("flex min-w-0 flex-wrap items-center gap-3", !stacked && "w-full justify-between")}>
        <DecisionText icon={CircleCheck} tone="done" text={`Started by ${by}`} at={detail.decidedAt} />
        {view.workSessionId ? (
          <Link
            ref={openRef}
            href={`/work-zone/${view.workSessionId}`}
            data-testid="work-zone-open-session"
            className={cn(buttonVariants(), "max-lg:h-11", stacked && "w-full")}
          >
            Open session <ArrowRight />
          </Link>
        ) : null}
      </div>
    );
  } else if (status === "denied") {
    const by = detail.decidedBy
      ? detail.decidedBy.id === meId
        ? "you"
        : detail.decidedBy.displayName
      : "you";
    body = (
      <div className="grid min-w-0 gap-1">
        <DecisionText
          icon={CircleSlash}
          text={`${view.finding ? "Discarded" : "Dismissed"} by ${by}`}
          at={detail.decidedAt}
        />
        {detail.decisionNote ? (
          <p data-testid="approval-decision-note" className="break-words text-muted-foreground text-xs">
            “{detail.decisionNote}”
          </p>
        ) : null}
      </div>
    );
  } else if (status === "failed") {
    body = (
      <p data-testid="approval-decision-line" data-status="failed" className="text-muted-foreground text-xs">
        {askAgainText(bot, detail.resultCode)}
      </p>
    );
  } else {
    body = (
      <p
        data-testid="approval-decision-line"
        data-status="expired"
        className="flex items-center gap-1.5 text-muted-foreground text-sm"
      >
        <Hourglass aria-hidden className="size-4 shrink-0" />
        {unansweredText(view)}
      </p>
    );
  }
  return (
    <FooterBar stacked={stacked} state="decided">
      <div className={cn("flex min-h-16 items-center py-3", stacked && "min-h-11 py-0")}>{body}</div>
    </FooterBar>
  );
}

function DecisionText({
  icon: Icon,
  text,
  at,
  tone,
  after,
}: {
  icon: LucideIcon;
  text: string;
  at: string | null;
  tone?: "done";
  /** More of the same line ("Used at 10:33"), after the date. */
  after?: string | null;
}) {
  return (
    <p
      data-testid="approval-decision-line"
      tabIndex={-1}
      className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm outline-none"
    >
      <Icon
        aria-hidden
        className={cn(
          "size-4 shrink-0",
          tone === "done" ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground",
        )}
      />
      <span className="font-medium">{text}</span>
      {at ? (
        <>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <time dateTime={at} className="text-muted-foreground">
            {decisionDate(at)}
          </time>
        </>
      ) : null}
      {after ? (
        <>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <span className="text-muted-foreground">{after}</span>
        </>
      ) : null}
    </p>
  );
}

function ConfirmDismiss({
  open,
  view,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  view: WorkZoneProposal;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (note: string) => void;
}) {
  const noteId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (open) setNote("");
  }, [open]);
  const counted = note.length >= 200;
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && !o && onCancel()}>
      <DialogContent data-testid="approval-confirm" data-outcome="denied" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>Dismiss this proposal?</DialogTitle>
          <DialogDescription>
            No session starts. {view.agent.displayName} is told you dismissed it.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor={noteId}>Note (optional)</Label>
          <Textarea
            id={noteId}
            data-testid="approval-note-input"
            value={note}
            maxLength={APPROVAL_NOTE_MAX}
            rows={3}
            className="min-h-20"
            placeholder="Tell them why"
            aria-describedby={counted ? `${noteId}-count` : undefined}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
          {counted ? (
            <p id={`${noteId}-count`} className="justify-self-end text-muted-foreground text-xs tabular-nums">
              {note.length}/{APPROVAL_NOTE_MAX}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className="max-lg:h-11"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            className="max-lg:h-11"
            disabled={busy}
            data-testid="approval-confirm-submit"
            onClick={() => onConfirm(note)}
          >
            {busy ? <Spinner /> : <X />}
            Dismiss
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- action (tool call)

const timeFmt = clockFormat("en", { hour: "numeric", minute: "2-digit" });
/** "10:33 AM". */
const timeOf = (iso: string) => timeFmt.format(new Date(iso));

/** "It runs with your account." and its variants: whose credential the call uses (UI-SPEC Decision dialogs). */
export function runsWithText(view: ToolCallApprovalView, meId: string | null): string {
  const mine = meId !== null && view.requestedFor.id === meId;
  const requester = view.requestedFor.displayName;
  if (mine && view.account && "name" in view.account)
    return "It runs with your account «" + accountName(view.account) + "».";
  if (mine && view.account && "removed" in view.account) return "This account was removed.";
  switch (view.source.account) {
    case "requester":
      return mine ? "It runs with your account." : `It runs with ${requester}'s account.`;
    case "org":
      return "It runs with the organization's account.";
    default:
      return mine ? "It runs for you." : `It runs for ${requester}.`;
  }
}

function ToolCallReview({
  detail,
  view,
  stacked,
  back,
  refetch,
  announce,
}: {
  detail: ApprovalDetail;
  view: ToolCallApprovalView;
  stacked: boolean;
  back: ReactNode;
  refetch: () => Promise<unknown>;
  announce: (text: string) => void;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const decide = useDecideApproval();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const decidedHere = useRef(false);
  const status = detail.status;
  const bot = view.agent.displayName;
  const canDecide = detail.viewerCan.includes("decide");
  const [editing, setEditing] = useState(false);
  const [finished, setFinished] = useState(false);
  const folder = useFolderReview(detail, view, me);
  const router = useRouter();
  const draft = status === "pending" && canDecide && !notice && !finished ? emailDraft(view, me) : null;

  // A decision made elsewhere (the card, another tab, another approver) arrives live: say so politely.
  const lastStatus = useRef(status);
  useEffect(() => {
    if (lastStatus.current === status) return;
    const was = lastStatus.current;
    lastStatus.current = status;
    if (decidedHere.current || was !== "pending") return;
    const by = detail.decidedBy?.displayName ?? null;
    if (status === "approved" || status === "applied") announce(by ? `Approved by ${by}.` : "Approved.");
    else if (status === "denied") announce(by ? `Denied by ${by}.` : "Denied.");
    else if (status === "expired") announce("No one decided within 24 hours. Nothing was run.");
  }, [status, detail.decidedBy, announce]);

  // Pending turns Expired and Approved turns Not used by the clock, not by an event.
  const deadline = status === "pending" ? detail.expiresAt : status === "approved" ? view.useBy : null;
  useEffect(() => {
    if (!deadline) return;
    const left = new Date(deadline).getTime() - Date.now();
    if (left > DAY) return;
    const t = window.setTimeout(() => void refetch(), Math.max(0, left) + 1000);
    return () => window.clearTimeout(t);
  }, [deadline, refetch]);

  const confirm = async (
    outcome: "approved" | "denied",
    note: string,
    scope: ApprovalScope,
    revision?: string,
  ) => {
    if (decide.isPending || finished || notice || (draft && editing && !revision)) return;
    if (revision && (!draft || !editing || outcome !== "denied")) return;
    if (outcome === "approved" && folder.blocked) {
      setAsking(null);
      return;
    }
    decidedHere.current = true;
    try {
      const result = await decide.mutateAsync({
        id: detail.id,
        outcome,
        actionHash: detail.actionHash,
        ...scopeRequest(outcome, scope),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setAsking(null);
      setNotice(null);
      const said =
        result.status === "denied"
          ? `Denied. ${bot} won't run it.`
          : scope === "once"
            ? `Approved. ${bot} runs it once.`
            : approvalReceipt(scope);
      if (result.status === "denied") toast(said);
      else toast.success(said);
      announce(said);
      if (draft && revision && result.status === "denied") {
        leaveRevision(draft, revision);
        router.push(draft.route);
        return;
      }
      setFinished(true);
      await refetch();
      window.setTimeout(() => headingRef.current?.focus(), 0);
    } catch (err) {
      setAsking(null);
      decidedHere.current = false;
      const n = decisionNoticeOf(err);
      if (n) {
        setNotice(n);
        // Decided elsewhere, expired or no longer the viewer's: show the current state. A changed request waits
        // for Reload, so the person reads the new values before deciding again.
        if (n.kind === "error") void refetch();
      } else {
        toast.error(decisionError(err));
      }
    }
  };

  return (
    <>
      <ReviewFrame
        detail={detail}
        title={draft ? "Review email" : view.title}
        back={back}
        testId="tool-call-view"
        headingRef={headingRef}
        meta={
          <MetaLine
            detail={detail}
            origin={view.audience.origin}
            bot={bot}
            originLong={view.audience.origin.kind === "dm" ? `DM with ${bot}` : null}
          />
        }
        notice={
          notice ? (
            <NoticeBox
              notice={notice}
              onReload={() => {
                setNotice(null);
                void refetch();
              }}
            />
          ) : null
        }
        footer={
          status === "pending" && (notice || finished || (draft && editing)) ? null : (
            <ToolCallFooter
              next={finished}
              mailAction={draft ? emailAction(view.tool) : null}
              approvalBlocked={folder.blocked || decide.isPending}
              detail={detail}
              view={view}
              stacked={stacked}
              canDecide={canDecide}
              meId={me}
              onAsk={setAsking}
            />
          )
        }
      >
        {detail.subagent ? <p className="text-sm font-medium">Requested by {detail.subagent.name}</p> : null}
        <ApprovalPrediction shadow={detail.shadow} />
        <ToolCallView
          revision={
            draft
              ? {
                  draft,
                  editing,
                  action: (
                    <ReviseEmail
                      draft={draft}
                      editing={editing}
                      onEditingChange={setEditing}
                      busy={decide.isPending}
                      onRevise={(text) => void confirm("denied", "", "once", text)}
                    />
                  ),
                }
              : null
          }
          folderReview={folder.content}
          view={view}
          meId={me}
          expiresAt={detail.status === "pending" ? detail.expiresAt : null}
        />
        {me === view.requestedFor.id && status === "applied" ? (
          <ApprovalOutcomeReport detail={detail} />
        ) : null}
      </ReviewFrame>
      <ConfirmAction
        scopes={view.folder ? [] : detail.reusableScopes}
        outcome={status === "pending" && !(asking === "approved" && folder.blocked) ? asking : null}
        view={view}
        meId={me}
        busy={decide.isPending}
        onCancel={() => setAsking(null)}
        onConfirm={(o, note, scope) => void confirm(o, note, scope)}
      />
    </>
  );
}

/** Only a pointer supplied by the inbox can navigate to another conversation. A
 * tool review stays in this pane. Other items use their own review in Pending. */
export function nextPendingHref(items: readonly InboxItem[], id: string) {
  const item = items.find((entry) => inboxItemId(entry) !== id);
  if (!item) return null;
  if (item.type === "approval" && item.approval.kind === "tool.call")
    return `/approvals/${encodeURIComponent(item.approval.id)}`;
  return "/agent/approvals";
}

function NextPending({ id }: { id: string }) {
  const inbox = useInbox();
  if (!inbox.isSuccess || inbox.isFetching || inbox.isPaused) return null;
  const href = nextPendingHref(inbox.data.items, id);
  if (!href) return null;
  return (
    <Link href={href} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-lg:h-11")}>
      {href === "/agent/approvals" ? "View pending" : "Next request"} <ArrowRight aria-hidden />
    </Link>
  );
}

function ToolCallFooter({
  next,
  mailAction,
  approvalBlocked,
  detail,
  view,
  stacked,
  canDecide,
  meId,
  onAsk,
}: {
  next: boolean;
  mailAction: ReturnType<typeof emailAction>;
  approvalBlocked: boolean;
  detail: ApprovalDetail;
  view: ToolCallApprovalView;
  stacked: boolean;
  canDecide: boolean;
  meId: string | null;
  onAsk: (o: "approved" | "denied") => void;
}) {
  const status = detail.status;
  const bot = view.agent.displayName;
  if (status === "pending" && canDecide) {
    return (
      <FooterBar stacked={stacked} state="decide">
        <div className={cn("flex items-center gap-2", stacked ? "min-h-11" : "h-16 justify-end")}>
          <Button
            variant="outline"
            data-testid="approval-deny"
            className={cn("max-lg:h-11", stacked && "flex-1")}
            onClick={() => onAsk("denied")}
          >
            <X /> Deny…
          </Button>
          <Button
            data-testid="approval-approve"
            disabled={approvalBlocked}
            className={cn("max-lg:h-11", stacked && "flex-1")}
            onClick={() => onAsk("approved")}
          >
            <Check />{" "}
            {view.folder
              ? "Approve once"
              : mailAction
                ? mailAction === "Send email"
                  ? "Approve email…"
                  : "Approve draft…"
                : "Approve…"}
          </Button>
        </div>
      </FooterBar>
    );
  }

  const by = detail.decidedBy?.displayName ?? "an approver";
  const note = detail.decisionNote ? (
    <p data-testid="approval-decision-note" className="break-words text-muted-foreground text-xs">
      “{detail.decisionNote}”
    </p>
  ) : null;
  let body: ReactNode;
  if (status === "pending") {
    const who = waitingFor(view);
    body = (
      <p data-testid="approval-waiting" className="flex items-start gap-1.5 text-muted-foreground text-sm">
        <Hourglass aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">{who ? waitingLine(detail, meId, who) : `${view.approverLabel}.`}</span>
      </p>
    );
  } else if (status === "approved") {
    const useBy = view.useBy ?? detail.headline?.useBy ?? null;
    const late = useBy !== null && new Date(useBy).getTime() < Date.now();
    body = (
      <div className="grid min-w-0 gap-1">
        <DecisionText icon={CircleCheck} text={`Approved by ${by}`} at={detail.decidedAt} />
        {useBy ? (
          <p data-testid="approval-use-by" className="text-muted-foreground text-xs">
            {late
              ? view.browser
                ? browserNotUsedText(bot)
                : `Approved, but ${bot} didn't run it before ${timeOf(useBy)}. Ask again if you still need it.`
              : `${bot} runs it once, before ${timeOf(useBy)}.`}
          </p>
        ) : null}
        {note}
      </div>
    );
  } else if (status === "applied") {
    body = (
      <div className="grid min-w-0 gap-1">
        <DecisionText
          icon={CircleCheck}
          tone="done"
          text={`Approved by ${by}`}
          at={detail.decidedAt}
          after={view.usedAt ? `Used at ${timeOf(view.usedAt)}` : "Used"}
        />
        {note}
      </div>
    );
  } else if (status === "denied") {
    body = (
      <div className="grid min-w-0 gap-1">
        <DecisionText icon={CircleX} text={`Denied by ${by}`} at={detail.decidedAt} />
        {note}
      </div>
    );
  } else if (status === "failed") {
    body = (
      <p data-testid="approval-decision-line" data-status="failed" className="text-muted-foreground text-sm">
        Approved, but it couldn't run. Ask {bot} again if you still need it.
      </p>
    );
  } else {
    body = (
      <p
        data-testid="approval-decision-line"
        data-status="expired"
        className="flex items-center gap-1.5 text-muted-foreground text-sm"
      >
        <Hourglass aria-hidden className="size-4 shrink-0" />
        No one decided within 24 hours. Nothing was run.
      </p>
    );
  }
  return (
    <FooterBar stacked={stacked} state={status === "pending" ? "waiting" : "decided"}>
      <div
        className={cn(
          "flex min-h-16 flex-wrap items-center justify-between gap-2 py-3",
          stacked && "min-h-11 py-0",
        )}
      >
        {body}
        {next && status !== "pending" ? <NextPending id={detail.id} /> : null}
      </div>
    </FooterBar>
  );
}

function ConfirmAction({
  outcome,
  scopes,
  view,
  meId,
  busy,
  onCancel,
  onConfirm,
}: {
  outcome: "approved" | "denied" | null;
  scopes: ApprovalDetail["reusableScopes"];
  view: ToolCallApprovalView;
  meId: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (outcome: "approved" | "denied", note: string, scope: ApprovalScope) => void;
}) {
  const [scope, setScope] = useState<ApprovalScope>("once");
  const noteId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState("");
  const [shown, setShown] = useState<"approved" | "denied">("approved");
  useEffect(() => {
    if (outcome) {
      setShown(outcome);
      setScope("once");
      setNote("");
    }
  }, [outcome]);
  const approving = shown === "approved";
  const bot = view.agent.displayName;
  const tool = shortToolName(view.tool);
  const mine = meId !== null && view.requestedFor.id === meId;
  const counted = note.length >= 200;
  return (
    <Dialog open={outcome !== null} onOpenChange={(o) => !busy && !o && onCancel()}>
      <DialogContent data-testid="approval-confirm" data-outcome={shown} initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>{approving ? "Approve this action?" : "Deny this action?"}</DialogTitle>
          <DialogDescription>
            {approving
              ? view.folder
                ? `${bot} may make only the reviewed change to ${view.folder.call.path}.`
                : scope === "once"
                  ? `${bot} can run ${tool} once, with exactly these values, within 15 minutes. ${runsWithText(view, meId)}`
                  : `${bot} can repeat ${tool} with exactly these values. ${runsWithText(view, meId)}`
              : mine
                ? `${bot} won't run it.`
                : `${bot} won't run it. ${view.requestedFor.displayName} sees that you denied it.`}
          </DialogDescription>
        </DialogHeader>
        {approving ? (
          <ApprovalDuration busy={busy} scopes={scopes} value={scope} onChange={setScope} />
        ) : null}
        <div className="grid gap-2">
          <Label htmlFor={noteId}>Note (optional)</Label>
          <Textarea
            id={noteId}
            data-testid="approval-note-input"
            value={note}
            maxLength={APPROVAL_NOTE_MAX}
            rows={3}
            className="min-h-20"
            placeholder={approving ? undefined : "Tell them why"}
            aria-describedby={counted ? `${noteId}-count` : undefined}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
          {counted ? (
            <p id={`${noteId}-count`} className="justify-self-end text-muted-foreground text-xs tabular-nums">
              {note.length}/{APPROVAL_NOTE_MAX}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className="max-lg:h-11"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant={approving ? "default" : "destructive"}
            className="max-lg:h-11"
            disabled={busy}
            data-testid="approval-confirm-submit"
            onClick={() => onConfirm(shown, note, scope)}
          >
            {busy ? <Spinner /> : approving ? <Check /> : <X />}
            {approving ? (view.folder ? "Approve once" : "Approve") : "Deny"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- the memory inbox's guard

/**
 * On `/memory/proposals/<id>` (07.2): a request that is not a memory proposal is reviewed in `/approvals` (UI-SPEC R1),
 * so the memory inbox never shows a tool call or a Work Zone proposal, even by its URL.
 */
export function MemoryKindRedirect() {
  const params = useParams<{ id?: string }>();
  const id = params.id ? decodeURIComponent(params.id) : null;
  const q = useApproval(id);
  const router = useRouter();
  const kind = q.data?.kind ?? null;
  useEffect(() => {
    if (id && kind && kind !== MEMORY_KINDS) router.replace(`/approvals/${encodeURIComponent(id)}`);
  }, [id, kind, router]);
  return null;
}

/** One public commitment per decision, shared by the review reached from the card and the inbox. */
function QuorumReview({
  detail,
  back,
  refetch,
}: {
  detail: ApprovalDetail;
  back: ReactNode;
  refetch: () => Promise<unknown>;
}) {
  const vote = useDecideApproval();
  const active = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [feedback, setFeedback] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const progress = detail.quorum;
  const pending = progress?.state === "pending";
  useEffect(() => {
    if (!pending) return;
    const left = Date.parse(detail.expiresAt) - Date.now();
    const id = window.setTimeout(() => void refetch(), Math.max(1000, left + 100));
    return () => window.clearTimeout(id);
  }, [pending, detail.expiresAt, refetch]);
  const canVote = pending && progress.canDecide && detail.viewerCan.includes("decide");
  const choose = async (outcome: "approved" | "denied") => {
    if (active.current || !canVote) return;
    active.current = true;
    setRefreshing(true);
    setFeedback("");
    try {
      const result = await vote.mutateAsync({ id: detail.id, actionHash: detail.actionHash, outcome });
      setFeedback(
        result.status === "pending"
          ? "Your decision was recorded. Other requirements are still pending."
          : "Decision recorded.",
      );
    } catch (error) {
      setFeedback(
        isApiError(error, 409)
          ? "This review changed. Check the current result."
          : "The decision could not be confirmed. Check the current result.",
      );
    } finally {
      try {
        await refetch();
      } finally {
        setRefreshing(false);
        active.current = false;
        heading.current?.focus();
      }
    }
  };
  const busy = refreshing || vote.isPending;
  return (
    <ReviewFrame
      detail={detail}
      headingRef={heading}
      title={detail.headline?.title ?? "Review an action"}
      back={back}
      testId="approval-review"
      meta={
        <time dateTime={detail.expiresAt} className="text-muted-foreground text-xs">
          {pending ? expiresIn(detail.expiresAt) : "Review closed"}
        </time>
      }
      footer={
        canVote ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              className="min-h-11"
              variant="outline"
              disabled={busy}
              onClick={() => void choose("denied")}
            >
              <X />
              Reject
            </Button>
            <Button className="min-h-11" disabled={busy} onClick={() => void choose("approved")}>
              {busy ? <Spinner /> : <Check />}
              {progress.requesterConfirmation ? "Confirm" : "Approve"}
            </Button>
          </div>
        ) : null
      }
    >
      {detail.headline?.tags.map((tag) => (
        <p key={tag.label} className="text-sm">
          {tag.label}
        </p>
      ))}
      <QuorumProgress value={progress} />
      <p className="text-muted-foreground text-sm">
        Authorization allows one use of the reviewed action. The action can still be stopped before it runs.
      </p>
      <p role="status" className="text-sm">
        {feedback}
      </p>
    </ReviewFrame>
  );
}

/** Keep summary cards free of inline decisions. The private review uses the same
 * detail, one-use mutation and conflict handling as the full approval page. */
export function PrivateQuorumReview({
  pointer,
  label,
  onActive,
}: {
  pointer: ReviewPointer;
  label: string;
  onActive?: ((active: boolean) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onActive?.(next);
      }}
    >
      <DialogTrigger
        render={
          <Button
            size="sm"
            variant="outline"
            className="max-lg:h-11 max-sm:w-full"
            data-testid="private-quorum-open"
          />
        }
      >
        {label}
        <ArrowRight />
      </DialogTrigger>
      <DialogContent className="h-[min(38rem,90dvh)] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Review this action</DialogTitle>
          <DialogDescription>Only your own decision is recorded.</DialogDescription>
        </DialogHeader>
        {open ? <CurrentPrivateReview pointer={pointer} /> : null}
      </DialogContent>
    </Dialog>
  );
}
function CurrentPrivateReview({ pointer }: { pointer: ReviewPointer }) {
  const review = useApproval(pointer.id);
  const detail = review.data;
  if (review.isPending || (review.isFetching && !review.isFetchedAfterMount)) return <ReviewSkeleton />;
  if (review.isError || !detail?.quorum || !matchesPrivateReview(pointer, detail))
    return <p role="status">This review is no longer available. Refresh your approvals.</p>;
  return <QuorumReview detail={detail} back={null} refetch={review.refetch} />;
}
