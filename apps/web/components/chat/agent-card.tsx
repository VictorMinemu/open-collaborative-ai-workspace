"use client";

import type { ApprovalScope } from "@ocw/contracts";
import {
  type AgentCard,
  type AgentCardApprovalLink,
  type AgentCardKind,
  AgentCardRoute,
  type AgentCardStatus,
  APPROVAL_NOTE_MAX,
  type ApprovalRequestStatus,
  type ConnectLanguage,
  connectText,
  Id,
  type Message,
  researchPill,
  revealInvisible,
  SETTINGS_CHANGE_KIND,
  taskCardStatus,
  taskStatusLabel,
  type WorkZoneProposalView,
  workSessionCardOf,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  Bell,
  BellRing,
  Check,
  CircleCheck,
  CircleX,
  Clock,
  FileText,
  FolderGit2,
  FolderPlus,
  FolderSync,
  GitPullRequest,
  Hand,
  Hourglass,
  IdCard,
  Info,
  KeyRound,
  Laptop,
  LayoutGrid,
  ListChecks,
  Lock,
  LockKeyhole,
  LogIn,
  type LucideIcon,
  MessageCircle,
  MessageCircleQuestionMark,
  MonitorSmartphone,
  Package,
  PencilLine,
  Play,
  Plug,
  PlugZap,
  Puzzle,
  Rocket,
  ShieldCheck,
  SquareTerminal,
  Telescope,
  Timer,
  TriangleAlert,
  UserRound,
  Users,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ComponentType,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  ApprovalDuration,
  ApprovalPrediction,
  approvalReceipt,
  scopeRequest,
} from "@/components/approvals/approval-duration";
import {
  PrivateQuorumReview,
  pillOf,
  decisionError as reviewDecisionError,
} from "@/components/approvals/approval-review";
import { LongText } from "@/components/approvals/long-text";
import { matchesPrivateReview, QuorumProgress } from "@/components/approvals/quorum-progress";
import { sessionChangeFailed, sessionTextLabel } from "@/components/approvals/session-change";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import {
  askAgainText,
  DeviceState,
  deviceStateOf,
  failedStartText,
  fixedInDeviceSettings,
  liveStartBlock,
  PROPOSAL_MODE,
  startBlockedText,
  waitingForOwnerText,
} from "@/components/approvals/work-zone-proposal-view";
import { HostChip } from "@/components/browser/host-chip";
import type { LiveBot } from "@/components/browser/live-store";
import { SignInCardBody, SignInPill, signInStatusOf } from "@/components/browser/sign-in-card-body";
import { CARD_ACTIONS, CARD_STATUS } from "@/components/chat/agent-card-styles";
import {
  cardLanguageOf,
  WhatsAppLinkCard,
  whatsappCardPill,
} from "@/components/messaging/personal/link-card";
import { ResearchQuestion } from "@/components/research/research-body";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { RUNTIMES } from "@/components/work-zone/meta";
import { accountName } from "@/lib/account-name";
import { isMiniAppCard, openTargetOf } from "@/lib/agent-cards";
import { errorMessage, isApiError } from "@/lib/api";
import { useApproval, useDecideApproval } from "@/lib/approval-queries";
import {
  cardKeys,
  decideCard,
  followCard,
  refreshCard,
  useAgentCard,
  workCardSource,
} from "@/lib/card-queries";
import { clockFormat } from "@/lib/clock";
import { useMe, useMembers } from "@/lib/queries";
import { useSkillDraftDiff, useUndoSkillDraft } from "@/lib/skill-chat-queries";
import { cn } from "@/lib/utils";
import { useDevices, useWorkZoneOrgSync } from "@/lib/workzone-queries";
import { AllowedByMessage, ChatReceipt } from "./chat-receipt";
import { ComputerCard } from "./computer-card";
import { computerCardPill, computerText } from "./computer-card-model";
import {
  ConnectCard,
  connectKindLabelOf,
  connectLanguageOf,
  connectLeadOf,
  connectPillOf,
  connectShownState,
  isCompactConnection,
  isInlineConnection,
} from "./connect-card";
import { connectorOfferPillOf } from "./connector-offer-body";
import { ConnectorOfferCard } from "./connector-offer-card";
import { ConnectorSetupCard, connectorSetupPillOf } from "./connector-setup-card";
import { HrCard } from "./hr-card";
import { McpLogo, mcpSource } from "./mcp-logo";
import { MiniAppCard } from "./mini-app-card";
import { PersonRequestCard, personRequestPillOf } from "./person-request-body";
import { PersonTrustReceipt } from "./person-trust-receipt";
import { MailFields, type MailPreview, MailSource, PrivateMailEditor, privateMail } from "./private-mail";
import { ProfileCard, type ProfileLocal, profilePillOf, withProfileLocal } from "./profile-card";
import { ProjectCard, projectPill } from "./project-card";
import { QuestionCard, questionPillOf, useAskedViewer } from "./question-card";
import {
  SKILL_CARD_ALREADY_MS,
  SkillDraftCard,
  skillCardPill,
  skillCardShownState,
  skillUndoneText,
} from "./skill-draft-card";
import { SkillDraftDiffDialog } from "./skill-draft-diff-dialog";
import { SkillSuggestionCard, skillSuggestionPillOf } from "./skill-suggestion-body";
import { isActiveTask, TaskCard } from "./task-card";
import { sendLanguageOf, sendPillOf, WhatsAppSendCard, WhatsAppSendView } from "./whatsapp-send-view";
import {
  WorkCardNotice,
  WorkSessionCard,
  WorkSessionCardHeading,
  workSessionStatusWord,
} from "./work-session-card";

/**
 * The one Agent Card renderer (06-15, AGENT-04, D-07, D-08, P-11, P-13), used in channels, threads, DMs, group DMs and
 * AI chats. A card is untrusted agent output: its title, fields and labels are plain text (never Markdown or HTML), and
 * Open is a link only to an internal app route (the client re-checks `AgentCardRoute`). Follow and Approve / Deny come
 * from the server (`viewerCan`, `decision`); a decision asks for confirmation first and shows only once the server took
 * it. The summary (the message body) is the card's description for screen readers, never rendered twice.
 */

const KIND: Record<AgentCardKind, { label: string; icon: ComponentType<{ className?: string }> }> = {
  work_zone: { label: "Work Zone", icon: SquareTerminal },
  approval: { label: "Approval", icon: Hand },
  report: { label: "Report", icon: FileText },
  artifact: { label: "Artifact", icon: Package },
  automation: { label: "Automation", icon: Zap },
  deployment: { label: "Deployment", icon: Rocket },
  pr: { label: "Pull request", icon: GitPullRequest },
  generic: { label: "Card", icon: LayoutGrid },
  // Phase 07.8 (UI-SPEC R1, Surface 2): the platform-owned sign-in card (body: `SignInCardBody`, 07.8-26).
  browser: { label: "Sign-in", icon: LogIn },
  // Phase 07.17.1.1.2 (D-05): the platform-owned task card (body: `TaskCard`, 07.17.1.1.2-10).
  task: { label: "Task", icon: ListChecks },
  // Phase 07.19 (D-39): the platform-owned pay-run card (body: `HrCard`, 07.19-19).
  hr: { label: "HR", icon: Wallet },
  // Phase 07.24 (D-10, UI-SPEC § 5.1): the platform-owned question card an agent asks through `ocw_ask`.
  question: { label: "Question", icon: MessageCircleQuestionMark },
  // Phase 07.26 (D-34, CD-5): the platform-owned profile card and the connector cards (bodies: plan 32).
  profile: { label: "Profile", icon: IdCard },
  connector_offer: { label: "Connector", icon: Plug },
  connector_setup: { label: "Setup", icon: PlugZap },
  // Phase 07.27 (D-11, UI-SPEC R11): the platform-owned skill draft card (body: 07.27-34).
  skill_draft: { label: "Skill", icon: Puzzle },
  work_project: { label: "Project", icon: FolderPlus },
  work_project_update: { label: "Project", icon: FolderSync },
  mini_app_draft: { label: "App draft", icon: FileText },
  mini_app: { label: "Mini app", icon: LayoutGrid },
  // Phase 07.41 (D-03): the platform-owned connect card (body: `ConnectCard`, 07.41-08).
  connect: { label: "Connection", icon: Plug },
  // Phase 07.45 (D-25): the platform-owned skill suggestion card (body: `SkillSuggestionBody`, 07.45-16).
  skill_suggestion: { label: "Skills", icon: Puzzle },
  // Phase 34 (D-05): the platform-owned personal WhatsApp card (body: plan 34-18).
  whatsapp: { label: "WhatsApp", icon: MessageCircle },
  // ADR-0151: a colleague's message through their agent (body: `PersonRequestCard`).
  person_request: { label: "Message", icon: MessageCircle },
  person_trust: { label: "Message", icon: MessageCircle },
  // ADR-0185: connect a computer or choose a folder on it (body: `ComputerCard`).
  computer: { label: "Your computer", icon: MonitorSmartphone },
};

/** Status pill colours: text at AA contrast on its tint in light and dark. */
const STATUS: Record<AgentCardStatus, { label: string; tone: string; dot: string }> = {
  info: {
    label: "Info",
    tone: "bg-muted text-foreground/75",
    dot: "bg-muted-foreground/70",
  },
  pending: {
    label: "Pending",
    tone: "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300",
    dot: "bg-amber-500",
  },
  running: {
    label: "Running",
    tone: "bg-primary/10 text-primary dark:bg-primary/20 dark:text-blue-200",
    dot: "bg-primary dark:bg-blue-300",
  },
  succeeded: {
    label: "Succeeded",
    tone: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300",
    dot: "bg-emerald-500",
  },
  failed: {
    label: "Failed",
    tone: "bg-red-100 text-red-800 dark:bg-red-400/15 dark:text-red-300",
    dot: "bg-red-500",
  },
  cancelled: {
    label: "Cancelled",
    tone: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground/50",
  },
};

const decidedFmt = clockFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function StatusPill({
  status,
  label,
  waiting,
  quiet = false,
}: {
  status: AgentCardStatus;
  label?: string | undefined;
  waiting?: boolean;
  quiet?: boolean;
}) {
  const s = STATUS[status] ?? STATUS.info;
  // 07.6 (R1): a platform-owned card's own word ("No reply", "Received"); the tone stays the status's.
  const word = label ?? s.label;
  return (
    <span
      role="status"
      aria-label={`Status: ${word}`}
      data-testid="agent-card-status"
      data-status={status}
      className={quiet ? "sr-only" : cn(CARD_STATUS, s.tone)}
    >
      {waiting ? (
        <Hourglass aria-hidden className="size-3.5" />
      ) : (
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", s.dot)} />
      )}
      {word}
    </span>
  );
}

function DecisionLine({
  decision,
  verbs = { approved: "Approved", denied: "Denied" },
}: {
  decision: NonNullable<AgentCard["decision"]>;
  /** A Work Zone proposal reads "Started by" / "Dismissed by" (07.5-14, UI-SPEC Surface 3 States). */
  verbs?: { approved: string; denied: string };
}) {
  const approved = decision.outcome === "approved";
  const Icon = approved ? CircleCheck : CircleX;
  return (
    <p
      data-testid="agent-card-decision"
      data-outcome={decision.outcome}
      className={cn(
        "flex min-w-0 items-start gap-1.5 font-medium text-[13px] leading-5",
        approved ? "text-emerald-800 dark:text-emerald-300" : "text-red-800 dark:text-red-300",
      )}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      {/* Wraps rather than truncates: at 390 a long name never hides who decided (06-16 review). */}
      <span className="min-w-0 break-words">
        {approved ? verbs.approved : verbs.denied} by {decision.by.displayName}{" "}
        <time dateTime={decision.at} className="whitespace-nowrap font-normal text-muted-foreground text-xs">
          · {decidedFmt.format(new Date(decision.at))}
        </time>
      </span>
    </p>
  );
}

/** Approve / Deny, after a confirmation that names the card (a bottom sheet on phones). */
function DecisionButtons({
  messageId,
  card,
  approveLabel,
  denyLabel,
}: {
  messageId: string;
  card: AgentCard;
  approveLabel: string;
  denyLabel: string;
}) {
  const qc = useQueryClient();
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  const [busy, setBusy] = useState(false);
  const approving = asking === "approved";
  const confirm = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      await decideCard(qc, messageId, { outcome: asking });
      setAsking(null);
    } catch (err) {
      toast.error(errorMessage(err));
      setAsking(null);
      // Someone else may have decided first: show what the server holds now.
      if (isApiError(err, 409) || isApiError(err, 403)) void refreshCard(qc, messageId);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size="sm" data-testid="agent-card-approve" onClick={() => setAsking("approved")}>
        <Check />
        {approveLabel}
      </Button>
      <Button size="sm" variant="outline" data-testid="agent-card-deny" onClick={() => setAsking("denied")}>
        <X />
        {denyLabel}
      </Button>
      <Dialog open={asking !== null} onOpenChange={(o) => !busy && !o && setAsking(null)}>
        <DialogContent data-testid="agent-card-confirm" data-outcome={asking ?? undefined}>
          <DialogHeader>
            <DialogTitle>
              {approving ? "Approve" : "Deny"} “{card.title}”?
            </DialogTitle>
            <DialogDescription>
              {approving
                ? "The agent goes ahead as soon as you confirm. Everyone in this conversation sees that you approved it."
                : "The agent is told not to go ahead. Everyone in this conversation sees that you denied it."}{" "}
              A card is decided once.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setAsking(null)}>
              Cancel
            </Button>
            <Button
              variant={approving ? "default" : "destructive"}
              disabled={busy}
              data-testid="agent-card-confirm-submit"
              onClick={() => void confirm()}
            >
              {busy ? <Spinner /> : approving ? <Check /> : <X />}
              {approving ? approveLabel : denyLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------- cards that mirror an approval (07.2-17)

/**
 * A card the server composed to mirror an approval (D-05, D-08, UI-SPEC R6): flagged `platformOwned` by the server and
 * linked to its request. Only these get the workspace badge, the visible preview, the warnings, the approval's status
 * and the decision with a note (T-07.2-17-01); every other card renders exactly as before.
 */
function approvalLinkOf(card: AgentCard): AgentCardApprovalLink | null {
  return card.platformOwned === true && card.approval ? card.approval : null;
}

/** ADR-0154: a started session that the device's owner has to allow. Its card stays, because it says so. */
const waitsForOwner = (link: AgentCardApprovalLink) =>
  link.kind === "work_zone.start" && link.status === "approved";
const isReceipt = (link: AgentCardApprovalLink) =>
  link.consent?.scope !== "answer" &&
  (link.status === "applied" || (link.status === "approved" && !waitsForOwner(link)));

/** Pill labels from the approval's status (UI-SPEC Status and notices); text at AA contrast in light and dark. */
const APPROVAL_STATUS: Record<
  ApprovalRequestStatus,
  { label: string; tone: string; icon: ComponentType<{ className?: string }> | null }
> = {
  pending: {
    label: "Pending",
    tone: "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300",
    icon: null,
  },
  approved: {
    label: "Approved",
    tone: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300",
    icon: CircleCheck,
  },
  applied: {
    label: "Applied",
    tone: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300",
    icon: CircleCheck,
  },
  failed: {
    label: "Failed",
    tone: "bg-red-100 text-red-800 dark:bg-red-400/15 dark:text-red-300",
    icon: CircleX,
  },
  denied: { label: "Denied", tone: "bg-muted text-muted-foreground", icon: CircleX },
  expired: { label: "Expired", tone: "bg-muted text-muted-foreground", icon: Hourglass },
};

function ApprovalStatusPill({ status }: { status: ApprovalRequestStatus }) {
  const s = APPROVAL_STATUS[status] ?? APPROVAL_STATUS.pending;
  const Icon = s.icon;
  return (
    <span
      role="status"
      aria-label={`Status: ${s.label}`}
      data-testid="agent-card-status"
      data-status={status}
      className={cn(CARD_STATUS, s.tone)}
    >
      {Icon ? (
        <Icon className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <span aria-hidden className="inline-flex size-1.5 rounded-full bg-amber-500" />
      )}
      {s.label}
    </span>
  );
}

/**
 * "Created by the workspace" (UI-SPEC Card mirror), described for screen readers. A connect card passes its language
 * (07.41 gap 2), so a Spanish card reads Spanish; every other card is English, like the app. `note` replaces the
 * description where no bot is around: a Work Zone session's card (07.42-16).
 */
export function WorkspaceBadge({
  id,
  language = "en",
  note = connectText(language, "workspace_badge_note"),
  compact = false,
}: {
  id: string;
  language?: ConnectLanguage;
  note?: string;
  compact?: boolean;
}) {
  const label = connectText(language, "workspace_badge");
  return (
    <>
      <Badge
        variant="outline"
        data-testid="agent-card-workspace"
        aria-describedby={id}
        title={compact ? label : undefined}
        className="h-auto border-transparent bg-transparent px-0 py-0 font-normal text-muted-foreground normal-case tracking-normal"
      >
        <ShieldCheck aria-hidden />
        {compact ? <span className="sr-only">{label}</span> : label}
      </Badge>
      <span id={id} className="sr-only">
        {note}
      </span>
    </>
  );
}

const PREVIEW_LINES = 6;

/**
 * The server's change excerpt (masked, ≤ 600 characters), shown as text because an owner may decide in the card. The
 * whole summary stays the card's description for screen readers, so the visual copy is hidden from them (never read
 * twice).
 */
function ChangePreview({ text }: { text: string }) {
  const lines = text.split("\n");
  const shown = lines.slice(0, PREVIEW_LINES);
  const more = lines.length - shown.length;
  return (
    <div
      data-testid="agent-card-preview"
      aria-hidden
      className="min-w-0 rounded-lg bg-muted/50 px-3 py-2 font-mono text-xs leading-5 dark:bg-white/[0.03]"
    >
      {shown.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: preview lines have no id and are replaced as a whole
        <div key={i} className="whitespace-pre-wrap break-words">
          {line.startsWith("+") ? (
            <>
              <span className="text-emerald-700 dark:text-emerald-400">+</span>
              {line.slice(1)}
            </>
          ) : (
            line
          )}
        </div>
      ))}
      {more > 0 ? (
        <p className="mt-1 font-sans text-muted-foreground">
          +{more} more {more === 1 ? "line" : "lines"}
        </p>
      ) : null}
    </div>
  );
}

/** A server-composed warning (taint, extended scan): amber, calm, one per line. */
function WarningLine({ text }: { text: string }) {
  return (
    <p
      data-testid="agent-card-warning"
      className="flex min-w-0 items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 text-xs leading-4 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <TriangleAlert className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  );
}

/**
 * A platform-owned card's notice (07.6, R1, UI-SPEC 8d): amber for a warning (outside content), muted for a neutral
 * line (no reply, a run reason). Server text, rendered as text; a bot's card never gets one (T-07.6-15-03).
 */
function NoticeLine({ notice }: { notice: NonNullable<AgentCard["notices"]>[number] }) {
  const warning = notice.tone === "warning";
  const Icon = warning ? TriangleAlert : Info;
  return (
    <p
      role="note"
      data-testid="agent-card-notice"
      data-tone={notice.tone}
      className={cn(
        "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4",
        warning
          ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
          : "bg-muted/40 text-muted-foreground",
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{notice.text}</span>
    </p>
  );
}

/** Why an approved change was not applied, in words (UI-SPEC Copywriting › failed reasons); never an API code. */
function failedReason(code: string | null | undefined, bot: string): string {
  switch (code) {
    case "stale_base":
      return `The file changed since this proposal. Ask ${bot} to propose again.`;
    case "path_exists":
      return "A file with this name was created since this proposal.";
    case "scope_gone":
      return "This memory no longer exists.";
    case "secret_detected":
      return "Not applied: the text contains a secret.";
    case "scope_full":
      return "This memory is full (2,000 files).";
    case "too_large":
      return "The file would be over 256 KB.";
    case "bot_deleted":
      return `${bot.charAt(0).toUpperCase()}${bot.slice(1)} was deleted. Nothing was changed.`;
    case "bot_disabled":
      return `${bot.charAt(0).toUpperCase()}${bot.slice(1)} is turned off. Nothing was changed.`;
    // HR (07.19): the month or change was refused when applied; nothing was confirmed.
    case "month_stale":
      return "The pay run's data changed since it was built. It is being rebuilt; confirm the new card.";
    case "unrouted_lines":
      return "Some people have pay but no route. Give them a route, then build again.";
    case "currency_mismatch":
      return "A line is in another currency than its route pays. Fix it, then build again.";
    case "negative_payout":
      return "A payout would be negative. Check the adjustments, then build again.";
    case "month_closed":
      return "That month is already confirmed. The change goes to next month instead.";
    default:
      return "Couldn't apply this change.";
  }
}

/** A field of the server's card by label (Memory, Readers…), or null. */
const fieldOf = (card: AgentCard, label: string) => card.fields.find((f) => f.label === label)?.value ?? null;

/**
 * The memory the change goes to, as the dialogs name it, from the server's Memory field ("{label} · {tag}"):
 * "You & Scout · Private" → "your private memory with Scout", "Scout notebook · Bot" → "Scout notebook",
 * "Ventas · Team" → "Ventas memory".
 */
function scopeText(card: AgentCard): string {
  const memory = fieldOf(card, "Memory");
  if (!memory) return "memory";
  const [label = memory, tag] = memory.split(" · ");
  if (tag === "Private" && label.startsWith("You & ")) return `your private memory with ${label.slice(6)}`;
  if (tag === "Bot") return label;
  return `${label} memory`;
}

/** The server's reader count ("Only you", "1 person", "12 people") as the UI-SPEC sentence, or null. */
function readerSentence(card: AgentCard): string | null {
  const readers = fieldOf(card, "Readers");
  if (!readers) return null;
  if (readers === "Only you") return "Only you will see this.";
  return `${readers} will see this.`;
}

/** The decision errors in words (UI-SPEC Copywriting › Decision errors); never an API code. */
function decisionError(err: unknown): string {
  if (isApiError(err)) {
    switch (err.code) {
      case "approval_action_changed":
        return "This proposal changed while you were reviewing it.";
      case "approval_already_decided":
        return "Someone already decided this proposal.";
      case "approval_expired":
        return "This proposal expired.";
      case "not_approver":
        return "You can't decide this proposal.";
    }
  }
  return errorMessage(err);
}

/** The card route's own rule: a card that shows less than the exact action is approved only where all of it is read. */
const showsAll = (link: AgentCardApprovalLink) => link.display === "exact" || link.display === undefined;

/**
 * ADR-0171: a change to a session whose text is too long for the stored card. Its owner reads all of it here, from the
 * review, and decides on the review's route. After outside content the review itself stays the place to decide.
 */
const readsHere = (card: AgentCard, link: AgentCardApprovalLink) =>
  link.kind === "work_zone.change" &&
  !showsAll(link) &&
  link.status === "pending" &&
  !card.decision &&
  !card.notices?.length &&
  (card.viewerCan ?? []).includes("decide");

/**
 * Approve / Deny on a card that mirrors an approval: a confirmation that names the file, the memory and its readers,
 * with an optional note (≤ 280, counter from 200, Cancel focused first); the decision names the hash the card rendered
 * (T-07.2-17-02).
 */
function LinkedDecisionButtons({
  messageId,
  card,
  link,
  read = false,
}: {
  messageId: string;
  card: AgentCard;
  link: AgentCardApprovalLink;
  /** The whole action is on screen, loaded from the review: the decision goes there. */
  read?: boolean;
}) {
  const qc = useQueryClient();
  const decide = useDecideApproval();
  const noteId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const approving = asking === "approved";
  // The approval names its own buttons (an HR month: Confirm month / Not now); memory proposals keep Approve / Deny.
  const approveAction = card.actions.find((a) => a.kind === "approve");
  const approveLabel = approveAction?.kind === "approve" ? approveAction.label : "Approve";
  const denyLabel = approveAction?.kind === "approve" ? (approveAction.denyLabel ?? "Deny") : "Deny";
  const hr = card.kind === "hr";
  const project = card.kind === "work_project" || card.kind === "work_project_update";
  const session = link.kind === "work_zone.change";
  const settings = link.kind === SETTINGS_CHANGE_KIND;
  const ask = (outcome: "approved" | "denied") => {
    setNote("");
    setAsking(outcome);
  };
  const confirm = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      const decision = {
        outcome: asking,
        actionHash: link.actionHash,
        note: note.trim() || undefined,
      };
      if (read) {
        await decide.mutateAsync({ id: link.id, ...decision });
        void refreshCard(qc, messageId);
      } else await decideCard(qc, messageId, decision);
      setAsking(null);
    } catch (err) {
      toast.error(decisionError(err));
      setAsking(null);
      // Changed, decided or expired meanwhile: show what the server holds now (a new hash, never auto-decided).
      if (isApiError(err, 409) || isApiError(err, 403)) void refreshCard(qc, messageId);
    } finally {
      setBusy(false);
    }
  };
  const readers = readerSentence(card);
  const counted = note.length >= 200;
  return (
    <>
      {read || showsAll(link) ? (
        <Button
          size="sm"
          className="max-lg:h-11"
          data-testid={
            card.workProject
              ? "work-project-create"
              : card.workProjectUpdate
                ? "work-project-update-apply"
                : "agent-card-approve"
          }
          onClick={() => ask("approved")}
        >
          <Check />
          {approveLabel}
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        className="max-lg:h-11"
        data-testid={project ? "work-project-cancel" : "agent-card-deny"}
        onClick={() => ask("denied")}
      >
        <X />
        {denyLabel}
      </Button>
      <Dialog open={asking !== null} onOpenChange={(o) => !busy && !o && setAsking(null)}>
        <DialogContent
          data-testid="agent-card-confirm"
          data-outcome={asking ?? undefined}
          initialFocus={cancelRef}
        >
          <DialogHeader>
            <DialogTitle>
              {hr || project || settings
                ? `${approving ? approveLabel : denyLabel}?`
                : approving
                  ? "Approve and apply?"
                  : "Deny this proposal?"}
            </DialogTitle>
            <DialogDescription>
              {settings
                ? approving
                  ? "The settings on this card change now, with your permissions."
                  : "The settings stay as they are."
                : project || session
                  ? approving
                    ? `“${card.title}” runs once with your permissions.`
                    : session
                      ? "The session will stay as it is."
                      : "Nothing changes if you cancel this proposal."
                  : hr
                    ? approving
                      ? `“${card.title}” is applied once and recorded in the HR log.`
                      : `Nothing changes. Everyone in this conversation sees that you chose “${denyLabel}”.`
                    : approving
                      ? `“${card.title}” is saved to ${scopeText(card)}.${readers ? ` ${readers}` : ""}`
                      : `Nothing changes in ${scopeText(card)}. Everyone in this conversation sees that you denied it.`}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={noteId}>Note (optional)</Label>
            <Textarea
              id={noteId}
              data-testid="agent-card-note-input"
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
              <p
                id={`${noteId}-count`}
                data-testid="agent-card-note-count"
                className="justify-self-end text-muted-foreground text-xs tabular-nums"
              >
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
              onClick={() => setAsking(null)}
            >
              Cancel
            </Button>
            <Button
              variant={approving ? "default" : "destructive"}
              className="max-lg:h-11"
              disabled={busy}
              data-testid="agent-card-confirm-submit"
              onClick={() => void confirm()}
            >
              {busy ? <Spinner /> : approving ? <Check /> : <X />}
              {hr || project || settings
                ? approving
                  ? approveLabel
                  : denyLabel
                : approving
                  ? "Approve and apply"
                  : "Deny"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The footer of a linked card: Review changes, then Approve / Deny, the waiting line or the decision with its note. */
function LinkedFooter({
  messageId,
  card,
  link,
  openTarget,
}: {
  messageId: string;
  card: AgentCard;
  link: AgentCardApprovalLink;
  openTarget: string | null;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const known = card.viewerCan !== undefined;
  const mayDecide = (card.viewerCan ?? []).includes("decide");
  const pending = link.status === "pending" && !card.decision;
  const requester = me !== null && link.requestedForUserId === me;
  const decider = pending && mayDecide && link.kind !== "agent.delegate_change";
  // The review opens for whoever may decide, asked for it or decided it (everyone else gets not found there).
  const mayOpen = mayDecide || requester || (me !== null && card.decision?.by.id === me);
  const waiting = pending && known && !mayDecide;
  const showOpen = !!openTarget && mayOpen;
  const here = readsHere(card, link);
  const review = useApproval(here ? link.id : null);
  const whole =
    here && review.data?.actionHash === link.actionHash && review.data.view.type === "fields"
      ? review.data.view.sessionChange
      : undefined;
  // Approving waits for the review, so the review is the main action and this card offers no Approve that would fail.
  const reviewFirst = decider && !showsAll(link) && !whole;
  if (!showOpen && !decider && !waiting && !card.decision) return null;
  const actions = (
    <div data-testid="agent-card-actions" className={CARD_ACTIONS}>
      {showOpen && openTarget ? (
        <Link
          href={openTarget}
          data-testid="agent-card-open"
          className={cn(
            buttonVariants({ size: "sm", variant: reviewFirst && !review.isLoading ? "default" : "outline" }),
            "max-lg:h-11",
          )}
        >
          {reviewFirst
            ? "Review and approve"
            : (card.actions.find((a) => a.kind === "open")?.label ?? "Review changes")}
          <ArrowRight />
        </Link>
      ) : null}
      {decider ? (
        <span className="flex items-center gap-2 @[26rem]:ml-auto">
          <LinkedDecisionButtons messageId={messageId} card={card} link={link} read={!!whole} />
        </span>
      ) : null}
      {waiting ? (
        <p
          data-testid="agent-card-waiting"
          className="min-w-0 basis-full text-muted-foreground text-xs leading-4 @[26rem]:ml-auto @[26rem]:basis-auto"
        >
          Waiting for a reviewer
        </p>
      ) : null}
      {card.decision ? (
        <span className="grid min-w-0 basis-full gap-1 @[26rem]:ml-auto @[26rem]:basis-auto">
          <DecisionLine decision={card.decision} />
          {card.decision.note ? (
            <p data-testid="agent-card-note" className="break-words text-muted-foreground text-xs leading-4">
              “{card.decision.note}”
            </p>
          ) : null}
        </span>
      ) : null}
    </div>
  );
  if (!here) return actions;
  const texts = whole
    ? (["current", "proposed"] as const).flatMap((side) =>
        whole[side] === undefined ? [] : [{ label: sessionTextLabel(whole.action, side), text: whole[side] }],
      )
    : [];
  return (
    <>
      <div data-testid="agent-card-whole-text" className="grid min-w-0 gap-2 px-3.5 pb-3">
        {whole ? (
          texts.map(({ label, text }) => (
            <div key={label} className="min-w-0">
              <p className="text-[11.5px] text-muted-foreground">{label}</p>
              <div className="mt-1 min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-[13.5px] leading-5 dark:bg-white/[0.03]">
                <UntrustedText text={text} clampLines={8} />
              </div>
            </div>
          ))
        ) : review.isLoading ? (
          <p role="status" className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Spinner /> Loading the whole text…
          </p>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            The text could not be loaded here. Open the review to read it.
          </p>
        )}
      </div>
      {actions}
    </>
  );
}

// ---------------------------------------------------------------- 07.5-14: action and Work Zone proposal cards

/**
 * The two 07.5 linked kinds (D-02, D-03, D-04, P-07, UI-SPEC Surfaces 1 and 3, R6, R8, R9): a bot's action that needs
 * approval (`tool.call`) and a Work Zone session a bot proposes (`work_zone.start`). The server composes every field,
 * label and the card's display (`exact` in the requester's own DM, `summary` everywhere else, `review_only` when a
 * value did not fit), so the browser never renders a value the server did not put in the card (T-07.5-14-01). Values
 * are model output: `UntrustedText`, text nodes only, revealed characters as chips (T-07.5-14-02). Buttons follow
 * `viewerCan`, the requester id and `display`, and the API decides again (T-07.5-14-03); a summary or review-only card
 * never offers Approve, because the server refuses it there (T-07.5-14-04). Other cards never reach this code.
 */

type LinkedKind = "tool" | "work_zone" | "automation";

function linkedKindOf(link: AgentCardApprovalLink | null): LinkedKind | null {
  if (link?.kind === "tool.call") return "tool";
  if (link?.kind === "work_zone.start") return "work_zone";
  if (link?.kind === "automation.create") return "automation";
  return null;
}

const clockFmt = clockFormat("en", { hour: "numeric", minute: "2-digit" });
const fullFmt = clockFormat("en", { dateStyle: "medium", timeStyle: "short" });
/** "10:33 AM". */
const clockOf = (iso: string) => clockFmt.format(new Date(iso));

/**
 * The card's timer (UI-SPEC "Timer"): "Expires in {n} h" rounded to the nearest hour (a card posted a moment ago reads
 * "24 h", as its request lasts 24 hours), "Expires in {n} min" under one hour, "Expired" after.
 */
export function cardExpiresIn(iso: string, now: number = Date.now()): string {
  const left = new Date(iso).getTime() - now;
  if (left <= 0) return "Expired";
  const minutes = Math.max(1, Math.ceil(left / 60_000));
  if (minutes < 60) return `Expires in ${minutes} min`;
  const hours = Math.max(1, Math.round(left / 3_600_000));
  return hours <= 48 ? `Expires in ${hours} h` : `Expires in ${Math.round(hours / 24)} days`;
}

/** Re-renders once `deadline` passes, so "Approved" turns "Not used" and a timer moves on without a reload. */
export function useNow(deadline: string | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const left = new Date(deadline).getTime() - Date.now();
    if (left < 0 || left > 24 * 3_600_000 + 60_000) return;
    const t = window.setTimeout(() => setNow(Date.now()), left + 1000);
    return () => window.clearTimeout(t);
  }, [deadline]);
  return now;
}

/** The pill of a 07.5 card (UI-SPEC R6): Pending · Approved · Used · Not used · Denied · Expired, or the proposal's. */
function LinkedPill({
  kind,
  status,
  useBy,
  now,
}: {
  kind: string;
  status: ApprovalRequestStatus;
  useBy: string | null | undefined;
  now: number;
}) {
  return <PillView p={pillOf(kind, status, useBy, now)} status={status} />;
}

/**
 * The automation proposal's pill (07.6, UI-SPEC Surface 5 States): Proposed · Creating… · Created · Created with changes
 * (applied from the editor, R5) · Discarded · Expired · Failed, from the approval's status.
 */
export function automationPillOf(
  status: ApprovalRequestStatus,
  edited: boolean | undefined,
): ReturnType<typeof pillOf> {
  switch (status) {
    case "pending":
      return { label: "Proposed", tone: STATUS.pending.tone, icon: "dot" };
    case "approved":
      return { label: "Creating…", tone: STATUS.running.tone, icon: "spinner" };
    case "applied":
      return {
        label: edited ? "Created with changes" : "Created",
        tone: STATUS.succeeded.tone,
        icon: CircleCheck,
      };
    case "denied":
      return { label: "Discarded", tone: STATUS.cancelled.tone, icon: CircleX };
    case "expired":
      return { label: "Expired", tone: STATUS.cancelled.tone, icon: Hourglass };
    case "failed":
      return { label: "Failed", tone: STATUS.failed.tone, icon: CircleX };
  }
}

function PillView({ p, status }: { p: ReturnType<typeof pillOf>; status: ApprovalRequestStatus }) {
  const Icon = p.icon === "dot" || p.icon === "spinner" ? null : p.icon;
  return (
    <span
      role="status"
      aria-label={`Status: ${p.label}`}
      data-testid="agent-card-status"
      data-status={status}
      className={cn(CARD_STATUS, p.tone)}
    >
      {Icon ? (
        <Icon className="size-3.5 shrink-0" aria-hidden />
      ) : p.icon === "spinner" ? (
        <Spinner className="size-3.5" />
      ) : (
        <span
          aria-hidden
          className={cn(
            "inline-flex size-1.5 rounded-full",
            status === "pending" ? "bg-amber-500" : "bg-primary dark:bg-blue-300",
          )}
        />
      )}
      {p.label}
    </span>
  );
}

/** A section label inside the card (ACTION, WHAT {BOT} WILL SEND): the kind row's style, a level-4 heading. */
function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <p role="heading" aria-level={4} className="font-medium text-xs text-muted-foreground">
      {children}
    </p>
  );
}

/** One quiet line under the fields (timer, waiting, privacy, state), 12/400 muted with its glyph. */
function CardLine({
  testId,
  icon: Icon,
  id,
  tone,
  children,
}: {
  testId: string;
  icon: LucideIcon;
  id?: string;
  tone?: "danger";
  children: ReactNode;
}) {
  return (
    <p
      id={id}
      data-testid={testId}
      className={cn(
        "flex min-w-0 items-start gap-1.5 text-xs leading-4",
        tone === "danger" ? "text-red-800 dark:text-red-300" : "text-muted-foreground",
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

/** A label's id-safe key: "Due date" → "due-date". */
const keyOf = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "field";

/** A value that reads as a block (UI-SPEC "Block values"): it has a newline or is longer than 160 characters. */
const isBlock = (value: string) => value.includes("\n") || value.length > 160;

/** A revealed invisible character as the server writes it (UI-SPEC "Untrusted text"). */
const HIDDEN_MARKER = /⟨U\+[0-9A-F]{4,6}⟩/;

/**
 * Short argument pairs share a line when they fit. Action details keep their aligned columns.
 * Labels sit above values below 26rem. Values use 14/400 through
 * `UntrustedText`, block values clamped to 6 lines with Show more (display only: the full value is in the card).
 */
export function ToolFieldList({
  fields,
  section,
  inline = false,
  browser = null,
  clamp = true,
}: {
  fields: AgentCard["fields"];
  section: "action" | "value";
  /** The summary card's two fields side by side from 26rem (UI-SPEC Surface 1 "Summary view"). */
  inline?: boolean;
  /** 07.8 (Surface 6): a browser action's page, so Page reads as the host chip and Session carries the lock. */
  browser?: NonNullable<AgentCardApprovalLink["browser"]> | null;
  /** False where a person must have the whole value in front of them: no Show more. */
  clamp?: boolean;
}) {
  return (
    <dl
      className={cn(
        section === "value"
          ? "flex min-w-0 flex-wrap items-start gap-x-6 gap-y-1.5"
          : "grid min-w-0 gap-y-2.5 @[26rem]:gap-y-1.5",
        inline && "@[26rem]:grid-cols-2 @[26rem]:gap-x-4",
      )}
    >
      {fields.map((f, i) => {
        const block = isBlock(f.value);
        const mono = section === "action" && (f.label === "Tool" || f.label === "Target");
        const page = !!browser && section === "action" && f.label === "Page";
        const session = !!browser && section === "action" && f.label === "Session" && browser.signedIn;
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: fields have no id and are replaced as a whole
            key={`${i}:${f.label}`}
            className={cn(
              "min-w-0 gap-y-0.5",
              section === "value" && !block
                ? "flex max-w-full flex-col gap-x-2 @[26rem]:flex-row @[26rem]:flex-wrap @[26rem]:items-baseline"
                : inline
                  ? "grid @[26rem]:gap-x-3 @[26rem]:grid-cols-[auto_minmax(0,1fr)]"
                  : "grid basis-full @[26rem]:gap-x-3 @[26rem]:grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)]",
            )}
          >
            <dt className="min-w-0 wrap-anywhere pt-px text-muted-foreground text-xs leading-5">{f.label}</dt>
            <dd
              data-testid={`agent-card-${section}-field-${keyOf(f.label)}`}
              className={cn(
                "min-w-0 text-sm leading-5",
                mono && "break-all font-mono text-[13px]",
                ((section === "action" && f.label === "Source") || session) && "flex items-start gap-1.5",
              )}
            >
              {section === "action" && f.label === "Source" ? (
                <Plug className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              ) : null}
              {session ? (
                <LockKeyhole className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              ) : null}
              {page && browser ? (
                // The host from the server's stored call (never bot text), with its scheme: T-07.8-20-03.
                <HostChip host={browser.host} secure={browser.secure} className="text-[13px]" />
              ) : block ? (
                <div
                  data-testid="agent-card-block-value"
                  className="min-w-0 rounded-lg bg-muted/50 px-3 py-2 dark:bg-white/[0.03]"
                >
                  <UntrustedText text={f.value} {...(clamp ? { clampLines: 6 } : {})} />
                </div>
              ) : (
                <UntrustedText text={f.value} mono={mono} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** The server's notices, sorted by what they are (UI-SPEC Surface 1): known copy is matched exactly, the rest warns. */
const TRUNCATED_NOTICE = "Some values are too long for the card. Review them in full before approving.";
const HIDDEN_NOTICE = "Contains hidden characters, shown as ⟨U+…⟩.";
const MASKED_NOTICE = "A value looks like a secret and is masked.";

/** The requester's name in a summary title the server composed ("{bot} wants to run {tool} for {person}"). */
function summaryRequester(card: AgentCard): string | null {
  // 07.8 (Surface 6): "{bot} wants to click on {host} for {requester}" (the server's browser summary title).
  if (approvalLinkOf(card)?.browser) {
    const at = card.title.lastIndexOf(" for ");
    return at >= 0 ? card.title.slice(at + 5).trim() || null : null;
  }
  const tool = fieldOf(card, "Tool");
  if (!tool) return null;
  const marker = ` wants to run ${tool} for `;
  const at = card.title.indexOf(marker);
  return at >= 0 ? card.title.slice(at + marker.length).trim() || null : null;
}

/** "It runs with the organization's account." from the exact card's Source (the viewer is the requester). */
function runsWith(card: AgentCard): string {
  const source = fieldOf(card, "Source") ?? "";
  if (source.endsWith(" · MCP server")) return "It runs with the organization's account.";
  if (source.endsWith(" · your account") || source.startsWith("Keychain key ")) {
    return "It runs with your account.";
  }
  return "It runs for you.";
}

/** A refused card decision in words; a changed action asks to open the review again (UI-SPEC Interaction › Card). */
function cardDecisionError(err: unknown, kind?: string): string {
  if (isApiError(err, 409) && err.code === "approval_action_changed") {
    return kind === "automation.create"
      ? "This proposal changed. Open it to review again."
      : "This request changed. Open it to review again.";
  }
  return reviewDecisionError(err);
}

type DialogCopy = {
  title: string;
  body: string;
  repeatBody?: string;
  confirm: string;
  /** The optional note (07.2's Textarea, 280, counter from 200). */
  note: boolean;
  placeholder?: string;
};

/**
 * The two decision buttons of a 07.5 card and their confirmation (Cancel focused first; a bottom sheet below 640).
 * `approve` is null on a review-only card (Deny only). A disabled Start stays focusable (`aria-disabled`) and is
 * described by its visible reason; clicking it does nothing. The decision names the hash the card rendered.
 */
function ChatApprovalDuration({
  link,
  value,
  onChange,
  busy,
}: {
  link: AgentCardApprovalLink;
  value: ApprovalScope;
  onChange: (value: ApprovalScope) => void;
  busy: boolean;
}) {
  const { data } = useApproval(link.id);
  if (!data || data.actionHash !== link.actionHash || !data.viewerCan.includes("decide")) return null;
  return (
    <>
      <ApprovalPrediction shadow={data.shadow} />
      <ApprovalDuration busy={busy} scopes={data.reusableScopes} value={value} onChange={onChange} />
    </>
  );
}

function CardDecision({
  messageId,
  link,
  approve,
  deny,
  copy,
  read = false,
  onDecided,
}: {
  messageId: string;
  link: AgentCardApprovalLink;
  /** The whole action is on screen, loaded from the review: the decision goes there. */
  read?: boolean;
  approve: { label: string; icon: LucideIcon; testId: string; disabledBy?: string | null } | null;
  deny: { label: string; testId: string };
  /** Without `approved`, approving takes one press: the card already says everything the dialog would (ADR-0154). */
  copy: { approved?: DialogCopy; denied?: DialogCopy };
  onDecided: (outcome: "approved" | "denied", decided: AgentCard, scope: ApprovalScope) => void;
}) {
  const qc = useQueryClient();
  const decide = useDecideApproval();
  const noteId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<ApprovalScope>("once");
  const c = asking ? (copy[asking] ?? null) : null;
  const ask = (outcome: "approved" | "denied") => {
    if (!copy[outcome]) {
      void confirm(outcome);
      return;
    }
    setNote("");
    setScope("once");
    setAsking(outcome);
  };
  const confirm = async (outcome: "approved" | "denied") => {
    setBusy(true);
    try {
      const decision = {
        outcome,
        actionHash: link.actionHash,
        ...scopeRequest(outcome, scope),
        note: copy[outcome]?.note ? note.trim() || undefined : undefined,
      };
      let decided: AgentCard | undefined;
      if (read) {
        await decide.mutateAsync({ id: link.id, ...decision });
        await refreshCard(qc, messageId);
        decided = qc.getQueryData<AgentCard>(cardKeys.card(messageId));
      } else decided = await decideCard(qc, messageId, decision);
      setAsking(null);
      if (decided) onDecided(outcome, decided, scope);
    } catch (err) {
      toast.error(cardDecisionError(err, link.kind));
      setAsking(null);
      // Changed, decided or expired meanwhile: show what the server holds now (never decided by itself).
      if (isApiError(err, 409) || isApiError(err, 403)) void refreshCard(qc, messageId);
    } finally {
      setBusy(false);
    }
  };
  const counted = note.length >= 200;
  const ApproveIcon = approve?.icon ?? Check;
  // A repeat-action review can be taller than the chat on enlarged text. Base UI
  // can move focus without scrolling, including back from the dialog close button.
  const revealAction = (event: React.FocusEvent<HTMLButtonElement>) =>
    event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  return (
    <>
      {approve ? (
        <Button
          size="sm"
          className="max-lg:h-11 max-sm:flex-1 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid={approve.testId}
          disabled={busy}
          onFocus={revealAction}
          aria-disabled={approve.disabledBy ? true : undefined}
          aria-describedby={approve.disabledBy ?? undefined}
          onClick={() => (approve.disabledBy ? undefined : ask("approved"))}
        >
          {busy && !asking ? <Spinner /> : <ApproveIcon />}
          {approve.label}
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        className="max-lg:h-11 max-sm:flex-1"
        data-testid={deny.testId}
        disabled={busy}
        onFocus={revealAction}
        onClick={() => ask("denied")}
      >
        <X />
        {deny.label}
      </Button>
      <Dialog open={asking !== null} onOpenChange={(o) => !busy && !o && setAsking(null)}>
        <DialogContent
          data-testid="agent-card-confirm"
          data-outcome={asking ?? undefined}
          initialFocus={cancelRef}
        >
          <DialogHeader>
            <DialogTitle>{c?.title}</DialogTitle>
          </DialogHeader>
          {/* Reusable scopes arrive after the dialog opens. Keep both actions in place as the review grows. */}
          <DialogBody
            className="grid min-h-16 flex-auto content-start gap-5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            role="region"
            aria-label="Decision details"
            tabIndex={0}
          >
            <DialogDescription>
              {scope !== "once" && c?.repeatBody ? c.repeatBody : c?.body}
            </DialogDescription>
            {asking === "approved" && link.kind === "tool.call" && !link.browser ? (
              <ChatApprovalDuration link={link} busy={busy} value={scope} onChange={setScope} />
            ) : null}
            {c?.note ? (
              <div className="grid gap-2">
                <Label htmlFor={noteId}>Note (optional)</Label>
                <Textarea
                  id={noteId}
                  data-testid="agent-card-note-input"
                  value={note}
                  maxLength={APPROVAL_NOTE_MAX}
                  rows={3}
                  className="min-h-20"
                  placeholder={c.placeholder}
                  aria-describedby={counted ? `${noteId}-count` : undefined}
                  disabled={busy}
                  onChange={(e) => setNote(e.target.value)}
                />
                {counted ? (
                  <p
                    id={`${noteId}-count`}
                    data-testid="agent-card-note-count"
                    className="justify-self-end text-muted-foreground text-xs tabular-nums"
                  >
                    {note.length}/{APPROVAL_NOTE_MAX}
                  </p>
                ) : null}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter className="shrink-0">
            <Button
              ref={cancelRef}
              variant="outline"
              className="scroll-my-1 max-lg:h-11"
              disabled={busy}
              onFocus={revealAction}
              onClick={() => setAsking(null)}
            >
              Cancel
            </Button>
            <Button
              variant={asking === "approved" ? "default" : "destructive"}
              className="scroll-my-1 max-lg:h-11"
              disabled={busy}
              data-testid="agent-card-confirm-submit"
              onFocus={revealAction}
              onClick={() => (asking ? void confirm(asking) : undefined)}
            >
              {busy ? <Spinner /> : asking === "approved" ? <ApproveIcon /> : <X />}
              {c?.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * The decided state of a 07.5 card's footer: the decision line (focus lands here after deciding) and the note. The note
 * shows only on a card that shows the exact action (W-1): a summary or review-only card's readers may not see the
 * values a note can quote, so the server leaves it out and the browser never renders one it got anyway.
 */
function DecidedBlock({
  decision,
  display,
  verbs,
  focusRef,
  children,
}: {
  decision: NonNullable<AgentCard["decision"]>;
  display: AgentCardApprovalLink["display"];
  verbs?: { approved: string; denied: string };
  focusRef: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
}) {
  return (
    <div
      ref={focusRef}
      tabIndex={-1}
      data-testid="agent-card-decided"
      className="grid min-w-0 basis-full gap-1 outline-none @[26rem]:ml-auto @[26rem]:basis-auto"
    >
      <DecisionLine decision={decision} {...(verbs ? { verbs } : {})} />
      {decision.note && display === "exact" ? (
        <p data-testid="agent-card-note" className="break-words text-muted-foreground text-xs leading-4">
          “{decision.note}”
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** Focus moves to the decided block once the server took a decision made in this card (UI-SPEC Focus management). */
export function useFocusAfterDecision(decided: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (pending && decided) {
      ref.current?.focus();
      setPending(false);
    }
  }, [pending, decided]);
  return { ref, arm: () => setPending(true), setPending };
}

/**
 * A bot's action that needs approval (Surface 1). Exact: ACTION, WHAT {BOT} WILL SEND and the timer, Approve / Deny for
 * a decider. Review-only: the truncation notice, Review (primary) and Deny. Summary: who wants what for whom, Tool and
 * Source, the waiting and privacy lines, Review only for the requester and the deciders.
 */
/** What did not happen when a browser approval expires ("Nothing was clicked."). */
const BROWSER_DONE: Record<NonNullable<AgentCardApprovalLink["browser"]>["action"], string> = {
  click: "clicked",
  type: "typed",
  select: "chosen",
  press: "pressed",
  scroll: "done",
  open: "opened",
  publish: "published",
};

/** ADR-0167: a publication's own fields (`browserActionView`): the exact text in as many parts as it needs. */
const PUBLISHED_FIELD = /^(?:Text(?: \d+ of \d+)?|Files|For)$/;

function ToolCallCard({
  privateChat,
  mail,
  messageId,
  card,
  link,
  bot,
}: {
  messageId: string;
  card: AgentCard;
  link: AgentCardApprovalLink;
  bot: string;
  privateChat: boolean;
  mail: MailPreview | null;
}) {
  const [editing, setEditing] = useState(false);
  const editRef = useRef<HTMLButtonElement>(null);
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const now = useNow(link.status === "approved" ? link.useBy : link.expiresAt);
  const after = useFocusAfterDecision(!!card.decision);
  const display = link.display ?? "summary";
  const known = card.viewerCan !== undefined;
  const mayDecide = (card.viewerCan ?? []).includes("decide");
  const requester = me !== null && link.requestedForUserId === me;
  const pending = link.status === "pending" && !card.decision;
  const decider = pending && mayDecide && display !== "summary";
  const openTarget = openTargetOf(card);
  const reviewable = link.privateReview && card.viewerCanReview;
  const review = useApproval(reviewable ? link.id : null);
  const progress =
    reviewable && !review.isError && matchesPrivateReview(link, review.data)
      ? review.data?.quorum
      : undefined;
  const showOpen =
    !!openTarget && (reviewable || mayDecide || requester || (me !== null && card.decision?.by.id === me));
  const waitingFor = link.waitingFor ?? "Waiting for an approver";

  const notices = link.warnings.filter((w) => w !== TRUNCATED_NOTICE);
  const hidden = notices.includes(HIDDEN_NOTICE) || card.fields.some((f) => HIDDEN_MARKER.test(f.value));
  const warnings = notices.filter((w) => w !== HIDDEN_NOTICE && w !== MASKED_NOTICE);
  const masked = notices.includes(MASKED_NOTICE);

  // 07.8 (UI-SPEC Surface 6, R8): a browser action's card is Action, Element, Page and Session, then what it types.
  const browser = link.browser ?? null;
  const browserVerb = browser ? BROWSER_DONE[browser.action] : null;
  const publishes = browser?.action === "publish";
  const isValue = (label: string) => (publishes ? PUBLISHED_FIELD.test(label) : label === "Value");
  const actionCount =
    display === "summary" ? card.fields.length : Math.min(link.actionFields ?? 2, card.fields.length);
  const actionFields = browser
    ? display === "summary"
      ? card.fields
      : card.fields.filter((f) => !isValue(f.label))
    : card.fields.slice(0, actionCount);
  const valueFields = browser
    ? display === "summary"
      ? []
      : card.fields.filter((f) => isValue(f.label))
    : card.fields.slice(actionCount);
  const expires = link.expiresAt ? (
    <time dateTime={link.expiresAt} title={fullFmt.format(new Date(link.expiresAt))}>
      {cardExpiresIn(link.expiresAt, now)}
    </time>
  ) : null;
  const useByPassed = !!link.useBy && new Date(link.useBy).getTime() < now;
  const person = summaryRequester(card);
  const account = requester && display === "exact" ? link.account : undefined;
  const name = account && "name" in account ? accountName(account) : null;
  const gone = account && "removed" in account;
  const accountFact = link.account ? (
    <dl className="grid gap-x-3 gap-y-1 text-sm @[26rem]:grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)]">
      <dt className="text-muted-foreground text-xs leading-5">Account</dt>
      <dd className="flex items-start gap-1.5 break-words" data-testid="tool-call-account">
        <UserRound aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        {name && account && "name" in account ? (
          <span className="min-w-0 break-words">{name + (account.isDefault ? " (default)" : "")}</span>
        ) : gone ? (
          <span data-testid="tool-call-account-gone">This account was removed.</span>
        ) : person ? (
          "One of " + person + "'s accounts"
        ) : (
          "One of the requester's accounts"
        )}
      </dd>
    </dl>
  ) : null;
  const tool = fieldOf(card, "Tool") ?? "it";
  const canEdit = mail?.editable && decider && !gone && !hidden && !masked;
  const mailReview = mail && decider && !progress && showOpen && openTarget;
  const editorOpen = canEdit && editing;

  const stateLine = (() => {
    switch (link.status) {
      case "approved":
        if (!link.useBy) return null;
        return useByPassed ? (
          <CardLine testId="agent-card-state-line" icon={Hourglass}>
            {browser
              ? `The page closed or changed before ${bot} could do it. Ask again if you still need it.`
              : `Approved, but ${bot} didn't run it before ${clockOf(link.useBy)}. Ask again if you still need it.`}
          </CardLine>
        ) : (
          <CardLine testId="agent-card-state-line" icon={Clock}>
            {bot} runs it once, before {clockOf(link.useBy)}.
          </CardLine>
        );
      case "applied":
        return (
          <CardLine testId="agent-card-state-line" icon={CircleCheck}>
            {publishes
              ? `Approved${link.usedAt ? ` at ${clockOf(link.usedAt)}` : ""}. ${bot} could publish only this, for 10 minutes.`
              : link.usedAt
                ? `Ran once at ${clockOf(link.usedAt)}.`
                : "Ran once."}
          </CardLine>
        );
      case "expired":
        return (
          <CardLine testId="agent-card-state-line" icon={Hourglass}>
            {browserVerb
              ? `No one decided within 15 minutes. Nothing was ${browserVerb}.`
              : "No one decided within 24 hours. Nothing was run."}
          </CardLine>
        );
      default:
        return null;
    }
  })();

  const onDecided = (outcome: "approved" | "denied", _card: AgentCard, scope: ApprovalScope) => {
    if (outcome === "approved")
      toast.success(scope === "once" ? `Approved. ${bot} runs it once.` : approvalReceipt(scope));
    else toast(`Denied. ${bot} won't run it.`);
    after.arm();
  };

  return (
    <>
      <div className="grid gap-3 px-3.5 pb-3.5">
        {mail ? (
          <div className="grid min-w-0 gap-2.5">
            {actionFields.length > 2 ? (
              <ToolFieldList fields={actionFields.slice(2)} section="action" />
            ) : null}
            {accountFact}
            {pending || link.status === "failed" ? (
              <MailFields fields={valueFields} editing={editorOpen} />
            ) : (
              <details>
                <summary className="cursor-pointer text-sm font-medium">View email</summary>
                <div className="pt-3">
                  <MailFields fields={valueFields} />
                </div>
              </details>
            )}
          </div>
        ) : display === "summary" ? (
          <>
            <ToolFieldList fields={actionFields} section="action" inline />
            {accountFact}
          </>
        ) : (
          <>
            <div className="grid gap-2">
              <SectionLabel>Action</SectionLabel>
              <ToolFieldList fields={actionFields} section="action" browser={browser} />
              {accountFact}
            </div>
            {valueFields.length > 0 ? (
              <div className="grid gap-2 border-t pt-3">
                <SectionLabel>
                  {publishes
                    ? privateChat
                      ? "What will be published"
                      : `What ${bot} will publish`
                    : privateChat
                      ? browser
                        ? "Text to enter"
                        : "What will be sent"
                      : browser
                        ? `What ${bot} will type`
                        : `What ${bot} will send`}
                </SectionLabel>
                <ToolFieldList fields={valueFields} section="value" clamp={!publishes} />
              </div>
            ) : null}
          </>
        )}
        {warnings.map((w) => (
          <WarningLine key={w} text={w} />
        ))}
        {hidden ? <WarningLine text={HIDDEN_NOTICE} /> : null}
        {masked ? (
          <CardLine testId="agent-card-masked" icon={KeyRound}>
            {MASKED_NOTICE}
          </CardLine>
        ) : null}
        {browser?.signedIn && display !== "summary" ? (
          <CardLine testId="agent-card-browser-why" icon={LockKeyhole}>
            {bot} is signed in to {browser.host} with your account, so it asks before acting.
          </CardLine>
        ) : null}
        {pending && display !== "summary" && (mayDecide || !known) ? (
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <CardLine testId="agent-card-timer" icon={browser ? Timer : Clock}>
              {browser
                ? "Runs once, while the page is open"
                : mail || display === "review_only"
                  ? "Runs once"
                  : "Runs once, with exactly these values"}
              {expires ? <> · {expires}</> : null}
            </CardLine>
            {mailReview && !editorOpen ? (
              <Link
                href={mailReview}
                data-testid="agent-card-open"
                className="inline-flex min-h-8 items-center gap-1 rounded-sm text-xs font-medium text-primary hover:underline focus-visible:ring-2 max-lg:min-h-11"
              >
                Review <ArrowRight className="size-3.5" aria-hidden />
              </Link>
            ) : null}
          </div>
        ) : null}
        {pending && known && !mayDecide && display !== "summary" ? (
          <CardLine testId="agent-card-waiting" icon={Hourglass}>
            {waitingFor}.{requester ? " You can't approve your own request." : ""}
          </CardLine>
        ) : null}
        <QuorumProgress value={progress} />
        {pending && display === "summary" ? (
          <CardLine testId="agent-card-waiting" icon={Hourglass}>
            {waitingFor}
            {expires ? <> · {expires}</> : null}
          </CardLine>
        ) : null}
        {display === "summary" ? (
          <CardLine testId="agent-card-privacy" icon={Users}>
            Only {person ?? "the person who asked"} and the approvers can see the details.
          </CardLine>
        ) : null}
        {stateLine}
        {display === "review_only" && pending ? (
          <CardLine testId="agent-card-truncated" icon={Info}>
            {TRUNCATED_NOTICE}
          </CardLine>
        ) : null}
      </div>
      {editorOpen && mail ? (
        <div className="px-3.5 pb-3.5">
          <PrivateMailEditor
            mail={mail}
            link={link}
            messageId={messageId}
            onDenied={() => {
              setEditing(false);
              after.arm();
            }}
            close={() => {
              setEditing(false);
              requestAnimationFrame(() => editRef.current?.focus());
            }}
          />
        </div>
      ) : showOpen || decider || card.decision ? (
        <div data-testid="agent-card-actions" className={CARD_ACTIONS}>
          {progress && showOpen ? (
            <PrivateQuorumReview
              pointer={link}
              label={
                progress.canDecide
                  ? progress.requesterConfirmation?.canConfirm
                    ? "Review and confirm"
                    : "Review and vote"
                  : "Review"
              }
            />
          ) : !mailReview && showOpen && openTarget ? (
            <Link
              href={openTarget}
              data-testid="agent-card-open"
              className={cn(
                buttonVariants({
                  size: "sm",
                  variant: decider && display === "review_only" ? "default" : "outline",
                }),
                "max-lg:h-11 max-sm:w-full",
              )}
            >
              {card.actions.find((a) => a.kind === "open")?.label ?? "Review"}
              <ArrowRight />
            </Link>
          ) : null}
          {canEdit ? (
            <Button
              type="button"
              ref={editRef}
              data-testid="edit-mail"
              variant="ghost"
              size="sm"
              onClick={() => setEditing(true)}
              className="max-lg:h-11"
            >
              <PencilLine /> Edit
            </Button>
          ) : null}
          {decider ? (
            <span
              className={cn(
                "flex items-center gap-2",
                mail ? "ml-auto flex-wrap" : "max-sm:w-full @[26rem]:ml-auto",
              )}
            >
              <CardDecision
                messageId={messageId}
                link={link}
                approve={
                  display === "exact" && !gone
                    ? { label: "Approve", icon: Check, testId: "agent-card-approve" }
                    : null
                }
                deny={{ label: "Deny", testId: "agent-card-deny" }}
                copy={{
                  approved: {
                    title: "Approve this action?",
                    repeatBody: `${bot} can repeat ${tool} with exactly these values. ${runsWith(card)}`,
                    body: browser
                      ? `${bot} does it once, while the page is open${browser.signedIn ? `, signed in to ${browser.host} as you` : ""}.`
                      : name
                        ? `${bot} can run ${tool} once, with exactly these values and your account «${name}», within 15 minutes.`
                        : `${bot} can run ${tool} once, with exactly these values, within 15 minutes. ${runsWith(card)}`,
                    confirm: "Approve",
                    note: true,
                  },
                  denied: {
                    title: "Deny this action?",
                    body: requester
                      ? `${bot} won't run it.`
                      : `${bot} won't run it. ${person ?? "The person who asked"} sees that you denied it.`,
                    confirm: "Deny",
                    note: true,
                    placeholder: "Tell them why",
                  },
                }}
                onDecided={onDecided}
              />
            </span>
          ) : null}
          {card.decision ? (
            <DecidedBlock decision={card.decision} display={display} focusRef={after.ref} />
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** One field of a Work Zone card: the existing label-over-value cell, with the field's glyph. */
function WzField({
  label,
  testId,
  icon: Icon,
  wide,
  children,
}: {
  label: string;
  testId: string;
  icon: LucideIcon | null;
  wide: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", wide && "@[26rem]:col-span-2")}>
      <dt className="truncate text-[11.5px] text-muted-foreground">{label}</dt>
      <dd
        data-testid={testId}
        className="flex min-w-0 items-center gap-1.5 break-words text-[13.5px] leading-5"
      >
        {Icon ? <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : null}
        {children}
      </dd>
    </div>
  );
}

/** The pill of a 07.5 card, re-rendered when its use window or expiry passes. */
function LinkedApprovalPillNow({ link, finding }: { link: AgentCardApprovalLink; finding: boolean }) {
  const now = useNow(link.status === "approved" ? link.useBy : link.expiresAt);
  if (link.kind === "automation.create") {
    return <PillView p={automationPillOf(link.status, link.edited)} status={link.status} />;
  }
  if (finding && link.status === "denied") {
    return <PillView p={{ ...pillOf("work_zone.start", "denied"), label: "Discarded" }} status="denied" />;
  }
  return <LinkedPill kind={link.kind ?? ""} status={link.status} useBy={link.useBy} now={now} />;
}

/** One part of what a review found. Its text comes from a model that read other people's words: never Markdown. */
function FindingField({ label, value, mono }: { label: string; value: string | null; mono?: boolean }) {
  return value ? (
    <div className="min-w-0">
      <dt className="text-[11.5px] text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 text-[13.5px] leading-5", mono && "font-mono text-xs")}>
        <UntrustedText text={value} />
      </dd>
    </div>
  ) : null;
}

/** A server field's value with its trailing live state removed: "MacBook Pro · Online" → "MacBook Pro". */
const deviceNameOf = (value: string | null) =>
  (value ?? "").replace(/ · (Online|Offline)$/, "") || "the device";

/**
 * A Work Zone session a bot proposes (Surface 3). Same content for every reader; only the requester gets Review,
 * Start session and Dismiss, with Start disabled (and the reason visible) while the device, runtime or project is
 * unavailable. The Device value is live from `useDevices()` when the viewer knows the device (R9).
 */
function WorkZoneProposalCard({
  messageId,
  card,
  link,
  bot,
}: {
  messageId: string;
  card: AgentCard;
  link: AgentCardApprovalLink;
  bot: string;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const now = useNow(link.status === "approved" ? link.useBy : link.expiresAt);
  const after = useFocusAfterDecision(!!card.decision);
  const reasonId = useId();
  const promptId = useId();
  const devices = useDevices().data;
  // Device presence on the org stream keeps the list live (R9: the card is never re-posted for it).
  useWorkZoneOrgSync();
  const known = card.viewerCan !== undefined;
  const mayDecide = (card.viewerCan ?? []).includes("decide");
  const requester = me !== null && link.requestedForUserId === me;
  const pending = link.status === "pending" && !card.decision;

  // ADR-0154: Start was pressed and the owner of the device has to allow it.
  const waiting = link.status === "approved" && !!link.waitingFor;

  const project = fieldOf(card, "Project") ?? "";
  const deviceField = fieldOf(card, "Device");
  const deviceName = deviceNameOf(deviceField);
  const runtimeLabel = fieldOf(card, "Runtime") ?? "";
  const runtimeId =
    (Object.entries(RUNTIMES).find(([, r]) => r.label === runtimeLabel)?.[0] as keyof typeof RUNTIMES) ??
    "claude-code";
  const forValue = fieldOf(card, "For");
  const person = forValue?.split(" · proposed by ")[0]?.trim() || "the person it was proposed for";
  // ADR-0181: an order the card cuts, or one written after outside content, starts only with all of it on screen. It
  // comes from the review, and the decision goes there.
  const partial = pending && requester && mayDecide && !showsAll(link);
  const review = useApproval(partial ? link.id : null);
  const whole =
    partial && review.data?.actionHash === link.actionHash && review.data.view.type === "work_zone_proposal"
      ? review.data.view
      : null;
  const prompt = whole?.prompt ?? fieldOf(card, "Prompt");
  const startable = !partial || !!whole;
  // The proposal as the shared Work Zone helpers read it, from the server's card fields and link.
  const online = !/ · Offline$/.test(deviceField ?? "");
  const proposal: Pick<WorkZoneProposalView, "device" | "runtime" | "project" | "startBlocked"> = {
    device: {
      id: link.deviceId ?? "",
      name: deviceName,
      online,
      usable: link.blocked !== "device_not_shared",
    },
    runtime: {
      id: runtimeId,
      label: runtimeLabel || "The runtime",
      available: link.blocked !== "runtime_unavailable",
    },
    project: { id: "", name: project, removed: link.blocked === "project_not_found" },
    startBlocked: link.blocked ?? null,
  };

  // Live device state (R9): only for a device in the viewer's own list; anyone else reads the server's text.
  const live = link.deviceId ? devices?.find((d) => d.id === link.deviceId) : undefined;
  const deviceState = live ? deviceStateOf(proposal, live, true) : null;
  const block = pending
    ? deviceState
      ? liveStartBlock(proposal, deviceState, mayDecide)
      : !mayDecide && known
        ? "not_allowed"
        : (link.blocked ?? null)
    : null;

  const openTarget = openTargetOf(card);
  // The client re-checks the route like an Open target: only an internal app route is ever a link.
  const resultRoute =
    link.status === "applied" && link.resultRoute && AgentCardRoute.safeParse(link.resultRoute).success
      ? link.resultRoute
      : null;
  const showButtons = pending && requester && known;
  const readonly = pending && known && !requester;
  // ADR-0186: found by a mini app's review. Each answer is one press; the whole prompt is on the card (ADR-0181).
  const cause = fieldOf(card, "Cause");
  const finding = cause !== null;

  const onDecided = (outcome: "approved" | "denied", decided: AgentCard) => {
    const status = decided.approval?.status;
    if (outcome === "denied") toast(finding ? "Discarded" : "Proposal dismissed");
    else if (status === "applied") toast.success(`Session started on ${deviceName}`);
    else if (status === "approved")
      toast(waitingForOwnerText(decided.approval?.waitingFor ?? "the owner", deviceName));
    else toast.error(failedStartText(decided.approval?.resultCode, proposal));
    after.arm();
  };

  const field = (label: string, testId: string, icon: LucideIcon | null, value: ReactNode, wide = false) => (
    <WzField label={label} testId={testId} icon={icon} wide={wide}>
      {value}
    </WzField>
  );
  // 07.16 (D-18, PD-15): the server's notices (a proposal made after outside content says so), for every reader. Only a
  // platform-composed card carries them; a bot's own card never does (T-07.6-15-03).
  const notices = card.platformOwned === true ? (card.notices ?? []) : [];

  return (
    <>
      <div className="grid gap-3 px-3.5 pb-3.5">
        {notices.map((n, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: notices have no id and are replaced as a whole
          <NoticeLine key={i} notice={n} />
        ))}
        {link.status === "failed" ? (
          <p
            data-testid="agent-card-failed-reason"
            className="flex min-w-0 items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800 text-xs leading-4 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300"
          >
            <CircleX className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{failedStartText(link.resultCode, proposal)}</span>
          </p>
        ) : null}
        {cause ? (
          <dl data-testid="agent-card-finding" className="grid min-w-0 gap-2.5">
            <FindingField label="Cause" value={cause} />
            <FindingField label="Plan" value={fieldOf(card, "Plan")} />
            <FindingField label="Files" value={fieldOf(card, "Files")} mono />
            <FindingField label="Risk" value={fieldOf(card, "Risk")} />
          </dl>
        ) : null}
        <dl data-testid="agent-card-fields" className="grid grid-cols-1 gap-x-4 gap-y-2 @[26rem]:grid-cols-2">
          {field("Project", "agent-card-wz-project", FolderGit2, <span className="min-w-0">{project}</span>)}
          {field(
            "Device",
            "agent-card-wz-device",
            Laptop,
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
              <span className="min-w-0">{deviceName}</span>
              <span aria-hidden className="text-muted-foreground">
                ·
              </span>
              <DeviceState state={deviceState ?? (online ? "online" : "offline")} runtime={runtimeLabel} />
            </span>,
          )}
          {field("Runtime", "agent-card-wz-runtime", null, <span className="min-w-0">{runtimeLabel}</span>)}
          {finding
            ? field("Asked in", "agent-card-wz-app", LayoutGrid, fieldOf(card, "Asked in"))
            : field(
                "Mode",
                "agent-card-wz-mode",
                Lock,
                <span className="min-w-0">{PROPOSAL_MODE.label}</span>,
              )}
          {forValue ? field("For", "agent-card-wz-for", null, forValue, true) : null}
        </dl>
        {prompt || partial ? (
          <div className="grid min-w-0 gap-1">
            <p id={promptId} className="text-[11.5px] text-muted-foreground">
              Prompt
            </p>
            {/* Open while someone has to read it to decide (ADR-0154); a decided card folds a long prompt. */}
            {whole ? (
              <LongText
                labelledBy={promptId}
                testId="agent-card-wz-prompt"
                data-whole
                className="px-3 py-2"
                // Several findings wait together in one chat, each with its cause and plan above (ADR-0186).
                maxHeight={finding ? "max-h-28" : "max-h-[min(28rem,60vh)]"}
                more="Show the whole order"
              >
                <UntrustedText text={whole.prompt} />
              </LongText>
            ) : prompt ? (
              <div
                data-testid="agent-card-wz-prompt"
                data-whole={startable}
                className="min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-sm dark:bg-white/[0.03]"
              >
                <UntrustedText text={prompt} {...(pending ? {} : { clampLines: 4 })} />
              </div>
            ) : null}
            {partial && !whole ? (
              <p role="status" className="flex items-center gap-2 text-muted-foreground text-xs leading-4">
                {review.isLoading ? (
                  <>
                    <Spinner /> Loading the whole prompt…
                  </>
                ) : (
                  "The whole prompt could not be loaded here. Open the review to read it and start."
                )}
              </p>
            ) : null}
          </div>
        ) : null}
        {link.status === "pending" || link.status === "approved" ? (
          <p data-testid="agent-card-wz-mode-line" className="text-muted-foreground text-xs leading-4">
            {requester ? "It runs as you. " : ""}
            {PROPOSAL_MODE.hint} Bots never choose Full access.
          </p>
        ) : null}
        {showButtons && block ? (
          <CardLine testId="agent-card-wz-blocked" id={reasonId} icon={Info}>
            {startBlockedText(block, proposal, deviceState)}
          </CardLine>
        ) : null}
        {waiting ? (
          <CardLine testId="agent-card-wz-waiting" icon={Hourglass}>
            {waitingForOwnerText(link.waitingFor ?? "the owner", deviceName)}{" "}
            {link.useBy ? (
              <time dateTime={link.useBy} title={fullFmt.format(new Date(link.useBy))}>
                {cardExpiresIn(link.useBy, now)}
              </time>
            ) : null}
          </CardLine>
        ) : null}
        {link.status === "expired" ? (
          <CardLine testId="agent-card-state-line" icon={Hourglass}>
            {finding ? "Nobody answered in two weeks." : "No one started it within 24 hours."}
          </CardLine>
        ) : null}
        {pending && showButtons && link.expiresAt ? (
          <CardLine testId="agent-card-timer" icon={Clock}>
            <time dateTime={link.expiresAt} title={fullFmt.format(new Date(link.expiresAt))}>
              {cardExpiresIn(link.expiresAt, now)}
            </time>
          </CardLine>
        ) : null}
      </div>
      {showButtons || readonly || card.decision || link.status === "failed" ? (
        <div data-testid="agent-card-actions" className={CARD_ACTIONS}>
          {showButtons && openTarget ? (
            <Link
              href={openTarget}
              data-testid="agent-card-open"
              className={cn(
                buttonVariants({
                  size: "sm",
                  variant: startable || review.isLoading ? "outline" : "default",
                }),
                "max-lg:h-11 max-sm:w-full",
              )}
            >
              {startable
                ? (card.actions.find((a) => a.kind === "open")?.label ?? "Review")
                : "Review and start"}
              <ArrowRight />
            </Link>
          ) : null}
          {showButtons && mayDecide ? (
            <span className="flex items-center gap-2 max-sm:w-full @[26rem]:ml-auto">
              <CardDecision
                messageId={messageId}
                link={link}
                read={!!whole}
                approve={
                  startable
                    ? {
                        label: finding ? "Start" : "Start session",
                        icon: Play,
                        testId: "agent-card-start",
                        disabledBy: block ? reasonId : null,
                      }
                    : null
                }
                deny={{ label: finding ? "Discard" : "Dismiss", testId: "agent-card-dismiss" }}
                copy={
                  finding
                    ? {}
                    : {
                        denied: {
                          title: "Dismiss this proposal?",
                          body: `No session starts. ${bot} is told you dismissed it.`,
                          confirm: "Dismiss",
                          note: true,
                        },
                      }
                }
                onDecided={onDecided}
              />
            </span>
          ) : null}
          {readonly ? (
            <p
              data-testid="agent-card-wz-readonly"
              className="min-w-0 text-muted-foreground text-xs leading-4"
            >
              Only {person} can start this session.
            </p>
          ) : null}
          {card.decision && link.status !== "failed" ? (
            <DecidedBlock
              decision={card.decision}
              display={link.display}
              verbs={{
                approved: waiting ? "Requested" : "Started",
                denied: finding ? "Discarded" : "Dismissed",
              }}
              focusRef={after.ref}
            />
          ) : null}
          {link.status === "failed" ? (
            <p
              data-testid="agent-card-wz-followup"
              className="min-w-0 text-muted-foreground text-xs leading-4"
            >
              {askAgainText(bot, link.resultCode)}
            </p>
          ) : null}
          {fixedInDeviceSettings(block ?? link.resultCode, !!live && live.ownerUserId === me) && requester ? (
            <Link
              href="/settings/devices"
              data-testid="agent-card-wz-devices"
              className={cn(buttonVariants({ size: "sm", variant: "outline" }), "max-lg:h-11 max-sm:w-full")}
            >
              Open devices
              <ArrowRight />
            </Link>
          ) : null}
          {resultRoute ? (
            <Link
              href={resultRoute}
              data-testid="agent-card-open-session"
              className={cn(buttonVariants({ size: "sm" }), "max-lg:h-11 max-sm:w-full")}
            >
              Open session
              <ArrowRight />
            </Link>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** Why creating a proposed automation failed, in words (UI-SPEC § Copy › Natural-language card); never a code. */
export function automationFailedText(
  code: string | null | undefined,
  bot: string,
  conversation: string,
): string {
  switch (code) {
    case "target_not_postable":
    case "agent_not_member":
      return `${bot} can no longer post in ${conversation}.`;
    case "automation_cap":
      return "You've reached your limit of automations.";
    case "schedule_too_frequent":
      return "That schedule is too frequent for this workspace.";
    case "agent_unavailable":
    case "bot_not_readable":
      return `${bot} isn't available any more.`;
    case "runs_per_day":
      return "Its daily run limit is over this workspace's limit.";
    case "proposal_gone":
      return "This proposal is no longer there.";
    default:
      return "Couldn't create the automation.";
  }
}

/** The persisted review card stays generic. Use one authorized projection for the
 * heading, schedule, instructions and confirmation while the owner can decide. */
function automationForViewer(
  stored: AgentCard,
  link: AgentCardApprovalLink,
  viewer: string | null,
): AgentCard {
  const review = stored.automationReview;
  if (
    stored.kind !== "automation" ||
    !review ||
    !viewer ||
    viewer !== link.requestedForUserId ||
    viewer !== review.draft.runAs.id ||
    !stored.viewerCan?.includes("decide") ||
    stored.decision ||
    link.status !== "pending" ||
    review.draft.status !== "pending"
  )
    return stored;
  return {
    ...stored,
    title: review.title,
    fields: review.fields.map((f) =>
      f.label === "Instructions" ? { ...f, value: review.draft.instructions } : f,
    ),
  };
}

/**
 * A bot's natural-language automation proposal (07.6-12/15, AUTO-03, D-07, UI-SPEC Surface 5): the same fields for
 * every reader; only the person it will run as gets Edit (the editor with the draft), Create automation and Discard,
 * everyone else reads who can confirm it. The pill and the decided lines follow the approval (Created, Created with
 * changes, Discarded, Expired, Failed); once created, Open automation goes to the server's result route.
 */
function AutomationProposalCard({
  messageId,
  card,
  link,
  bot,
}: {
  messageId: string;
  card: AgentCard;
  link: AgentCardApprovalLink;
  bot: string;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const after = useFocusAfterDecision(!!card.decision);
  const known = card.viewerCan !== undefined;
  const mayDecide = card.fields.length > 0 && (card.viewerCan ?? []).includes("decide");
  const requester = me !== null && link.requestedForUserId === me;
  const pending = link.status === "pending" && !card.decision;
  const botName = fieldOf(card, "Bot") ?? bot;
  const person = fieldOf(card, "Runs as") ?? "the person it runs as";
  const conversation = fieldOf(card, "Deliver to") ?? "this conversation";
  const firstRun = fieldOf(card, "First run");
  const name = /“(.+)”/.exec(card.title)?.[1] ?? card.title;
  const openTarget = openTargetOf(card);
  const resultRoute =
    link.status === "applied" && link.resultRoute && AgentCardRoute.safeParse(link.resultRoute).success
      ? link.resultRoute
      : null;
  const showButtons = pending && requester && mayDecide;
  const readonly = pending && known && !showButtons;
  // The standing order is always the full-width block (UI-SPEC Surface 5), however short.
  const asBlock = (f: AgentCard["fields"][number]) => f.label === "Instructions" || isBlock(f.value);
  const inline = card.fields.filter((f) => !asBlock(f));
  const blocks = card.fields.filter(asBlock);

  const onDecided = (outcome: "approved" | "denied", decided: AgentCard) => {
    const status = decided.approval?.status;
    if (outcome === "denied") toast("Discarded.");
    else if (status === "applied" || status === "approved") {
      toast.success(firstRun ? `Created “${name}”. First run ${firstRun}.` : `Created “${name}”.`);
    } else toast.error(automationFailedText(decided.approval?.resultCode, botName, conversation));
    after.arm();
  };

  return (
    <>
      <div className="grid gap-3 px-3.5 pb-3.5">
        {link.status === "failed" ? (
          <p
            data-testid="agent-card-failed-reason"
            className="flex min-w-0 items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800 text-xs leading-4 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300"
          >
            <CircleX className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              {automationFailedText(link.resultCode, botName, conversation)}
            </span>
          </p>
        ) : null}
        {inline.length > 0 ? (
          <dl
            data-testid="agent-card-fields"
            className="grid grid-cols-1 gap-x-4 gap-y-2 @[26rem]:grid-cols-2"
          >
            {inline.map((f, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: fields have no id and are replaced as a whole
              <div key={`${i}:${f.label}`} className="min-w-0">
                <dt className="truncate text-[11.5px] text-muted-foreground">{f.label}</dt>
                <dd className="whitespace-pre-wrap break-words text-[13.5px] leading-5">{f.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {blocks.map((f, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fields have no id and are replaced as a whole
          <div key={`${i}:${f.label}`} className="grid min-w-0 gap-1">
            <p className="text-[11.5px] text-muted-foreground">{f.label}</p>
            <div
              data-testid="agent-card-block-value"
              className="min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-[13.5px] leading-5 dark:bg-white/[0.03]"
            >
              <UntrustedText text={f.value} clampLines={6} />
            </div>
          </div>
        ))}
        {link.warnings.map((w) => (
          <WarningLine key={w} text={w} />
        ))}
        {pending ? (
          <p data-testid="agent-card-automation-line" className="text-muted-foreground text-xs leading-4">
            {botName} proposed this. Nothing runs until {person} confirms.
          </p>
        ) : null}
        {link.status === "expired" ? (
          <CardLine testId="agent-card-state-line" icon={Hourglass}>
            No one confirmed it within 24 hours.
          </CardLine>
        ) : null}
      </div>
      {showButtons || readonly || card.decision || link.status === "failed" || resultRoute ? (
        <div data-testid="agent-card-actions" className={CARD_ACTIONS}>
          {showButtons && openTarget ? (
            <Link
              href={openTarget}
              data-testid="agent-card-open"
              className={cn(buttonVariants({ size: "sm", variant: "outline" }), "max-lg:h-11 max-sm:w-full")}
            >
              {card.actions.find((a) => a.kind === "open")?.label ?? "Edit"}
              <ArrowRight />
            </Link>
          ) : null}
          {showButtons ? (
            <span className="flex items-center gap-2 max-sm:w-full @[26rem]:ml-auto">
              <CardDecision
                messageId={messageId}
                link={link}
                approve={{ label: "Create automation", icon: Check, testId: "agent-card-create" }}
                deny={{ label: "Discard", testId: "agent-card-discard" }}
                copy={{
                  approved: {
                    title: `Create “${name}”?`,
                    body: `It runs as you${firstRun ? ` from ${firstRun}` : ""}, with your permissions. You can pause or delete it in Bots › Automations.`,
                    confirm: "Create automation",
                    note: false,
                  },
                  denied: {
                    title: `Discard “${name}”?`,
                    body: `Nothing is created. ${botName} is told you discarded it.`,
                    confirm: "Discard",
                    note: false,
                  },
                }}
                onDecided={onDecided}
              />
            </span>
          ) : null}
          {readonly ? (
            <p
              data-testid="agent-card-automation-readonly"
              className="min-w-0 text-muted-foreground text-xs leading-4"
            >
              Only {person} can confirm this automation.
            </p>
          ) : null}
          {card.decision && link.status !== "failed" ? (
            <DecidedBlock
              decision={card.decision}
              display={link.display}
              verbs={{ approved: "Created", denied: "Discarded" }}
              focusRef={after.ref}
            />
          ) : null}
          {link.status === "failed" ? (
            <p
              data-testid="agent-card-automation-followup"
              className="min-w-0 text-muted-foreground text-xs leading-4"
            >
              Ask {botName} again when it's fixed.
            </p>
          ) : null}
          {resultRoute ? (
            <Link
              href={resultRoute}
              data-testid="agent-card-open-automation"
              className={cn(buttonVariants({ size: "sm", variant: "outline" }), "max-lg:h-11 max-sm:w-full")}
            >
              Open automation
              <ArrowRight />
            </Link>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

interface AgentCardViewProps {
  privateConversationId?: string | undefined;
  workMessage?: Message;
  aiSource?: boolean;
  messageId: string;
  card: AgentCard;
  summary: string;
  /** Resolve the live report in the host conversation, including its thread when present. */
  reportLinkFor?: (id: string) => string;
  /** The posting agent's name, for copy that names the bot (a failed proposal's reason). */
  authorName?: string | undefined;
  /** 07.8-26: the posting bot (id and avatar), so a sign-in card opens its live view. */
  author?: LiveBot | undefined;
}

export function AgentCardView(props: AgentCardViewProps) {
  if (props.card.workCard) {
    const source = workCardSource(props.workMessage, props.aiSource);
    if (!source || source.messageId !== props.messageId || props.workMessage?.card !== props.card)
      return <p role="status">This Work Zone update is unavailable.</p>;
    return <WorkCardNotice source={source} key={JSON.stringify(source)} />;
  }
  return <OrdinaryAgentCard {...props} />;
}

function OrdinaryAgentCard({
  privateConversationId,
  messageId,
  card: listed,
  summary,
  authorName,
  author,
  reportLinkFor,
}: AgentCardViewProps) {
  const qc = useQueryClient();
  const card = useAgentCard(messageId, listed);
  const summaryId = useId();
  const openTarget = openTargetOf(card);
  const openAction = card.actions.find((a) => a.kind === "open");
  const followAction = card.actions.find((a) => a.kind === "follow");
  const approveAction = card.actions.find((a) => a.kind === "approve");
  const can = card.viewerCan ?? [];
  const following = card.following === true;
  const showFollow = !!followAction && can.includes("follow");
  const showDecide = approveAction?.kind === "approve" && !card.decision && can.includes("decide");
  const toggleFollow = () =>
    void followCard(qc, messageId, !following, card).catch((err) => toast.error(errorMessage(err)));
  const hasActions = !!openTarget || showFollow || showDecide;
  const connectorId =
    card.kind === "generic" && openTarget?.startsWith("/settings/connections?")
      ? Id.safeParse(new URLSearchParams(openTarget.slice(openTarget.indexOf("?") + 1)).get("connector")).data
      : undefined;

  const link = approvalLinkOf(card);
  // 07.5 kinds (an action, a Work Zone proposal) render their own body and footer; every other card is unchanged.
  const linkedKind = linkedKindOf(link);
  const bot = authorName ?? "the bot";
  // 07.8-26 (UI-SPEC Surface 2): the platform's sign-in card renders its own body and footer under the kind row.
  const signIn = card.platformOwned === true && card.kind === "browser" ? (card.browserSignIn ?? null) : null;
  // 07.6 (R1, T-07.6-15-03): every card the server composed carries the badge, its own pill word and its notices; a
  // bot's card never does, whatever its data says.
  const platform = card.platformOwned === true;
  const badge = !!link || !!signIn || platform;
  // 07.16 (D-12, PD-20): the live card of a bot-started session (platform-owned, no approval, Open to the session)
  // renders as `WorkSessionCard` inside this shell; every other card, proposals included, is unchanged.
  const live = !link && !signIn && workSessionCardOf(card) !== null;
  // 07.17.1.1.2-10 (D-05, PD-20): a platform task card with its server-composed task renders as `TaskCard` inside this
  // shell, its pill from the task itself; a task card without `card.task` (an older API) stays a generic card (PD-21).
  const task = platform && card.kind === "task" && !link && !signIn && !live ? (card.task ?? null) : null;
  // Only a workspace-owned task carries the server's research projection. An older API keeps the task body.
  const research = task?.kind === "research" ? card.research : undefined;
  const kind = research ? { label: "Research", icon: Telescope } : (KIND[card.kind] ?? KIND.generic);
  const KindIcon = kind.icon;
  // 07.19-19 (D-39, PD-23): a platform `hr` step card with its server-composed rows renders as `HrCard`; the month card
  // (an approval link, no rows) keeps its approval footer, and an `hr` card without `card.hr` stays generic.
  const hr = platform && card.kind === "hr" && !link && !signIn && !live && !task ? (card.hr ?? null) : null;
  // 07.24-32 (D-10, UI-SPEC § 5): a platform `question` card with its per-viewer view renders as `QuestionCard`: the pill
  // and the title from the view (the question through `UntrustedText`), the buttons only for the person asked. Without
  // the view (an older API) it stays the generic card with the server's plain-text fallback.
  const question =
    platform && card.kind === "question" && !link && !signIn && !live && !task && !hr
      ? (card.question ?? null)
      : null;
  const { asked } = useAskedViewer(question ?? { askedUserId: "", canAnswer: false });
  const questionNow = useNow(question?.state === "pending" ? question.expiresAt : null);
  const questionPill = question ? questionPillOf(question, asked, questionNow) : null;
  // 07.26-32 (D-34, CD-5, UI-SPEC § 2.1): a platform `profile` card with its per-viewer view renders as `ProfileCard`.
  // It mirrors its `memory.profile` approval, so it always carries a link: it is guarded by `linkedKind === null` (never
  // a 07.5 kind), and its body then says everything the approval parts would (pill, preview, warnings, failed reason).
  // Without the view (an older API) it stays the approval-link card.
  const profile =
    platform &&
    card.kind === "profile" &&
    linkedKind === null &&
    !signIn &&
    !live &&
    !task &&
    !hr &&
    !question
      ? (card.profile ?? null)
      : null;
  // 07.27-34 (D-11, D-12, UI-SPEC § 7): a platform `skill_draft` card with its per-viewer view renders as the skill
  // card, guarded like `profile` (it mirrors its `skill.save` approval). Only the asker ever gets the view (the drafts'
  // owner-only policy), so every other reader keeps the approval-link card, as an older API does.
  const skillDraft =
    platform &&
    card.kind === "skill_draft" &&
    linkedKind === null &&
    !signIn &&
    !live &&
    !task &&
    !hr &&
    !question &&
    !profile
      ? (card.skillDraft ?? null)
      : null;
  // 07.26-32 (D-25, D-33): the connector offer and setup cards carry no approval; with their per-viewer views they
  // render as `ConnectorOfferCard` / `ConnectorSetupCard`, else the generic card.
  const plain = platform && !link && !signIn && !live && !task && !hr && !question && !profile && !skillDraft;
  const connectorOffer = plain && card.kind === "connector_offer" ? (card.connectorOffer ?? null) : null;
  const connectorSetup = plain && card.kind === "connector_setup" ? (card.connectorSetup ?? null) : null;
  // 07.41-08 (D-03, R-03): the connect card with its per-viewer view renders as `ConnectCard` (its pill, kind word and
  // accessible name in the card's language); without the view the generic frame shows the stored summary.
  const connect = plain && card.kind === "connect" ? (card.connect ?? null) : null;
  // 07.45-16 (D-25): the skill suggestion card with its per-viewer view renders as `SkillSuggestionCard`; without the
  // view the generic frame shows the stored summary.
  const skillSuggestion = plain && card.kind === "skill_suggestion" ? (card.skillSuggestion ?? null) : null;
  // ADR-0151: a colleague's request with its recipient's view; without the view the generic frame shows the summary.
  const personRequest = plain && card.kind === "person_request" ? (card.personRequest ?? null) : null;
  const connectOpen =
    connect?.viewerIsAsker === true && (connect.state === "idle" || connect.state === "failed");
  const connectNow = useNow(connectOpen ? connect.expiresAt : null);
  const compactConnection = !!connect && !card.notices?.length && isCompactConnection(connect);
  // An open question already says what it waits for: its shield sits beside it, without the status row.
  const inlineConnection =
    !!connect &&
    !compactConnection &&
    !card.notices?.length &&
    isInlineConnection(connect, connectShownState(connect, connectNow));
  const quietConnectionStatus = compactConnection || inlineConnection;

  const genericConnection = !!connect && connect.widget !== "waiting_admin" && connect.widget !== "turn_on";
  const viewerId = useMe({ enabled: false }).data?.user.id ?? null;
  const mail = privateMail(card, viewerId, privateConversationId);
  const mcp = mail ?? mcpSource(card);
  const automation = link && linkedKind === "automation" ? automationForViewer(card, link, viewerId) : null;
  // An open profile (pending, blocked, stale) reads Expired on its own at its expiry, like a question.
  const profileOpen =
    profile?.state === "pending" || profile?.state === "blocked" || profile?.state === "stale";
  const profileNow = useNow(profileOpen ? profile.expiresAt : null);
  // An open skill draft reads Expired on its own at its expiry too; "Waiting for you" only for its asker.
  const skillOpen =
    skillDraft?.state === "pending" || skillDraft?.state === "blocked" || skillDraft?.state === "stale";
  const skillNow = useNow(skillOpen ? skillDraft.expiresAt : null);
  const skillAsker = viewerId !== null && viewerId === (link?.requestedForUserId ?? null);
  // What the viewer's own Save learned (a refusal, a newer version): held here so the pill and the body agree.
  const [profileLocal, setProfileLocal] = useState<ProfileLocal>(null);
  const projectNow = useNow(
    platform && (card.workProject || card.workProjectUpdate) ? link?.expiresAt : null,
  );
  const project = platform && link ? projectPill(card, projectNow) : null;
  const ownPill =
    project ??
    (profile
      ? profilePillOf(
          withProfileLocal(profile, profileLocal),
          viewerId !== null && viewerId === (link?.requestedForUserId ?? null),
          profileNow,
        )
      : skillDraft
        ? skillCardPill(skillCardShownState(skillDraft, skillNow), skillAsker, skillDraft.undone)
        : connectorOffer
          ? connectorOfferPillOf(connectorOffer)
          : connectorSetup
            ? connectorSetupPillOf(connectorSetup)
            : connect
              ? connectPillOf(connect, connectNow)
              : skillSuggestion
                ? skillSuggestionPillOf(skillSuggestion)
                : personRequest
                  ? personRequestPillOf(personRequest)
                  : null);
  // One body of the 07.26 kinds: it shows its own lines, so the frame's notices, fields and approval parts stay out.
  const own = !!ownPill;
  const projectedPill = questionPill ?? ownPill ?? (research ? researchPill(research.phase) : null);
  const pillStatus = projectedPill?.status ?? (task ? taskCardStatus(task.status) : card.status);
  const statusLabel = platform
    ? (projectedPill?.label ??
      (live
        ? workSessionStatusWord(card.status, card.statusLabel)
        : task
          ? taskStatusLabel(task.status, task.outcome)
          : card.statusLabel))
    : undefined;
  const afterStop = useFocusAfterDecision(!!task && (!isActiveTask(task) || pillStatus !== "running"));
  if (isMiniAppCard(listed.kind))
    return (
      <MiniAppCard
        kind={listed.kind}
        messageId={messageId}
        version={listed.version}
        platformOwned={!!listed.platformOwned}
      />
    );
  // Phase 34 (D-05, UI-SPEC § 1): the platform `whatsapp` card (no approval link) renders the link card in its own
  // frame: its pill follows the live state the body derives, and the stored header is never shown as a field.
  const whatsappLink = platform && card.kind === "whatsapp" && !link;
  const whatsappSend = platform && link?.kind === "whatsapp.send";
  if (whatsappLink || whatsappSend) {
    const waLanguage = whatsappSend ? sendLanguageOf(card.title) : cardLanguageOf(card.title);
    const waHeader = (pill: { status: AgentCardStatus; label: string | undefined }) => (
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 gap-y-1.5">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 gap-y-1 font-medium text-muted-foreground text-xs">
          <KindIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="shrink-0 truncate" data-testid="agent-card-kind">
            {kind.label}
          </span>
          <WorkspaceBadge id={`${summaryId}-workspace`} compact={!!privateConversationId} />
        </span>
        <StatusPill key={`${pill.status}:${pill.label ?? ""}`} status={pill.status} label={pill.label} />
      </div>
    );
    return (
      <article
        data-testid="agent-card"
        data-kind={card.kind}
        data-version={card.version}
        aria-labelledby={`${summaryId}-title`}
        aria-describedby={summaryId}
        className={
          privateConversationId
            ? "@container mt-1 w-full max-w-[36rem] overflow-hidden rounded-2xl border border-foreground/10 bg-card text-card-foreground shadow-(--shadow-raised)"
            : "@container mt-1 w-full max-w-[34rem] overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs"
        }
      >
        <p id={summaryId} className="sr-only">
          {summary}
        </p>
        <h3 id={`${summaryId}-title`} className="sr-only">
          {card.title}
        </h3>
        {whatsappSend && link && card.whatsappSend ? (
          // Phase 34 (D-03, UI-SPEC § 6): one press on the shown hash sends; the owner alone gets the view.
          <WhatsAppSendView
            view={card.whatsappSend}
            language={waLanguage}
            actionHash={link.actionHash}
            canDecide={link.status === "pending" && can.includes("decide")}
            decide={(d) => decideCard(qc, messageId, d)}
            refresh={() => void refreshCard(qc, messageId)}
            sentAt={card.updatedAt}
            header={(state) => waHeader(sendPillOf(state, waLanguage))}
          />
        ) : whatsappSend && link ? (
          // 34-16/34-20: the card stores no name or text; the owner's view comes from `GET /me/whatsapp/sends/:id`.
          <WhatsAppSendCard
            approvalId={link.id}
            language={waLanguage}
            sentAt={card.updatedAt}
            header={(state) => waHeader(sendPillOf(state, waLanguage))}
            onChange={() => void refreshCard(qc, messageId)}
            fallback={
              <div className="grid gap-2.5 px-3.5 pt-3 pb-3.5">
                {waHeader({ status: card.status, label: card.statusLabel })}
                <p aria-hidden className="break-words font-semibold text-[15px] leading-snug">
                  {card.title}
                </p>
              </div>
            }
          />
        ) : whatsappLink && card.whatsapp ? (
          <WhatsAppLinkCard
            messageId={messageId}
            view={card.whatsapp}
            language={waLanguage}
            agentId={author?.id ?? null}
            header={(state) => waHeader(whatsappCardPill(state, waLanguage))}
          />
        ) : (
          <div className="grid gap-2.5 px-3.5 pt-3 pb-3.5">
            {waHeader({ status: card.status, label: card.statusLabel })}
            <p aria-hidden className="break-words font-semibold text-[15px] leading-snug">
              {card.title}
            </p>
          </div>
        )}
      </article>
    );
  }
  // ADR-0185: the owner's computer card, in its own frame and in the card's language. A reader without the view (an
  // administrator, an older message) sees the stored title alone.
  if (platform && card.kind === "computer" && card.computer) {
    const view = card.computer;
    return (
      <article
        data-testid="agent-card"
        data-kind={card.kind}
        data-version={card.version}
        aria-labelledby={`${summaryId}-title`}
        aria-describedby={summaryId}
        className={cn(
          "@container mt-1 w-full overflow-hidden border bg-card text-card-foreground",
          privateConversationId
            ? "max-w-[36rem] rounded-2xl border-foreground/10 shadow-(--shadow-raised)"
            : "max-w-[34rem] rounded-xl shadow-xs",
        )}
      >
        <p id={summaryId} className="sr-only">
          {summary}
        </p>
        <h3 id={`${summaryId}-title`} className="sr-only">
          {card.title}
        </h3>
        <ComputerCard
          messageId={messageId}
          view={view}
          header={(state, language) => {
            const pill = computerCardPill(state, language);
            return (
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 gap-y-1.5">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground text-xs">
                  <KindIcon className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate" data-testid="agent-card-kind">
                    {computerText(language, "kind")}
                  </span>
                </span>
                <StatusPill key={state} status={pill.status} label={pill.label} />
              </div>
            );
          }}
        />
      </article>
    );
  }
  const notices = platform && !linkedKind && !signIn && !question && !own ? (card.notices ?? []) : [];
  const agent = author ? { id: author.id, name: author.name } : null;

  const article = (
    <article
      data-testid="agent-card"
      data-kind={card.kind}
      data-version={card.version}
      data-approval-status={link?.status}
      aria-labelledby={`${summaryId}-title`}
      aria-describedby={summaryId}
      data-compact-connection={compactConnection || undefined}
      className={
        compactConnection
          ? "@container mt-1 flex w-full max-w-[34rem] items-start gap-2 py-1"
          : inlineConnection
            ? "@container mt-1 flex w-full max-w-[34rem] items-start gap-2 rounded-xl border bg-card p-3 text-card-foreground"
            : privateConversationId
              ? "@container mt-1 w-full max-w-[36rem] overflow-hidden rounded-2xl border border-foreground/10 bg-card text-card-foreground shadow-(--shadow-raised)"
              : "@container mt-1 w-full max-w-[34rem] overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs"
      }
    >
      <p id={summaryId} className="sr-only">
        {summary}
      </p>
      <div
        className={
          compactConnection
            ? "mt-0.5 shrink-0"
            : inlineConnection
              ? connect.widget === "sign_in" && !("source" in connect && connect.source)
                ? "mt-2.5 shrink-0"
                : "shrink-0"
              : signIn
                ? "grid gap-2.5 px-3.5 pt-3"
                : linkedKind || live || task || hr || question || own
                  ? "grid gap-2.5 px-3.5 pt-3 pb-3"
                  : "grid gap-2.5 px-3.5 pt-3 pb-3.5"
        }
      >
        <div className="flex min-w-0 items-center justify-between gap-2 flex-wrap gap-y-1.5">
          <span
            className={cn(
              "flex min-w-0 items-center gap-1.5 font-medium text-xs text-muted-foreground",
              // A linked card's badge wraps under the kind on narrow cards instead of hiding it.
              badge && !mail && "flex-wrap gap-y-1",
              mail && "items-start gap-2",
            )}
          >
            {mcp ? <McpLogo /> : null}
            {mail ? (
              <MailSource provider={mail.provider} source={mail.source} tool={mail.tool} />
            ) : genericConnection || mcp ? null : connect ? (
              <PlugZap className="size-3.5 shrink-0" aria-hidden />
            ) : (
              <KindIcon className="size-3.5 shrink-0" aria-hidden />
            )}
            <span
              className={genericConnection || mail ? "sr-only" : cn("truncate", badge && "shrink-0")}
              data-testid="agent-card-kind"
            >
              {connect ? connectKindLabelOf(connect) : kind.label}
            </span>
            {badge ? (
              <WorkspaceBadge
                id={`${summaryId}-workspace`}
                compact={!!privateConversationId || !!connect}
                {...(connect ? { language: connectLanguageOf(connect) } : {})}
              />
            ) : null}
          </span>
          {/* Keyed by status: a change re-mounts the pill only, which fades it in (nothing else moves). */}
          {connect?.viewerIsAsker &&
          connect.widget === "choice" &&
          connect.state === "done" ? null : signIn ? (
            <SignInPillNow key={`${signIn.status}:${signIn.step?.kind === "none"}`} link={signIn} />
          ) : link && linkedKind ? (
            <LinkedApprovalPillNow
              key={link.status}
              link={link}
              finding={linkedKind === "work_zone" && fieldOf(card, "Cause") !== null}
            />
          ) : link && !own ? (
            <ApprovalStatusPill key={link.status} status={link.status} />
          ) : task ? (
            <div
              ref={afterStop.ref}
              tabIndex={-1}
              className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <StatusPill
                key={research?.phase ?? `${pillStatus}:${statusLabel ?? ""}`}
                status={pillStatus}
                label={statusLabel}
              />
            </div>
          ) : (
            <StatusPill
              key={`${pillStatus}:${statusLabel ?? ""}`}
              status={pillStatus}
              label={statusLabel}
              quiet={quietConnectionStatus}
              waiting={connect?.widget === "waiting_admin" && pillStatus === "pending"}
            />
          )}
        </div>
        {live ? (
          <WorkSessionCardHeading card={card} titleId={`${summaryId}-title`} />
        ) : research ? (
          <ResearchQuestion titleId={`${summaryId}-title`} text={research.question} />
        ) : (
          <h3
            id={`${summaryId}-title`}
            data-testid="agent-card-title"
            // The connect card has no visible title (UI-SPEC anatomy): its lead names the card for screen readers.
            className={connect ? "sr-only" : "break-words font-semibold text-[15px] leading-snug"}
          >
            {question ? (
              <UntrustedText text={question.question} />
            ) : connect ? (
              connectLeadOf(connect)
            ) : (
              (mail?.action ?? automation?.title ?? card.title)
            )}
          </h3>
        )}
        {notices.map((n, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: notices have no id and are replaced as a whole
          <NoticeLine key={i} notice={n} />
        ))}
        {link?.status === "failed" && !linkedKind && !own ? (
          <p
            data-testid="agent-card-failed-reason"
            className="flex min-w-0 items-start gap-1.5 text-[13px] text-red-800 leading-5 dark:text-red-300"
          >
            <CircleX className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              {link.kind === "work_zone.change"
                ? sessionChangeFailed(link.resultCode)
                : failedReason(link.resultCode, authorName ?? "the bot")}
            </span>
          </p>
        ) : null}
        {card.fields.length > 0 && !linkedKind && !signIn && !live && !task && !hr && !question && !own ? (
          <dl
            data-testid="agent-card-fields"
            className="grid grid-cols-1 gap-x-4 gap-y-2 @[26rem]:grid-cols-2"
          >
            {card.fields.map((f, i) =>
              // 07.6 (UI-SPEC 8): a platform card's long value is a block value, clamped with Show more.
              platform && isBlock(f.value) ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: fields have no id and are replaced as a whole
                <div key={`${i}:${f.label}`} className="min-w-0 @[26rem]:col-span-2">
                  <dt className="truncate text-[11.5px] text-muted-foreground">{f.label}</dt>
                  <dd
                    data-testid="agent-card-block-value"
                    className="mt-1 min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-[13.5px] leading-5 dark:bg-white/[0.03]"
                  >
                    <UntrustedText text={f.value} clampLines={6} />
                  </dd>
                </div>
              ) : (
                // Labels may repeat: the position keeps the key unique (fields are replaced as a whole).
                // biome-ignore lint/suspicious/noArrayIndexKey: fields have no id and are replaced as a whole
                <div key={`${i}:${f.label}`} className="min-w-0">
                  <dt className="truncate text-[11.5px] text-muted-foreground">{f.label}</dt>
                  <dd className="whitespace-pre-wrap break-words text-[13.5px] leading-5">{f.value}</dd>
                </div>
              ),
            )}
          </dl>
        ) : null}
        {link && !linkedKind && !own && !readsHere(card, link) && summary.trim() && summary !== card.title ? (
          <ChangePreview text={summary} />
        ) : null}
        {linkedKind || own ? null : link?.warnings.map((w) => <WarningLine key={w} text={w} />)}
        {link?.consent && (link.consent.scope === "answer" || waitsForOwner(link)) ? (
          <p className="text-[13px] text-muted-foreground leading-5">
            <AllowedByMessage href={reportLinkFor?.(link.consent.messageId)} />
          </p>
        ) : null}
      </div>
      {signIn ? (
        <SignInCardBody
          messageId={messageId}
          card={card}
          link={signIn}
          bot={author ?? { id: messageId, name: bot, avatarUrl: null }}
        />
      ) : project && link ? (
        <ProjectCard
          card={card}
          expired={project.label === "Expired"}
          refresh={(qc) => void refreshCard(qc, messageId)}
        >
          <p className="text-muted-foreground">
            Only you can approve this change.{" "}
            {link.expiresAt ? cardExpiresIn(link.expiresAt, projectNow) : ""}
          </p>
          {card.viewerCan?.includes("decide") && link.status === "pending" ? (
            <div className="flex flex-wrap gap-2">
              <LinkedDecisionButtons messageId={messageId} card={card} link={link} />
            </div>
          ) : null}
        </ProjectCard>
      ) : link && linkedKind === "tool" ? (
        <ToolCallCard
          key={link.actionHash}
          privateChat={!!privateConversationId}
          mail={mail}
          messageId={messageId}
          card={card}
          link={link}
          bot={bot}
        />
      ) : link && linkedKind === "work_zone" ? (
        <WorkZoneProposalCard messageId={messageId} card={card} link={link} bot={bot} />
      ) : link && automation ? (
        <AutomationProposalCard messageId={messageId} card={automation} link={link} bot={bot} />
      ) : profile ? (
        <ProfileCard
          messageId={messageId}
          card={card}
          view={profile}
          agent={agent}
          local={profileLocal}
          onLocal={setProfileLocal}
        />
      ) : skillDraft ? (
        <SkillDraftCardHost
          messageId={messageId}
          card={card}
          view={skillDraft}
          agentName={author?.name ?? authorName ?? "your agent"}
          isAsker={skillAsker}
        />
      ) : link ? (
        <LinkedFooter messageId={messageId} card={card} link={link} openTarget={openTarget} />
      ) : live ? (
        <WorkSessionCard messageId={messageId} card={card} />
      ) : task ? (
        <TaskCard
          messageId={messageId}
          card={card}
          task={task}
          research={research}
          agentName={author?.name ?? bot}
          agentId={author?.id}
          onStopChange={afterStop.setPending}
          reportHref={research?.reportMessageId ? reportLinkFor?.(research.reportMessageId) : undefined}
        />
      ) : hr ? (
        <HrCard messageId={messageId} card={card} hr={hr} summary={summary} />
      ) : question ? (
        <QuestionCard messageId={messageId} question={question} variant="chat" />
      ) : connectorOffer ? (
        <ConnectorOfferCard messageId={messageId} card={card} view={connectorOffer} agent={agent} />
      ) : connectorSetup ? (
        <ConnectorSetupCard messageId={messageId} card={card} view={connectorSetup} agent={agent} />
      ) : connect ? (
        <ConnectCard
          messageId={messageId}
          card={card}
          view={connect}
          now={connectNow}
          compact={compactConnection || inlineConnection}
        />
      ) : skillSuggestion ? (
        <SkillSuggestionCard messageId={messageId} view={skillSuggestion} />
      ) : personRequest ? (
        <PersonRequestCard messageId={messageId} view={personRequest} />
      ) : hasActions || card.decision ? (
        <div data-testid="agent-card-actions" className={CARD_ACTIONS}>
          {openTarget ? (
            <Link
              href={openTarget}
              data-testid="agent-card-open"
              className={
                // A platform card's actions are 44 px, full width at 390 (UI-SPEC "Cards at 390"); any other card's
                // markup stays exactly as it was (no class merge).
                platform
                  ? cn(buttonVariants({ size: "sm", variant: "outline" }), "max-lg:h-11 max-sm:w-full")
                  : buttonVariants({ size: "sm", variant: "outline" })
              }
            >
              {openAction?.label ?? "Open"}
              <ArrowRight />
            </Link>
          ) : null}
          {connectorId ? (
            <Link
              className={buttonVariants({ size: "sm", variant: "ghost" })}
              href={"/connectors/" + connectorId}
              data-testid="agent-card-connector"
            >
              Open connector page
            </Link>
          ) : null}
          {showFollow ? (
            <Button
              size="sm"
              variant={following ? "secondary" : "ghost"}
              aria-pressed={following}
              data-testid="agent-card-follow"
              onClick={toggleFollow}
              className={platform ? "max-lg:h-11 max-sm:w-full" : undefined}
            >
              {following ? <BellRing /> : <Bell />}
              {following ? "Following" : followAction.label}
            </Button>
          ) : null}
          {showDecide && approveAction?.kind === "approve" ? (
            <span className="flex items-center gap-2 @[26rem]:ml-auto">
              <DecisionButtons
                messageId={messageId}
                card={card}
                approveLabel={approveAction.label}
                denyLabel={approveAction.denyLabel ?? "Deny"}
              />
            </span>
          ) : null}
          {/* The decision takes the place of Approve / Deny, so deciding never makes the card jump. */}
          {card.decision ? (
            <span className="min-w-0 basis-full @[26rem]:ml-auto @[26rem]:basis-auto">
              <DecisionLine decision={card.decision} />
            </span>
          ) : null}
        </div>
      ) : null}
    </article>
  );
  if (plain && card.kind === "person_trust")
    return <PersonTrustReceipt messageId={messageId} title={card.title} view={card.personTrust ?? null} />;
  // ADR-0150: a message of the person allowed it, so there was never a question to show.
  const consent = link?.consent;
  const result = AgentCardRoute.safeParse(link?.resultRoute).data;
  if (link && consent && isReceipt(link) && skillDraft)
    return (
      <SkillReceipt
        messageId={messageId}
        title={card.title}
        view={skillDraft}
        messageHref={reportLinkFor?.(consent.messageId)}
      >
        {article}
      </SkillReceipt>
    );
  // ADR-0166: the account is always said, only to the person whose account it is.
  const owned = viewerId !== null && link?.requestedForUserId === viewerId && link.display === "exact";
  const used = owned && link.account && "name" in link.account ? accountName(link.account) : null;
  return link && consent && isReceipt(link) ? (
    <ChatReceipt
      title={mail?.action ?? automation?.title ?? card.title}
      note={
        used ? (
          <p data-testid="chat-receipt-account" className="wrap-anywhere">
            With your account {used}
          </p>
        ) : null
      }
      running={link.status === "approved"}
      messageHref={reportLinkFor?.(consent.messageId)}
      openHref={result}
    >
      {article}
    </ChatReceipt>
  ) : (
    article
  );
}

// ---------------------------------------------------------------- 07.27-34: the skill_draft card, wired

/** ADR-0160: a skill the person changed by saying so. The line says what changed and takes it back. */
function SkillReceipt({
  messageId,
  title,
  view,
  messageHref,
  children,
}: {
  messageId: string;
  title: string;
  view: NonNullable<AgentCard["skillDraft"]>;
  messageHref?: string | undefined;
  children: ReactNode;
}) {
  const undo = useUndoSkillDraft(messageId, view);
  const note = view.undone ? skillUndoneText(view) : view.changelog && revealInvisible(view.changelog);
  return (
    <ChatReceipt
      title={title}
      note={
        note ? (
          <p data-testid="skill-receipt-note" className="wrap-anywhere line-clamp-3">
            {note}
          </p>
        ) : null
      }
      running={false}
      messageHref={messageHref}
      openHref={view.skillId && !(view.undone && view.mode === "new") ? `/skills/${view.skillId}` : undefined}
      undo={view.mayUndo ? { busy: undo.isPending, run: () => undo.mutate() } : undefined}
    >
      {children}
    </ChatReceipt>
  );
}

const SKILL_SAVE_FAILED = "Couldn't save the skill. Try again.";
const SKILL_DISCARD_FAILED = "Couldn't discard the draft. Try again.";
const SKILL_CHANGES_FAILED = "Couldn't load the changes. Try again.";
const SKILL_OFFLINE = "You're offline. Try again when you're back online.";
/** A lost race: someone (another tab, another device) decided the request first. */
const DECIDED_CODES: ReadonlySet<string> = new Set([
  "approval_already_decided",
  "card_already_decided",
  "already_decided",
]);
/** A Save the server took and refused for a reason the card's own view then shows (cap, name, finding, expiry). */
const SKILL_CARD_SAYS: ReadonlySet<string> = new Set([
  "skill_cap_reached",
  "skill_version_cap",
  "skill_name_taken",
  "skill_blocked",
  "skill_draft_expired",
]);

/** "now", refreshed each minute while the card is open (its "Expires in …" line). */
function useMinuteClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, [live]);
  return live ? now : Date.now();
}

/**
 * The `skill_draft` card, wired (07.27-34; D-11, D-12, D-14, UI-SPEC § 7, U-17, U-18): `SkillDraftCard` with the
 * viewer, Save and Discard as ONE server decision each through the card decision route with the approval link's
 * `actionHash` (one-use, hash-bound, asker only: the server decides again), Edit to the skill editor (it decides
 * nothing), the 3 s "Already decided", focus after a decision and the update's Show changes.
 */
function SkillDraftCardHost({
  messageId,
  card,
  view,
  agentName,
  isAsker,
}: {
  messageId: string;
  card: AgentCard;
  view: NonNullable<AgentCard["skillDraft"]>;
  agentName: string;
  isAsker: boolean;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const link = card.approval ?? null;
  const askerId = link?.requestedForUserId ?? null;
  const askerName =
    useMembers().data?.members.find((m) => m.userId === askerId)?.displayName ?? "the person who asked";
  const [busy, setBusy] = useState<"save" | "discard" | null>(null);
  const [already, setAlready] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const undo = useUndoSkillDraft(messageId, view);
  const diff = useSkillDraftDiff(view, diffOpen);
  const now = useMinuteClock(view.state === "pending" || view.state === "blocked" || view.state === "stale");
  const shown = skillCardShownState(view, now);

  // Focus moves to the decided block once the server took a decision made in this card (UI-SPEC § 7).
  const decidedRef = useRef<HTMLDivElement>(null);
  const focusAfter = useRef(false);
  const decided = shown === "saved" || shown === "discarded" || already;
  useEffect(() => {
    if (focusAfter.current && decided) {
      focusAfter.current = false;
      decidedRef.current?.focus();
    }
  }, [decided]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  // The changes could not be read: say so and close (the card stays as it was).
  const diffFailed = diffOpen && diff.error;
  useEffect(() => {
    if (!diffFailed) return;
    toast.error(SKILL_CHANGES_FAILED);
    setDiffOpen(false);
  }, [diffFailed]);

  const showAlready = () => {
    setAlready(true);
    focusAfter.current = true;
    void refreshCard(qc, messageId);
    timer.current = setTimeout(() => {
      timer.current = null;
      setAlready(false);
      void refreshCard(qc, messageId);
    }, SKILL_CARD_ALREADY_MS);
  };

  const decide = async (outcome: "approved" | "denied") => {
    if (!link || busy) return;
    setBusy(outcome === "approved" ? "save" : "discard");
    try {
      const after = await decideCard(qc, messageId, { outcome, actionHash: link.actionHash });
      focusAfter.current = true;
      // The decided card carries the request's state; the asker's view of the draft comes from GET /cards/:id.
      void refreshCard(qc, messageId);
      if (outcome !== "approved") return;
      if (after.approval?.status === "failed") {
        if (!SKILL_CARD_SAYS.has(after.approval.resultCode ?? "")) toast.error(SKILL_SAVE_FAILED);
        return;
      }
      toast.success(
        view.mode === "update"
          ? `Saved ${view.next} of «${view.title}».`
          : `Saved «${view.title}». Your agents can use it now.`,
      );
    } catch (err) {
      if (isApiError(err, 409) && DECIDED_CODES.has(err.code)) {
        showAlready();
      } else if (isApiError(err) && err.isNetwork) {
        toast.error(SKILL_OFFLINE);
      } else {
        toast.error(outcome === "approved" ? SKILL_SAVE_FAILED : SKILL_DISCARD_FAILED);
      }
    } finally {
      setBusy(null);
    }
  };

  const onEdit = () =>
    router.push(
      view.mode === "update" && view.skillId
        ? `/skills/${view.skillId}?tab=files&draft=${view.draftId}`
        : `/skills/new?draft=${view.draftId}`,
    );

  return (
    <>
      <SkillDraftCard
        view={view}
        agentName={agentName}
        askerName={askerName}
        isAsker={isAsker && !!link}
        busy={busy}
        already={already}
        now={now}
        decidedRef={decidedRef}
        onSave={() => void decide("approved")}
        onEdit={onEdit}
        onDiscard={() => void decide("denied")}
        onUndo={() => undo.mutate()}
        undoing={undo.isPending}
        onShowChanges={() => setDiffOpen(true)}
      />
      {view.mode === "update" && view.current ? (
        <SkillDraftDiffDialog
          open={diffOpen && diff.files !== null}
          onOpenChange={setDiffOpen}
          currentVersion={view.current.version}
          files={diff.files ?? []}
        />
      ) : null}
    </>
  );
}

/** The sign-in card's pill, moving to Expired on its own when the countdown runs out (07.8-26). */
function SignInPillNow({ link }: { link: NonNullable<AgentCard["browserSignIn"]> }) {
  const [now, setNow] = useState(() => Date.now());
  const waiting = link.status === "waiting" || link.status === "signing_in";
  useEffect(() => {
    if (!waiting) return;
    const left = Date.parse(link.expiresAt) - Date.now();
    if (left < 0 || left > 24 * 3_600_000) return;
    const t = window.setTimeout(() => setNow(Date.now()), left + 250);
    return () => window.clearTimeout(t);
  }, [waiting, link.expiresAt]);
  return <SignInPill status={signInStatusOf(link, now)} link={link} />;
}
