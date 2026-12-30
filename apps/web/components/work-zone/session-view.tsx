"use client";

import { Menu } from "@base-ui/react/menu";
import {
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  type Permission,
  sessionErrorSentence,
  WORK_PROMPT_MAX_ATTACHMENTS,
  type WorkApproval,
  type WorkSession,
  type WorkSessionAssign,
  type WorkSessionChanges,
  type WorkSessionDetail,
  type WorkSessionOrigin,
  type WorkspaceMcpStatus,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  FileDiff,
  GitBranch,
  Globe,
  Info,
  KeyRound,
  ListOrdered,
  Lock,
  MoreHorizontal,
  SearchX,
  SquareArrowOutUpRight,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAskMyAgent } from "@/components/chat/ask-my-agent";
import { DropZone } from "@/components/chat/attachments/drop-zone";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { PageHeader } from "@/components/shell/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { DropdownMenuContent, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { useIsDesktop, useMediaQuery } from "@/hooks/use-media-query";
import { useToastClearance } from "@/hooks/use-toast-clearance";
import { isApiError } from "@/lib/api";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { permalinkPath } from "@/lib/permalink";
import { useMe } from "@/lib/queries";
import { type LiveSession, useLiveSession } from "@/lib/use-live-session";
import { useOfferContext } from "@/lib/use-open-context";
import { useWorkSessionActivity, useWorkSessionFollow, workCanViewChanges } from "@/lib/use-work-live";
import { cn } from "@/lib/utils";
import { connectReturnOf } from "@/lib/work-zone-routes";
import {
  activeTurn,
  resetDiffViews,
  useDevices,
  useDiff,
  useSteerPrompt,
  useWorkSessionScope,
  useWorkSessions,
  useWorkTranscript,
  withoutSessionDiff,
} from "@/lib/workzone-queries";
import { SessionFolderStatus } from "../local-folders/folder-session-status";
import { FolderStatusProvider, useFolderStatus } from "../local-folders/folder-status-provider";
import { AgentBar, StopTurnButton, stoppableTurn } from "./agent-bar";
import { ApprovalBanner } from "./approval-banner";
import { ChangesCard } from "./changes-card";
import { CheckoutActions } from "./checkout-choice";
import { SessionFamily } from "./child-sessions";
import { Composer, type ComposerApi } from "./composer";
import { ConnectorCallBanner, ConnectorPlaces } from "./connector-rows";
import { EventStream } from "./event-stream";
import { FullAccessBadge } from "./full-access-badge";
import { sessionAttachRefusal } from "./image-gate";
import {
  hostAvailable,
  isParked,
  OfflineStatus,
  OnlineDot,
  permissionModeMeta,
  RUNTIMES,
  StatusChip,
} from "./meta";
import { PhoneSessionHeader } from "./phone-session-header";
import { normalQueuePosition, queuedPrompts, queueTarget } from "./prompt-state";
import { createQueueState, QueueContext, queueSteer } from "./queue-panel";
import { steerQueued } from "./queued-bubbles";
import { ScratchChip, ScratchExpiryStrip } from "./scratch";
import { ScratchControls } from "./scratch-controls";
import { menuEntries, sessionMenu } from "./session-actions/model";
import { SessionMenuItems, useSessionActions } from "./session-actions/session-actions-menu";
import { SessionFooter } from "./session-footer";
import { SessionMemoryStrip } from "./session-memory-strip";
import { assignMenuState } from "./session-owner/assign-dialog";
import { OwnerChip, OwnerLine } from "./session-owner/owner-chip";
import { renameAllowed } from "./session-owner/rename-dialog";
import { type PanelTab, SessionPanels, useSessionPanel } from "./session-panels";
import {
  FollowConflict,
  SessionFollowAction,
  SessionPeopleButton,
  type SessionRoster,
  useSessionPeople,
} from "./session-people";
import { projectInitials } from "./session-sidebar";
import { SessionUsageIndicator } from "./session-usage";
import { SessionWaiting } from "./session-waiting";
import { firstSteerable } from "./steer";
import { type ReadingSpot, readingAnchor, type StreamMode } from "./stream-modes";
import { useNewTerminalItems } from "./terminal/terminal-items";
import { connectorCalls, oldestWaiting } from "./timeline-model";
import { anchorDelta, anchorTarget, type PromptSpot, promptSpotState } from "./timeline-rows";
import { VisibilityChip } from "./visibility/visibility-chip";

export { PanelTabs, panelTabsOf, restoreSessionPanel } from "./session-panels";

/**
 * The live view's words after access was lost: taken away by a change of who can see it (`visibility`, 07.9 R7), the
 * owner to ask; any other cause (role, rule, device, module) keeps the words it always had.
 */
export function accessLostCopy(
  cause: string | null,
  ownerName: string | null,
): { title: string; description: string } {
  if (cause === "visibility") {
    return {
      title: "You can no longer see this session",
      description: `Who can see it changed. Ask ${ownerName ?? "the owner"} if you need it back.`,
    };
  }
  return {
    title: "You no longer have access to this session",
    description: "Your role or permissions changed. Ask an admin if you need it back.",
  };
}

/** The composer's place for a creator who left the session's project (D-12). */
export function leftProjectLine(projectName: string): string {
  return `You left ${projectName}. You can still read and archive this session.`;
}

/**
 * 07.16-18 (D-13, PD-19): "Back to <conversation>" for a bot-started session, built only from the server's per-viewer
 * `origin` (never a client return URL, T-07.16-18-03): the card in its thread for a channel, the DM permalink for a
 * DM or group, the AI chat's own route. Browser back keeps working on its own.
 */
export function sessionBackLink(origin: WorkSessionOrigin): { label: string; href: string } {
  if (origin.kind === "ai_chat") {
    return { label: `Back to ${origin.name}`, href: `/chat/ai/${encodeURIComponent(origin.conversationId)}` };
  }
  return {
    label: origin.kind === "channel" ? `Back to #${origin.name}` : `Back to ${origin.name}`,
    href: permalinkPath(
      { id: origin.conversationId, kind: origin.kind },
      origin.messageId,
      origin.threadRootId,
    ),
  };
}

/** D-13: the way back to the conversation the bot's card came from; above the breadcrumb, 44 px on mobile. */
export function SessionBackLink({ origin }: { origin: WorkSessionOrigin }) {
  const back = sessionBackLink(origin);
  return (
    <Link
      href={back.href}
      data-testid="session-back"
      title={back.label}
      className={cn(
        buttonVariants({ variant: "ghost", size: "sm" }),
        "-ml-2 h-7 max-w-full justify-start px-2 font-normal text-[12.5px] text-muted-foreground hover:text-foreground max-md:h-11 max-md:text-[13px] [&_svg]:size-3.5",
      )}
    >
      <ArrowLeft aria-hidden />
      <span className="truncate">{back.label}</span>
    </Link>
  );
}

const ACCOUNT_LABEL_MAX = 32;

/**
 * 07.18-12 (D-11): which account a session runs on, as every viewer sees it (label only): "Account: <label>" for a pool
 * account (cut to 32 characters), "This device's login" for the device's own sign-in, and null for an older API that
 * does not send the field (nothing is shown).
 */
export function sessionAccountLabel(session: Pick<WorkSession, "poolAccount">): string | null {
  const a = session.poolAccount;
  if (a === undefined) return null;
  if (a === null) return "This device's login";
  const label = a.label.length > ACCOUNT_LABEL_MAX ? `${a.label.slice(0, ACCOUNT_LABEL_MAX - 1)}…` : a.label;
  return `Account: ${label}`;
}

/** The chip's tooltip: the whole label and the device it runs on. */
export function sessionAccountTooltip(
  session: Pick<WorkSession, "poolAccount" | "deviceName" | "runtime">,
): string | null {
  const a = session.poolAccount;
  if (a === undefined) return null;
  if (a === null) return `${RUNTIMES[session.runtime].label} uses its own sign-in on ${session.deviceName}`;
  return `Pool account ${a.label} · on ${session.deviceName}`;
}

/** The quiet account chip of the session header (D-11); renders nothing without the field. */
export function SessionAccountChip({
  session,
  compact = false,
  className,
}: {
  session: Pick<WorkSession, "poolAccount" | "deviceName" | "runtime">;
  /** Icon only below 1280 px (the wide header row is already full there); the tooltip keeps the label. */
  compact?: boolean;
  className?: string;
}) {
  const label = sessionAccountLabel(session);
  const tooltip = sessionAccountTooltip(session);
  if (label === null || tooltip === null) return null;
  return (
    <Tooltip content={tooltip}>
      <span
        data-testid="session-account"
        className={cn(
          "inline-flex h-6 min-w-0 max-w-[16rem] items-center gap-1 rounded-full bg-muted px-2 text-[12px] text-muted-foreground",
          compact && "max-xl:w-6 max-xl:shrink-0 max-xl:justify-center max-xl:px-0",
          className,
        )}
      >
        <KeyRound aria-hidden className="size-3 shrink-0" />
        <span aria-hidden className={cn("truncate", compact && "max-xl:hidden")}>
          {label}
        </span>
        <span className="sr-only">{tooltip}</span>
      </span>
    </Tooltip>
  );
}

export function SessionView({ id }: { id: string }) {
  // A session given back after it was taken away (Undo of a narrowing) is opened again on a fresh live view.
  const [epoch, setEpoch] = useState(0);
  const { login } = useWorkSessionScope(id);
  return <LiveSessionView key={`${login}:${id}:${epoch}`} id={id} onReopen={() => setEpoch((n) => n + 1)} />;
}

function LiveSessionView({ id, onReopen }: { id: string; onReopen: () => void }) {
  const { state, query, revoked, lostTitle, lostCause } = useLiveSession(id);
  const qc = useQueryClient();
  useEffect(() => {
    if (revoked || query.isError) resetDiffViews(qc, id);
    return () => resetDiffViews(qc, id);
  }, [qc, id, revoked, query.isError]);
  // The owner's name outlives the cached detail, for "Ask {owner} if you need it back" (07.9-10, R7).
  const owner = useRef<string | null>(null);
  if (state) owner.current = state.session.createdByName;

  // RT-01: the server dropped the live stream because access was lost (role, rule, device or who can see it).
  if (revoked) {
    return (
      <AccessLost id={id} title={lostTitle} cause={lostCause} ownerName={owner.current} onReopen={onReopen} />
    );
  }

  if (query.isError && !query.data) {
    if (isApiError(query.error, 404)) {
      return (
        <EmptyState
          icon={SearchX}
          title="Session not found"
          description="It may have been archived or you lost access."
        >
          <Link href="/work-zone" className={buttonVariants({ variant: "outline" })}>
            <ArrowLeft /> Back to Work Zone
          </Link>
        </EmptyState>
      );
    }
    return (
      <div className="flex flex-1 items-center justify-center">
        <ServerUnreachable onRetry={() => query.refetch()} retrying={query.isFetching} />
      </div>
    );
  }
  if (!state || !query.data) return <SessionSkeleton />;
  const checking = state.rightsPending || query.data.rightsPending || query.isError;
  return (
    <FolderStatusProvider>
      <LoadedSession
        query={query}
        state={state}
        viewerCan={checking ? [] : (query.data.viewerCan ?? [])}
        leftProject={query.data?.viewerState === "left_project"}
        origin={checking ? null : (query.data.origin ?? null)}
        assign={checking ? undefined : query.data.assign}
        workspace={
          !checking && !query.isFetching && query.data.session.id === id
            ? query.data.workspaceMcpStatus
            : undefined
        }
      />
    </FolderStatusProvider>
  );
}

/**
 * The live view after access was lost. Taken away by a change of who can see it (`visibility`): its own words and the
 * owner to ask (07.9, R7); any other cause keeps today's words. If the session comes back to the viewer's list (the
 * owner pressed Undo), it offers to open it again.
 */
function AccessLost({
  id,
  title,
  cause,
  ownerName,
  onReopen,
}: {
  id: string;
  title: string | null;
  cause: string | null;
  ownerName: string | null;
  onReopen: () => void;
}) {
  const copy = accessLostCopy(cause, ownerName);
  const sessions = useWorkSessions();
  const back = cause === "visibility" && (sessions.data?.some((s) => s.id === id) ?? false);
  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="session-access-lost" data-cause={cause ?? ""}>
      <PageHeader
        title={<span className="text-muted-foreground">{title ?? "Session"}</span>}
        icon={<Lock />}
      />
      <EmptyState icon={Lock} title={copy.title} description={copy.description}>
        <div className="flex flex-wrap justify-center gap-2">
          {back ? (
            <Button variant="outline" data-testid="session-reopen" onClick={onReopen} className="max-md:h-11">
              <SquareArrowOutUpRight /> Open session
            </Button>
          ) : null}
          <Link href="/work-zone" className={cn(buttonVariants(), "max-md:h-11")}>
            <ArrowLeft /> Back to Work Zone
          </Link>
        </div>
      </EmptyState>
    </div>
  );
}

function SessionSkeleton() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex h-16 items-center gap-3 border-b px-6">
        <Skeleton className="h-5 w-64" />
      </div>
      <div className="mx-auto grid w-full max-w-3xl gap-4 p-6">
        <Skeleton className="h-16" />
        <Skeleton className="h-24" />
        <Skeleton className="h-10" />
      </div>
    </div>
  );
}

/** A delayed choice belongs only to the matching active view. The detail read supplies its actions. */
export function isCheckoutSession(
  session: Pick<WorkSession, "id" | "createdBy" | "status" | "deviceOnline" | "worktree">,
  {
    detailId,
    viewerId,
    canPrompt,
    leftProject,
    privateFolder,
  }: {
    detailId: string | undefined;
    viewerId: string | null;
    canPrompt: boolean;
    leftProject: boolean;
    privateFolder: boolean;
  },
) {
  return (
    session.id === detailId &&
    session.createdBy === viewerId &&
    session.status === "provisioning" &&
    session.deviceOnline &&
    !session.worktree &&
    canPrompt &&
    !leftProject &&
    !privateFolder
  );
}

/** The reducer and the query observer can be one render apart. Expose actions
 * only with the same authorized, complete read that supplied the visible rows. */
export function canAnswerApproval(
  sessionId: string,
  approval: Pick<WorkApproval, "status" | "workSessionId" | "canDecide">,
  hasGrant: boolean,
) {
  return (
    hasGrant &&
    approval.workSessionId === sessionId &&
    approval.status === "pending" &&
    approval.canDecide === true
  );
}

export function queueWithRights(
  state: LiveSession,
  detail: Pick<WorkSessionDetail, "session" | "promptActions"> | undefined,
  canPrompt: boolean,
): LiveSession {
  return canPrompt &&
    !state.queueReadThrough &&
    detail?.promptActions &&
    detail.session.id === state.session.id &&
    detail.session.queueRevision === state.session.queueRevision &&
    detail.promptActions === state.promptActions
    ? state
    : { ...state, promptActions: undefined };
}

function LoadedSession({
  query,
  state,
  viewerCan,
  leftProject,
  origin,
  assign,
  workspace,
}: {
  query: ReturnType<typeof useLiveSession>["query"];
  state: LiveSession;
  viewerCan: readonly Permission[];
  /** The viewer created this session and left its team project since (D-12): read and archive only. */
  leftProject: boolean;
  /** 07.16 (D-13): the conversation a bot started this session from, when this viewer reads it. */
  origin: WorkSessionOrigin | null;
  /** 07.13.1.1 (PD-14): whether this viewer may Assign the session to themselves; absent = an older API. */
  assign: WorkSessionAssign | undefined;
  workspace: WorkspaceMcpStatus | undefined;
}) {
  // Queue rights belong to the viewer. Device effects require confirmation
  // that this session also survived the reconnect.
  const online = hostAvailable(state.session);
  const current = query.data?.session;
  const canViewChanges =
    current?.id === state.session.id && !query.data?.rightsPending && workCanViewChanges({ viewerCan });
  // A temporary folder has its own explanation and never mounts the checkout reader.
  const showChanges = canViewChanges || !!state.session.scratch;
  // A stream update can arrive before the detail effect commits. Resolve private
  // fields only from the matching authoritative read, including on regrant.
  const scoped = canViewChanges
    ? { ...state.session, branch: current.branch, diffStat: current.diffStat }
    : withoutSessionDiff(state.session);
  const session = !online
    ? { ...scoped, deviceOnline: false, browser: undefined, steerable: false }
    : state.rightsPending
      ? { ...scoped, browser: undefined, steerable: false }
      : scoped;
  const devices = useDevices({ folders: true });
  // ref-4: the stream owns the width; Queue / Changes open as a side panel on wide screens (remembered), as a
  // sheet below xl.
  const wide = useMediaQuery("(min-width: 1280px)");
  const scope = useWorkSessionScope(session.id);
  const history = useWorkTranscript(session.id);
  const hasTimeline = !history.pending && !history.data && !history.error;
  const {
    root,
    selected: openTab,
    open: openPanel,
    close: closePanel,
    returnToTimeline,
    changesWithdrawn,
  } = useSessionPanel(
    wide,
    session.browser,
    showChanges,
    hasTimeline,
    // The new read lands one render before the live state takes it: until both agree nothing was decided, and a phone's
    // open Changes must not close for somebody whose access did not change.
    query.data?.checkingChanges === true || state.rightsPending === true,
  );
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const returnScrollTop = useRef<number | null>(null);
  const [mode, setMode] = useState<StreamMode>("normal");
  // Below 768 the conversation owns the screen: one bar on top, one row to write in (`PhoneSessionHeader`).
  const phone = !useIsDesktop();
  const [away, setAway] = useState(false);
  const reading = useRef<ReadingSpot[] | null>(null);
  function changeMode(next: StreamMode) {
    const el = scroller.current;
    if (next === mode || !el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    const top = el.getBoundingClientRect().top;
    reading.current = pinned.current
      ? []
      : Array.from(el.querySelectorAll<HTMLElement>("[data-turn]"), (node) => {
          const box = node.getBoundingClientRect();
          return { key: node.dataset.turn!, top: box.top - top, bottom: box.bottom - top };
        });
    setMode(next);
  }

  // Toasts stack above the whole bottom dock: never over the composer's send button (03.2 review note 3) nor over
  // the approval banner's decisions (a hovered toast never times out, so it kept "Allow for session" covered).
  const dock = useRef<HTMLDivElement>(null);
  useToastClearance(dock);
  // Files dropped on the session pane go to the composer's tray (06.1); off where the paperclip is hidden.
  const composer = useRef<ComposerApi | null>(null);
  const filesConfig = useAttachmentsConfig();
  const snapshot = useFolderStatus().bySession.get(session.id);
  const canPrompt =
    viewerCan.includes("work_session.prompt") && (!snapshot || snapshot.phase === "executing");
  const attachRefusal = sessionAttachRefusal({
    archived: session.status === "archived",
    folder: session.id === session.projectId || !!snapshot,
    canPrompt,
    canUpload: viewerCan.includes("attachment.upload"),
    online,
    config: filesConfig.data,
  });
  const canDrop = filesConfig.data?.enabled === true && attachRefusal === null;

  const pending = state.approvals.filter((a) => a.status === "pending");
  // 07.42-17: the banner asks one question at a time, the runtime's own or a connector call's.
  const calls = useMemo(() => connectorCalls(state.events, state.prompts), [state.events, state.prompts]);
  const asked = oldestWaiting(pending, calls);
  const askedCall = asked?.call ?? null;
  const askedPrompt = askedCall && state.prompts.find((p) => p.id === askedCall.promptId);
  const waiting = queuedPrompts(state.prompts);
  const queued = waiting.length;
  // Never fetch or display private folder contents through the ordinary checkout query.
  const checkout =
    canViewChanges &&
    session.deviceOnline &&
    !snapshot &&
    !session.scratch &&
    session.id !== session.projectId;
  const needDiff = checkout && !state.changes && (session.diffStat?.files ?? 0) > 0;
  const diff = useDiff(session.id, needDiff);
  const visible = checkout && !diff.isError && !diff.isFetching;
  const follow = useWorkSessionFollow(session.id, state.rightsPending ? undefined : query.data);
  const reportTyping = useWorkSessionActivity(
    session.id,
    canPrompt && !leftProject && session.status !== "archived",
    visible && !!diff.data && openTab === "changes",
  );
  const cardChanges: WorkSessionChanges | null = !visible
    ? null
    : (state.changes ??
      (diff.data
        ? {
            files: diff.data.files,
            branch: diff.data.branch,
            headSha: diff.data.headSha,
            truncated: diff.data.truncated,
            at: diff.data.generatedAt,
          }
        : null));
  const changesCount = visible ? (cardChanges?.files.length ?? session.diffStat?.files ?? 0) : 0;

  const device = devices.data?.find((d) => d.id === session.deviceId);
  const queueState = queueWithRights(state, query.data, canPrompt);
  // LoadedSession remounts on login or session change. A new scope used to
  // recheck this viewer's rights can keep drafts until the decision arrives.
  const [queue] = useState(createQueueState);
  const queueChecking = !!(
    state.rightsPending ||
    state.queueReadThrough ||
    query.data?.promptActions !== state.promptActions ||
    current?.queueRevision !== session.queueRevision
  );
  useLayoutEffect(() => {
    queue.reconcile(waiting, session.queueRevision, queueState.promptActions, queueChecking);
  }, [queue, waiting, session.queueRevision, queueState.promptActions, queueChecking]);
  const target =
    state.queueReadThrough || query.data?.session.queueRevision !== session.queueRevision
      ? undefined
      : activeTurn(state.prompts);
  const canSteer = online && canPrompt && viewerCan.includes("work_session.steer");
  const canQueue = viewerCan.includes("work_session.queue");
  const canInterrupt = online && viewerCan.includes("work_session.interrupt");
  const stoppable = stoppableTurn(session.status, canInterrupt, target);
  const agentBar = (
    <AgentBar
      session={session}
      canInterrupt={canInterrupt}
      target={target}
      onView={() => {
        const el = scroller.current;
        const running = el?.querySelector("[data-turn-running]");
        if (running) running.scrollIntoView({ block: "start", behavior: "smooth" });
        else el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
        pinned.current = !running;
      }}
    />
  );
  // Decided by the API resolver (creator, device owner or admin, minus Tool and Device layer denials).
  const canDecide = online && viewerCan.includes("work_session.approve");
  // 07.13-21 (D-21, D-26): a member-only browser request is for the in-flight turn's human author; a bot's turn has
  // nobody. A hint for the web's actions only: the API decides who may answer.
  const viewerId = useMe({ enabled: false }).data?.user.id ?? null;
  const rightsReady =
    current?.id === session.id &&
    !!viewerId &&
    !!scope.viewer &&
    scope.current() &&
    !query.data?.rightsPending &&
    !state.rightsPending;
  // Writing goes on through an interruption with the last confirmed rights: the message waits in this browser and the
  // API decides when it arrives. Every other action waits for the new read.
  const interrupted = !rightsReady && query.data?.interrupted === true;
  const writes = `${canPrompt}:${canQueue}`;
  const [confirmed, setConfirmed] = useState({ writes: "", canPrompt: false, canQueue: false });
  if (rightsReady && confirmed.writes !== writes) setConfirmed({ writes, canPrompt, canQueue });
  const write = interrupted ? confirmed : { canPrompt, canQueue };
  const usage = rightsReady ? query.data?.sessionUsage : undefined;
  const people = useSessionPeople(state.session, state.prompts, viewerId, rightsReady);
  const showCheckout = isCheckoutSession(session, {
    detailId: query.data?.session.id,
    viewerId,
    canPrompt,
    leftProject,
    privateFolder:
      session.id === session.projectId || !!(snapshot || session.folderStatus || session.scratch),
  });
  const inFlight = state.prompts
    .filter((p) => p.status === "running" || p.status === "dispatched")
    .sort((a, b) => (b.dispatchedAt ?? "").localeCompare(a.dispatchedAt ?? ""))[0];
  const asker =
    inFlight && !inFlight.authorAgent ? { id: inFlight.authorUserId, name: inFlight.authorName } : null;
  // "Open and sign in": the Browser tab opens and takes control as soon as the server allows it.
  const [takeRequest, setTakeRequest] = useState(0);
  const openSignIn = useCallback(() => {
    openPanel("browser");
    setTakeRequest((n) => n + 1);
  }, [openPanel]);
  const deciderHint = `Waiting for ${session.createdByName ?? "the session owner"}${
    device?.ownerName && device.ownerUserId !== session.createdBy ? ` or ${device.ownerName}` : ""
  } to decide.`;

  // 07.13.1.1.6 (D-01): ⌘/Ctrl+Shift+Enter in an empty composer steers the first steerable queued prompt, with the
  // inline row's silent refusals.
  const steerMutation = useSteerPrompt(session.id);
  const steer = queueSteer(
    queue,
    waiting,
    session.queueRevision,
    queueState.promptActions,
    steerMutation.mutateAsync,
  );
  const steerableFirst = firstSteerable({
    session,
    prompts: state.prompts.filter(
      (p) => queueState.promptActions?.[p.id]?.steer && queueTarget(p, session.queueRevision),
    ),
    canPrompt: canSteer,
  });

  // D-07, review WR-11: a bubble that moves (a queued prompt becomes a steer waiting in its turn; a waiting steer is
  // received and the turn folds above it) stays where it was on screen, but only for a viewer near the bottom who saw
  // it; someone reading earlier turns is never moved. Every render records each queued or steering bubble's place in
  // the content and whether it was in view; after a move the scroll is corrected once. Pinned viewers follow the
  // bottom below.
  const promptSpots = useRef(new Map<string, PromptSpot>());
  const nearBottom = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const view = el.getBoundingClientRect();
    if (reading.current) {
      const before = reading.current;
      reading.current = null;
      if (pinned.current) el.scrollTop = el.scrollHeight;
      else {
        const nodes = new Map(
          Array.from(el.querySelectorAll<HTMLElement>("[data-turn]"), (node) => [node.dataset.turn!, node]),
        );
        const spot = readingAnchor(before, new Set(nodes.keys()));
        if (spot)
          el.scrollTop += anchorDelta(spot.top, nodes.get(spot.key)!.getBoundingClientRect().top - view.top);
      }
    }
    const origin = view.top - el.scrollTop;
    const contentTop = (node: Element) => node.getBoundingClientRect().top - origin;
    const bubble = (id: string) => el.querySelector(`[data-prompt-id="${CSS.escape(id)}"]`);
    const target = pinned.current
      ? null
      : anchorTarget(promptSpots.current, state.prompts, nearBottom.current);
    const moved = target ? bubble(target) : null;
    if (target && moved) {
      const delta = anchorDelta(promptSpots.current.get(target)?.top ?? null, contentTop(moved));
      if (delta !== 0) el.scrollTop += delta;
    }
    promptSpots.current = new Map();
    for (const p of state.prompts) {
      const spotState = promptSpotState(p);
      const node = spotState ? bubble(p.id) : null;
      if (!spotState || !node) continue;
      const r = node.getBoundingClientRect();
      const visible = r.bottom > view.top && r.top < view.bottom;
      promptSpots.current.set(p.id, { top: contentTop(node), state: spotState, visible });
    }
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < el.clientHeight;
  });

  // Follow the stream while the user is at the bottom; a prompt that changes place (queued → steer) counts too.
  const promptSignature = state.prompts.map((p) => `${p.id}:${p.status}:${p.steeredInto ?? ""}`).join(",");
  // Review WR-07: a summed length, never a join of every streamed text on each delta.
  const streamedChars = Object.values(state.streaming).reduce((n, text) => n + text.length, 0);
  const contentSize = `${state.events.length}:${streamedChars}:${asked?.count ?? 0}:${promptSignature}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the content grows
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [contentSize]);
  // The composer grows and shrinks (a longer text, a question above it): whoever was at the bottom stays there.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const inBanner = askedCall?.callId ?? null;
  const places = useMemo(
    () => ({
      inBanner,
      onGrow: () => {
        const el = scroller.current;
        if (!el) return;
        // Earlier rows can arrive after the receipt. Keep it in view only until the person moves or changes focus.
        if (el.scrollTop === returnScrollTop.current) {
          const title = el.querySelector('[data-testid="connect-card-title"]:focus');
          const card = title?.closest('[data-testid="connect-card-row"]');
          if (card) {
            card.scrollIntoView({ block: "nearest" });
            returnScrollTop.current = el.scrollTop;
            return;
          }
        }
        if (pinned.current) el.scrollTop = el.scrollHeight;
      },
    }),
    [inBanner],
  );

  // 07.42-17: back from a sign-in, at the card it began on. The card is there once this viewer's read of it arrived.
  useEffect(() => {
    const el = scroller.current;
    const requestId = connectReturnOf(window.location.search);
    if (!el || !requestId) return;
    const show = () => {
      const card = el.querySelector<HTMLElement>(
        `[data-testid="connect-card-row"][data-request-id="${requestId}"]`,
      );
      if (!card) return false;
      pinned.current = false;
      card.scrollIntoView({ block: "center" });
      returnScrollTop.current = el.scrollTop;
      card.querySelector<HTMLElement>('[data-testid="connect-card-title"]')?.focus({ preventScroll: true });
      // Once: a reload later on opens the session where it stands.
      window.history.replaceState(window.history.state, "", window.location.pathname);
      return true;
    };
    if (show()) return;
    const observer = new MutationObserver(() => {
      if (show()) observer.disconnect();
    });
    observer.observe(el, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  const content = (
    <ScratchControls
      key={session.id}
      session={session}
      closeSheet={() => {
        if (!wide) closePanel();
      }}
    >
      <div
        ref={root}
        className="flex min-h-0 flex-1 flex-col"
        data-testid="session-view"
        data-status={session.status}
      >
        <SessionHeader
          usage={usage}
          follow={follow}
          session={session}
          people={people}
          hasTimeline={hasTimeline}
          mode={mode}
          onModeChange={changeMode}
          panel={openTab}
          wide={wide}
          onPanel={(t, trigger) => (openTab === t ? closePanel() : openPanel(t, trigger))}
          queued={queued}
          changesCount={changesCount}
          showChanges={showChanges}
          canArchive={viewerCan.includes("work_session.archive")}
          checkingRights={!rightsReady}
          canChangeVisibility={
            current?.createdBy === session.createdBy &&
            !leftProject &&
            viewerCan.includes("work_session.visibility")
          }
          canRename={renameAllowed(viewerCan, session.status)}
          origin={origin}
          assign={assign}
          viewerCan={viewerCan}
        />
        {query.isError ? (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
            Couldn’t refresh this session. Your draft is still here.
            <Button
              type="button"
              variant="outline"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {changesWithdrawn ? (
          <p role="status" className="px-4 pb-2 text-muted-foreground text-sm">
            You can’t view changes in this session.
          </p>
        ) : null}
        <SessionFolderStatus
          id={session.id}
          serviceName={session.deviceName}
          serviceOnline={session.deviceOnline}
        />
        {session.scratch ? (
          <ScratchExpiryStrip
            expiresAt={session.scratch.expiresAt}
            archived={session.status === "archived"}
          />
        ) : null}
        <SessionFamily session={session} />
        <div className="flex min-h-0 flex-1">
          <DropZone
            conversationLabel={session.title}
            enabled={canDrop}
            hint={`Any file · up to ${WORK_PROMPT_MAX_ATTACHMENTS}`}
            // While the rights are being read again nobody is told they lack them.
            refusal={rightsReady ? attachRefusal : null}
            onFiles={(files) => composer.current?.addFiles(files)}
            className="relative min-w-0"
          >
            <div
              ref={scroller}
              data-testid="session-scroller"
              // A phone keeps the stream's own buttons in the session's sheet, so the conversation itself takes the keys.
              {...(phone ? { role: "region", "aria-label": "Conversation", tabIndex: 0 } : {})}
              onScroll={(e) => {
                const el = e.currentTarget;
                if (el.scrollTop !== returnScrollTop.current) returnScrollTop.current = null;
                const below = el.scrollHeight - el.scrollTop - el.clientHeight;
                pinned.current = below < 80;
                setAway(below > el.clientHeight / 2);
              }}
              // The stream fades under the borderless header (ref-4).
              className="scrollbar-thin min-h-0 flex-1 overflow-y-auto outline-none [mask-image:linear-gradient(to_bottom,transparent,black_20px)] focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
            >
              <ConnectorPlaces value={places}>
                <EventStream
                  history={history}
                  toolbar={!phone}
                  activityButton={
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      data-testid="open-activity"
                      aria-expanded={openTab === "activity"}
                      aria-haspopup={wide ? undefined : "dialog"}
                      className="min-h-[44px] min-w-[44px] px-2 lg:min-h-8"
                      onClick={(event) =>
                        openTab === "activity" ? closePanel() : openPanel("activity", event.currentTarget)
                      }
                    >
                      <Activity aria-hidden />
                      <span className="max-[380px]:sr-only">Activity</span>
                    </Button>
                  }
                  mode={mode}
                  onModeChange={changeMode}
                  state={queueState}
                  session={session}
                  canPrompt={canSteer}
                  changesCard={
                    !checkout ? null : (
                      <ChangesCard
                        changes={cardChanges}
                        diffStat={session.diffStat}
                        onOpenDiff={() => openPanel("changes")}
                      />
                    )
                  }
                />
              </ConnectorPlaces>
            </div>
            <SessionMemoryStrip session={session} />
            {phone && away ? (
              <div className="relative">
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  aria-label="Go to the latest message"
                  data-testid="jump-latest"
                  onClick={() => {
                    const el = scroller.current;
                    pinned.current = true;
                    el?.scrollTo({ top: el.scrollHeight });
                  }}
                  className="absolute right-3 bottom-2 z-10 size-11 rounded-full bg-background shadow-md dark:bg-background"
                >
                  <ArrowDown />
                </Button>
              </div>
            ) : null}
            <div
              ref={dock}
              className={cn(
                "gap-3 pt-1",
                // The question gives way inside itself, so its answers and the composer stay on screen. A window too
                // low for both scrolls here.
                askedCall
                  ? "flex min-h-0 flex-col [@media(max-height:700px)]:overflow-y-auto"
                  : "grid grid-cols-[minmax(0,1fr)]",
              )}
            >
              {showCheckout ? (
                <div
                  aria-live="polite"
                  className="mx-auto w-full max-w-3xl overflow-y-auto px-3 empty:hidden max-md:max-h-[40dvh] sm:px-6"
                >
                  <CheckoutActions
                    key={session.id}
                    id={session.id}
                    query={query}
                    onCancel={() => dock.current?.querySelector("textarea")?.focus({ preventScroll: true })}
                  />
                </div>
              ) : null}
              {asked && askedCall ? (
                <ConnectorCallBanner
                  key={askedCall.callId}
                  sessionId={session.id}
                  promptId={askedCall.promptId}
                  callId={askedCall.callId}
                  runtime={session.runtime}
                  author={{
                    id: askedPrompt?.authorUserId ?? "",
                    name: askedPrompt?.authorName ?? "Someone",
                  }}
                  viewerId={viewerId}
                  pendingCount={asked.count}
                  onAnswered={() =>
                    // The pressed button is about to go; the call's own row says how it goes on.
                    scroller.current
                      ?.querySelector<HTMLElement>(`[data-call-id="${askedCall.callId}"]`)
                      ?.focus({ preventScroll: true })
                  }
                />
              ) : asked?.approval ? (
                <ApprovalBanner
                  sessionId={session.id}
                  approval={asked.approval}
                  pendingCount={asked.count}
                  key={asked.approval.id}
                  canDecide={canAnswerApproval(session.id, asked.approval, canDecide)}
                  agentLabel={RUNTIMES[session.runtime].label}
                  deciderHint={deciderHint}
                  viewerId={online ? viewerId : null}
                  asker={asker}
                  deviceName={session.deviceName}
                  onOpenSignIn={session.browser?.status === "available" ? openSignIn : undefined}
                />
              ) : null}
              {session.readOnly ? (
                // ADR-0186: it looked at the project for a review and takes no more messages.
                <div className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-4">
                  <p
                    data-testid="composer-read-only"
                    className="flex min-h-11 items-center gap-2 rounded-lg border bg-muted/40 px-3 text-muted-foreground text-xs"
                  >
                    <Info aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      This session only looked at the project. It changed nothing and takes no messages.
                    </span>
                  </p>
                </div>
              ) : leftProject ? (
                // D-12: the creator who left keeps reading and archiving; prompts need project access. One line in
                // the composer's place (no disabled input, no Send); the agent bar and the footer stay.
                <div className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-4">
                  {agentBar}
                  <p
                    data-testid="composer-left-project"
                    className="flex min-h-11 items-center gap-2 rounded-lg border bg-muted/40 px-3 text-muted-foreground text-xs"
                  >
                    <Info aria-hidden className="size-3.5 shrink-0" />
                    <span>{leftProjectLine(session.teamProject?.name ?? session.projectName)}</span>
                  </p>
                  <SessionFooter session={session} workspace={workspace} />
                </div>
              ) : (
                <Composer
                  onTyping={reportTyping}
                  session={session}
                  queued={queued}
                  queuePosition={normalQueuePosition(
                    waiting,
                    rightsReady && !queueChecking && !query.isFetching && canPrompt,
                  )}
                  checkingRights={!rightsReady}
                  interrupted={interrupted}
                  canConfigure={online && viewerCan.includes("work_session.configure")}
                  canPrompt={write.canPrompt}
                  attachRefusal={attachRefusal}
                  target={target}
                  canQueue={write.canQueue}
                  canSteer={canSteer}
                  canReplace={canInterrupt && canQueue && viewerCan.includes("work_session.reorder_queue")}
                  apiRef={composer}
                  steerableFirst={steerableFirst}
                  onSteerFirst={() => {
                    const row = steerableFirst && queueTarget(steerableFirst, session.queueRevision);
                    if (row) steerQueued(steer, row);
                  }}
                  compact={phone}
                  stop={
                    phone && stoppable ? <StopTurnButton sessionId={session.id} turn={stoppable} /> : null
                  }
                  above={phone ? null : agentBar}
                  below={<SessionFooter session={session} workspace={workspace} plain={phone} />}
                />
              )}
            </div>
          </DropZone>
          {openTab && query.data ? (
            <SessionPanels
              usage={usage}
              onRefreshUsage={() => {
                if (rightsReady && scope.current()) void query.refetch({ cancelRefetch: false });
              }}
              people={people}
              follow={follow}
              wide={wide}
              hasTimeline={hasTimeline}
              onReturn={returnToTimeline}
              tab={openTab}
              onTab={openPanel}
              onClose={closePanel}
              canViewChanges={canViewChanges}
              showChanges={showChanges}
              queued={queued}
              changesCount={changesCount}
              session={session}
              detail={query.data}
              scope={scope}
              state={queueState}
              takeRequest={takeRequest}
              canPrompt={canSteer}
            />
          ) : null}
        </div>
      </div>
    </ScratchControls>
  );
  return <QueueContext value={queue}>{content}</QueueContext>;
}

type ProjectLabel = Pick<
  WorkSession,
  "id" | "projectId" | "projectName" | "teamProject" | "teamProjectHidden" | "folderStatus"
>;

/** A hidden team has no safe fallback name, path, initials or link. */
export function sessionProject(session: ProjectLabel) {
  if (session.teamProjectHidden) return { name: "Project unavailable", href: null };
  if (session.id === session.projectId || session.folderStatus) return { name: "Private folder", href: null };
  const team = session.teamProject;
  return team
    ? { name: team.name, href: `/work-zone/projects/${team.id}` }
    : { name: session.projectName, href: null };
}

type SessionMetadata = Pick<
  WorkSession,
  | "id"
  | "projectId"
  | "deviceName"
  | "deviceOnline"
  | "status"
  | "offlineSince"
  | "runtime"
  | "settings"
  | "permissionMode"
  | "branch"
  | "scratch"
  | "folderStatus"
  | "settledAt"
>;

const modeLabel = (mode: string) => permissionModeMeta(mode)?.label ?? mode;

/** Only the device's report names the running model. The request is a separate next-turn hint. */
export function SessionContext({
  session,
  canViewChanges,
}: {
  session: SessionMetadata;
  canViewChanges: boolean;
}) {
  const { effective, requested, pending } = session.settings;
  const model =
    effective?.model?.trim() || (session.status === "failed" && !effective ? null : "Model unknown");
  const mode = effective?.permissionMode?.trim() || session.permissionMode;
  const online = hostAvailable(session);
  const branch =
    canViewChanges && !session.scratch && !session.folderStatus && session.id !== session.projectId
      ? session.branch
      : null;
  const next = [
    requested.model !== undefined && requested.model !== effective?.model
      ? (requested.model ?? "Default model")
      : null,
    requested.permissionMode && requested.permissionMode !== mode
      ? modeLabel(requested.permissionMode)
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      data-testid="session-context"
      role="group"
      aria-label="Execution context"
      className="flex min-w-0 shrink-0 items-center gap-2 whitespace-nowrap text-[12px] text-muted-foreground"
    >
      <span data-testid="session-host" className="inline-flex items-center gap-1.5 pl-1">
        <OnlineDot online={online} className="size-1.5" />
        <span className="max-w-[11rem] truncate" title={session.deviceName}>
          {session.deviceName}
        </span>
      </span>
      <span aria-hidden>·</span>
      <span data-testid="session-runtime">{RUNTIMES[session.runtime].label}</span>
      {model ? (
        <span data-testid="session-model" title={model} className="max-w-[14rem] truncate">
          {model}
        </span>
      ) : null}
      <span data-testid="session-mode">{modeLabel(mode)}</span>
      {pending ? (
        <span
          data-testid="session-pending"
          className="max-w-[16rem] truncate font-medium text-foreground"
          title={next || "Applies next turn"}
        >
          Pending{next ? ` · ${next}` : ""}
        </span>
      ) : null}
      {branch ? (
        <span
          data-testid="session-branch"
          title={branch}
          className="inline-flex min-w-0 max-w-[12rem] items-center gap-1 font-mono"
        >
          <GitBranch aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{branch}</span>
        </span>
      ) : null}
      {session.settledAt ? <span className="font-medium">Settled</span> : null}
    </div>
  );
}

export function sessionErrorText(message: string, queued: number): string {
  if (message !== CODEX_SANDBOX_UNAVAILABLE_MESSAGE) return sessionErrorSentence(message);
  return `${message}${queued ? " Work is still queued." : ""} Ask the device owner to run ocw-runtime doctor.`;
}

function SessionHeader({
  usage,
  follow,
  session,
  people,
  hasTimeline,
  mode,
  onModeChange,
  panel,
  wide,
  onPanel,
  queued,
  changesCount,
  showChanges,
  canArchive,
  canChangeVisibility,
  checkingRights,
  canRename,
  origin,
  assign,
  viewerCan,
}: {
  viewerCan: readonly Permission[];
  usage: WorkSessionDetail["sessionUsage"];
  follow: ReturnType<typeof useWorkSessionFollow>;
  session: WorkSession;
  people: SessionRoster;
  hasTimeline: boolean;
  mode: StreamMode;
  onModeChange: (mode: StreamMode) => void;
  /** The open side panel on wide screens. */
  panel: PanelTab | null;
  wide: boolean;
  onPanel: (t: PanelTab, trigger?: HTMLElement) => void;
  queued: number;
  changesCount: number;
  showChanges: boolean;
  canArchive: boolean;
  /** The API's `work_session.visibility` on this session (the chip says "Change" rather than "See"). */
  canChangeVisibility: boolean;
  checkingRights: boolean;
  /** The API's `work_session.configure` on a session that is not archived (07.13.1.1, D-06). */
  canRename: boolean;
  origin: WorkSessionOrigin | null;
  assign: WorkSessionAssign | undefined;
}) {
  const router = useRouter();
  // The API's answer to a rename, shown until the live stream brings a session at least as new (no flash of the old
  // title between the dialog closing and the `ws:` frame).
  const [renamed, setRenamed] = useState<Pick<WorkSession, "title" | "updatedAt"> | null>(null);
  const [visibilityOpen, setVisibilityOpen] = useState(false);
  const shownTitle = renamed && renamed.updatedAt > session.updatedAt ? renamed.title : session.title;
  useOfferContext("work_session", session.id, shownTitle);
  // The shared session actions menu (07.13.1.1.2, D-05): its mutations, toasts and dialogs (mounted outside the menu).
  const actions = useSessionActions(
    {
      id: session.id,
      title: shownTitle,
      createdByName: session.createdByName,
      createdBy: session.createdBy,
      projectId: session.projectId,
    },
    {
      onArchived: () => router.push("/work-zone"),
      onRenamed: (s) => setRenamed({ title: s.title, updatedAt: s.updatedAt }),
    },
  );
  const { owner } = people;
  const me = people.me ?? undefined;
  const project = sessionProject(session);
  const md = useIsDesktop();
  const browserOn = session.browser?.status === "available";
  // The menu (D-05): Rename, Assign to me (or why not, as the API decided it for this viewer, 07.13.1.1 PD-14),
  // Settle / Move back to active and Archive, each only when allowed.
  const menu = sessionMenu({
    session,
    now: Date.now(),
    canConfigure: canRename,
    canArchive,
    assign: assignMenuState({ assign, session }, me),
  });
  // Nothing to offer (an archived session, a reader): the button stays in place but opens no empty menu.
  menu.ask = !!useAskMyAgent();
  const terminal = useNewTerminalItems({ session });
  const menuEmpty = menuEntries(menu).length === 0 && !terminal;
  useEffect(() => {
    document.title = `${shownTitle} · Work Zone`;
  }, [shownTitle]);

  // Queue / Changes: toggles of the side panel on wide screens (`tab-*`), sheet openers below (`open-*`).
  const panelButton = (t: PanelTab, label: string, icon: ReactNode, count: number) => (
    <Tooltip key={t} content={label}>
      <Button
        size="sm"
        variant="ghost"
        aria-label={label}
        aria-pressed={wide ? panel === t : undefined}
        data-testid={wide ? `tab-${t}` : `open-${t}`}
        aria-expanded={panel === t}
        aria-haspopup={wide ? undefined : "dialog"}
        onClick={(event) => onPanel(t, event.currentTarget)}
        className={cn(
          "gap-1 px-2 text-muted-foreground max-md:h-[44px] max-md:min-w-[44px] max-md:has-[>svg]:px-[4px] max-md:[&_svg]:size-[16px]",
          wide && panel === t && "bg-accent text-foreground",
        )}
      >
        {icon}
        {t === "queue" || count > 0 ? (
          <span className="text-[12px] tabular-nums" data-testid={t === "queue" ? "queue-count" : undefined}>
            {count}
          </span>
        ) : null}
      </Button>
    </Tooltip>
  );

  const place = session.scratch ? (
    <ScratchChip session={session} />
  ) : (
    <>
      <ProjectMark name={project.name} />
      {project.href ? (
        <Link
          href={project.href}
          data-testid="session-project-link"
          title={project.name}
          className="min-w-0 truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-md:min-w-11 max-md:leading-11"
        >
          {project.name}
        </Link>
      ) : (
        <span className="truncate" data-testid="session-project" title={project.name}>
          {project.name}
        </span>
      )}
    </>
  );
  const notices = (
    <>
      {panel !== "people" && people.availability === "ready" && follow.conflict ? <FollowConflict /> : null}
      <OfflineStatus status={session.status} offlineSince={session.offlineSince} />
      <SessionWaiting session={session} viewerCan={viewerCan} />
      {session.lastError && (session.status === "failed" || session.status === "idle") ? (
        <p
          role="alert"
          className={cn(
            "mt-1 text-destructive text-xs",
            session.lastError !== CODEX_SANDBOX_UNAVAILABLE_MESSAGE && "line-clamp-2",
          )}
        >
          {sessionErrorText(session.lastError, queued)}
        </p>
      ) : null}
    </>
  );

  if (!md)
    return (
      <>
        <PhoneSessionHeader
          session={session}
          title={shownTitle}
          projectName={session.scratch ? "Temporary folder" : project.name}
          details={
            <>
              {origin ? <SessionBackLink origin={origin} /> : null}
              <div className="flex min-w-0 items-center gap-1.5">{place}</div>
              <SessionContext session={session} canViewChanges={showChanges} />
              <OwnerLine {...owner} />
              <SessionAccountChip session={session} className="w-fit max-w-full" />
            </>
          }
          people={people}
          follow={follow}
          usage={usage}
          panel={panel}
          onPanel={onPanel}
          queued={queued}
          changesCount={changesCount}
          showChanges={showChanges}
          hasTimeline={hasTimeline}
          mode={mode}
          onModeChange={onModeChange}
          menu={menu}
          onAction={actions.onSelect}
          viewerId={me}
          canChangeVisibility={canChangeVisibility}
          checkingRights={checkingRights}
          visibilityOpen={visibilityOpen}
          onVisibilityOpenChange={setVisibilityOpen}
        />
        <div className="shrink-0 px-4 pb-1 empty:hidden">{notices}</div>
        {actions.dialogs}
      </>
    );

  const title = (
    <h1
      className="truncate font-medium text-[14.5px] leading-snug tracking-tight"
      tabIndex={-1}
      data-testid="session-title"
      title={shownTitle}
    >
      {shownTitle}
    </h1>
  );

  return (
    <header className="min-w-0 shrink-0 px-[12px] pt-1 pb-2 sm:px-5 md:pt-3" data-testid="session-header">
      {origin ? <SessionBackLink origin={origin} /> : null}
      <div className="flex min-h-[44px] items-center gap-2 md:min-h-9">
        {/* ref-4 breadcrumb: project / session title; below 768 the title has its own line under it. */}
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center md:gap-2.5">
          <span
            className={cn(
              "flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground md:text-[14px]",
              session.scratch ? "shrink-0 max-w-full md:max-w-[80%]" : "md:max-w-[45%]",
            )}
          >
            {place}
          </span>
          <span aria-hidden className="text-muted-foreground/50">
            /
          </span>
          {title}
        </nav>
        <div className="flex min-w-0 items-center gap-[6px] md:shrink-0">
          {session.fullAccess ? <FullAccessBadge /> : null}
          {session.scratch ? null : (
            <VisibilityChip
              session={session}
              viewerId={me}
              canChange={canChangeVisibility}
              checking={checkingRights}
              open={visibilityOpen}
              onOpenChange={setVisibilityOpen}
            />
          )}
          {isParked(session) ? null : (
            <StatusChip status={session.status} className="hidden md:inline-flex" />
          )}
          <div className="flex items-center">
            {panelButton("queue", "Queue", <ListOrdered />, queued)}
            {showChanges ? panelButton("changes", "Changes", <FileDiff />, changesCount) : null}
            {browserOn ? panelButton("browser", "Browser", <Globe />, 0) : null}
          </div>
          <Menu.Root disabled={menuEmpty}>
            <Menu.Trigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Session actions"
                  className="max-md:size-[44px]"
                />
              }
            >
              <MoreHorizontal />
            </Menu.Trigger>
            <DropdownMenuContent align="end">
              {terminal}
              {terminal && menuEntries(menu).length > 0 ? <DropdownMenuSeparator /> : null}
              <SessionMenuItems menu={menu} onSelect={actions.onSelect} />
            </DropdownMenuContent>
          </Menu.Root>
          {actions.dialogs}
        </div>
      </div>
      <div className="flex min-h-[44px] min-w-0 flex-wrap items-center gap-x-2 md:min-h-9 md:flex-nowrap">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div
            className="scrollbar-thin flex min-w-0 items-center gap-3 overflow-x-auto overscroll-x-contain py-0.5 focus-visible:ring-2 focus-visible:ring-inset"
            role="region"
            aria-label="Session details"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the details at high zoom.
            tabIndex={0}
          >
            <SessionContext session={session} canViewChanges={showChanges} />
            <OwnerChip {...owner} />
            <SessionAccountChip session={session} compact className="shrink-0" />
          </div>
        </div>
        <div className="order-last min-w-0 w-full md:order-none md:w-auto md:max-w-[48%]">
          <SessionUsageIndicator
            session={session}
            usage={usage}
            open={panel === "context"}
            onOpen={(trigger) => onPanel("context", trigger)}
          />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <SessionPeopleButton
            people={people}
            wide={wide}
            open={panel === "people"}
            onOpen={(trigger) => onPanel("people", trigger)}
          />
          {panel !== "people" && people.availability === "ready" ? (
            <SessionFollowAction follow={follow} compact />
          ) : null}
        </div>
      </div>
      {notices}
    </header>
  );
}

/** The project's two-letter mark (ref-4 breadcrumb and sidebar). */
function ProjectMark({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-primary/12 font-bold text-[8px] text-primary leading-none tracking-tight"
    >
      {projectInitials(name)}
    </span>
  );
}
