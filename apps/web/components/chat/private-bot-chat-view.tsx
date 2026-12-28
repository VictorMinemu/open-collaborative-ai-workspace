"use client";

import {
  type AgentChatSummary,
  type AgentTurnStoppedEvent,
  type AgentTypingEvent,
  type Attachment,
  BOT_QUEUE_FULL_TEXT,
  EphemeralTypes,
  EventTypes,
  type LearningInput,
  type Message,
  type MessageCreatedEvent,
  type MessageDeletedEvent,
  type MessageUpdatedEvent,
  type OnboardingState,
  type PinUpdatedEvent,
  type ReactionUpdatedEvent,
  type TurnActivityEvent,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { useQueryClient } from "@tanstack/react-query";
import { Bot, Lock, ShieldCheck, UserX } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, type RefObject, useCallback, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { canStopTurn, importPath } from "@/components/agent/model";
import { FogBackground } from "@/components/agent/onboarding/fog-background";
import { InterviewOffer } from "@/components/agent/onboarding/interview-offer";
import { InterviewStrip } from "@/components/agent/onboarding/interview-strip";
import { useTrayFog } from "@/components/agent/onboarding/tray-fog";
import { TurnStopFocus } from "@/components/agent/turn-stop-button";
import { type LiveActivityRow, useLiveActivity } from "@/components/browser/bot-activity";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useToastClearance } from "@/hooks/use-toast-clearance";
import { errorMessage, isApiError } from "@/lib/api";
import { appendContext, askContextBody, canSuggestContext, useContextHandoff } from "@/lib/ask-context-store";
import { askFileRef } from "@/lib/ask-queries";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { useBotQueue } from "@/lib/bot-queue-queries";
import { useBotChatSettings, useUpdateBotChatSettings } from "@/lib/bot-settings-queries";
import { CONTEXT_WAITS } from "@/lib/bot-steer";
import { capabilityKeys } from "@/lib/capability-queries";
import { showChatControls } from "@/lib/chat-model";
import {
  applyMessage,
  applyMessageDeleted,
  applyMessageUpdate,
  applyPinUpdate,
  applyReactionUpdate,
  applyTurnActivity,
  bumpDmLatest,
  chatKeys,
  finishTurnActivity,
  invalidateQuotes,
  markConversationUnread,
  markDmRead,
  postMessage,
  setReadHold,
  useMessages,
  usePins,
} from "@/lib/chat-queries";
import { feedbackChoices } from "@/lib/growth-input";
import { interviewStripFor, useOnboarding } from "@/lib/onboarding-queries";
import { parsePermalink, permalinkPath } from "@/lib/permalink";
import { useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";
import { checkChatIntent } from "@/lib/secret-preflight";
import { toSlashSkills, useCompactCommand, useConversationSkills } from "@/lib/skill-chat-queries";
import { useOpenContext } from "@/lib/use-open-context";
import { cn } from "@/lib/utils";
import { DropZone } from "./attachments/drop-zone";
import { BotQueueLine } from "./bot-queue-line";
import { ChatModelControl } from "./chat-model-control";
import {
  attachmentLimitsHint,
  Composer,
  type ComposerApi,
  type ComposerCommands,
  type MentionCandidate,
} from "./composer";
import { useComposerViewport } from "./composer-viewport";
import { type AskFile, ContextTray, ContextUnreadable } from "./context-tray";
import { EffortChip } from "./effort-chip";
import { JumpToLatest } from "./jump-to-latest";
import { MentionContext } from "./markdown";
import { MessageList, type PendingMessage } from "./message-list";
import { MessageUnavailable } from "./message-unavailable";
import { PinnedSheet } from "./pinned-sheet";
import { quoteFields, useQuoteDraft } from "./quote-preview";
import { SteerConfirm } from "./steer-confirm";
import { agentTyper, type Typer, TypingIndicator, useTypers } from "./typing";
import { useOrgDirectory } from "./use-chat-directory";
import { useCentreOnce, usePermalinkWindow, useWindowPaging } from "./use-permalink-window";
import { useReadCursor } from "./use-read-cursor";
import { useStickToBottom } from "./use-stick-to-bottom";

/**
 * The body of a private chat (07.23 D-02, UI-SPEC § 5.4): extracted from the DM view so the DM route and the Agent
 * section render ONE body, never a fork. It owns the messages (snapshot + `conv:` stream), typing, the live activity
 * rows, the permalink window, the read cursor, mark unread, pins, files and the composer; the surface around it brings
 * its own header (the DM's page header, the Agent band's chat header) and its own intro.
 *
 * `DirectChatBody` is the shared body (every DM kind uses it); `PrivateBotChatView` is that body for a private chat
 * with a bot: a bot DM, or one of a personal agent's chats.
 */

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** What the body knows that the surface's header shows (the notify menu, the pinned button). */
export interface ChatBodyContext {
  lastSeq: number;
  latestMessageId: string | null;
  pinsCount: number;
  openPins: () => void;
  /** Who is typing (07.23-32): an agent's running turn drives the header's "Working… · Stop" (§ 5.3). */
  typers: readonly Typer[];
}

/** Where the body renders: a page column, the right dock or a window (plan 30); it changes gutters and the intro only. */
export type ChatBodyVariant = "page" | "dock" | "window" | "quick";

const GUTTER: Record<ChatBodyVariant, string> = {
  page: "px-4 sm:px-5",
  dock: "px-3",
  window: "px-3 sm:px-4",
  quick: "px-3",
};

/**
 * The slash menu of a private bot chat (07.26 D-11, D-35; 07.27 D-31, D-32): `personalOwner` (with `onImport`) for the
 * owner's chats with a personal agent; `botChat` for every live bot chat, which adds `/compact` and the conversation's
 * skills (the body asks for them, tracks the bot's turn and runs the compaction). `agentName` names the bot in the
 * refusal toast.
 */
export interface ChatCommands {
  onImport?: () => void;
  personalOwner?: boolean;
  botChat?: boolean;
  agentName?: string;
}

/** A turn of this bot runs here: someone sees it typing (07.27 D-32, `/compact` is disabled meanwhile). */
export function botTurnRunning(typers: readonly Typer[], agentId: string): boolean {
  return typers.some((t) => t.kind === "agent" && t.id === agentId);
}

/** The composer note while `/compact` runs (UI-SPEC § 11.4): the composer stays usable. */
export function CompactPendingNote() {
  return (
    <p
      className="flex items-center gap-1.5 px-1 pb-1.5 text-muted-foreground text-xs"
      data-testid="compact-pending"
      role="status"
    >
      <Spinner className="size-3" />
      <span>Compacting the context…</span>
    </p>
  );
}

interface WorkDialogue {
  content: (
    tail: readonly Message[],
    renderChat: (panel: ReactNode) => ReactNode,
    editMessage: (placeholder: string, revision?: string) => void,
  ) => ReactNode;
  busy: boolean;
  send: (text: string) => boolean;
}
export interface DirectChatBodyProps {
  privateBrief?: boolean;
  workDialogue?: WorkDialogue | undefined;
  quickDesktop?: boolean;
  conversationId: string;
  /** The header row above the messages; a function gets what only the body knows. */
  header: ReactNode | ((ctx: ChatBodyContext) => ReactNode);
  variant?: ChatBodyVariant;
  /** Shown at the start of the history (the oldest page is loaded). */
  intro: ReactNode;
  /** The bot of a private bot chat: its replies refresh its usage and what it remembers. */
  agentId?: string | null;
  placeholder: string;
  /** Messages can't be changed (an archived DM, a turned-off bot, a deactivated person). */
  readOnly: boolean;
  /** Replaces the composer (the bot is off, the person left). */
  inactiveLine?: ReactNode;
  /** A line above the composer (an archived agent chat, the interview's strip). */
  composerNote?: ReactNode;
  /**
   * Phase 33 D-01 (UI-SPEC § 3): the interview's subtle fog behind the tray (strip, notes, composer), only while this
   * chat's interview runs; it fades out over 600 ms when it stops. Absent everywhere else.
   */
  trayFog?: boolean;
  /**
   * The composer's handle when the surface needs it too (the interview strips focus the composer after their act); the
   * body keeps its own otherwise.
   */
  composerApiRef?: RefObject<ComposerApi | null>;
  /** The slash commands of private bot chats (07.26 D-11, D-35; 07.27 D-31, D-32); absent everywhere else. */
  commands?: ChatCommands;
  canAttach: boolean;
  dropLabel: string;
  candidates?: MentionCandidate[];
  mentions?: boolean;
  /** The pinned sheet's conversation name. */
  pinsName: string;
  /** A message's permalink (default: the DM route's). */
  linkFor?: (m: Message) => string;
  /** Moves the read cursor (default: the sidebar row's `markConversationRead`). */
  markRead?: (seq: number) => void;
  /** Shown when the conversation is gone or no longer readable (never says which, T-04-03-01). */
  unavailable: ReactNode;
  /** The stream was revoked (access lost): refresh what lists this conversation. */
  onLost?: () => void;
  autoFocus?: boolean;
  /** Attributes of the outer element (`data-testid`, `data-*`). */
  rootProps?: Record<`data-${string}`, string | undefined>;
  /**
   * The surface's header carries Stop (the Agent section, the dock, the window: `ctx.typers`), so the typing line and
   * the live rows offer none (one Stop per surface, UI-SPEC § 5.3). Otherwise the person who started a turn stops it
   * from there (§ 8).
   */
  stopInHeader?: boolean;
}

/**
 * The message scroll is a named region keyboard users can reach, as the thread panel's (axe
 * scrollable-region-focusable): on a touch screen a chat of plain messages has nothing focusable inside it (07.24-40).
 */
export const DM_SCROLL_A11Y = { role: "region", "aria-label": "Messages", tabIndex: 0 } as const;

export function DirectChatBody({
  privateBrief = false,
  workDialogue,
  quickDesktop,
  conversationId,
  header,
  variant = "page",
  intro,
  agentId,
  placeholder,
  readOnly,
  inactiveLine,
  composerNote,
  trayFog,
  composerApiRef,
  commands,
  canAttach,
  dropLabel,
  candidates,
  mentions = false,
  pinsName,
  linkFor: linkForProp,
  markRead,
  unavailable,
  onLost,
  autoFocus = true,
  rootProps,
  stopInHeader = false,
}: DirectChatBodyProps) {
  const qc = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // A permalink (CHAT-14): private chats are flat, so `m` is always a top-level message.
  const { messageId: permalinkId } = parsePermalink(searchParams);
  const meQ = useMe({ enabled: false });
  const me = useMemo(
    () => ({ id: meQ.data?.user.id ?? "", name: meQ.data?.user.name ?? "You" }),
    [meQ.data?.user.id, meQ.data?.user.name],
  );

  const viewport = useComposerViewport();
  const trayRef = useRef<HTMLDivElement>(null);
  useToastClearance(trayRef);
  const fog = useTrayFog(trayFog === true);
  const ownComposerApi = useRef<ComposerApi | null>(null);
  const composerApi = composerApiRef ?? ownComposerApi;
  const filesConfig = useAttachmentsConfig();
  const directory = useOrgDirectory();
  // @handles render as chips here too (04-02 open item), from the same org directory as channels.
  const mentionCtx = useMemo(
    () => ({
      handles: directory.handles,
      myHandle: directory.entries.find((e) => e.kind === "user" && e.id === me.id)?.handle ?? null,
    }),
    [directory, me.id],
  );
  const [lost, setLost] = useState(false);
  const [editingDraft, setEditingDraft] = useState<{ id: string; placeholder: string } | null>(null);
  const messages = useMessages(conversationId, !lost);
  const pins = usePins(conversationId, !lost);
  const [pinsOpen, setPinsOpen] = useState(false);
  const { typers, touch, clear, stopTurn } = useTypers();
  const queueAnchor = useRef<HTMLButtonElement>(null);
  const queueAlertId = useId();
  const queueEnabled = !!agentId && !readOnly && !lost;
  const queue = useBotQueue(
    conversationId,
    me.id,
    queueEnabled,
    !!agentId && botTurnRunning(typers, agentId),
  );
  const { afterPost, setFull } = queue;
  const contextEnabled = queueEnabled && canSuggestContext(!!commands?.personalOwner, variant);
  const { attached, setAttached } = useContextHandoff(
    conversationId,
    contextEnabled && variant === "dock",
    composerApi,
    variant === "dock",
  );
  const [attachedFile, setFile] = useState<AskFile | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const contextAlertId = useId();
  const { suggestion, file } = useOpenContext(contextEnabled, conversationId, agentId);
  const tray = contextEnabled ? (
    <ContextTray
      suggestion={suggestion}
      unavailable={unreadable}
      attached={attached}
      attach={(next) => {
        setAttached((prev) => appendContext(prev, [next]));
        composerApi.current?.focus();
      }}
      remove={(index) => {
        setAttached((prev) => prev.filter((_, i) => i !== index));
        if (attached.length <= 1 && !attachedFile) setUnreadable(false);
        composerApi.current?.focus();
      }}
      file={attachedFile}
      removeFile={() => {
        setFile(null);
        if (attached.length === 0) setUnreadable(false);
        composerApi.current?.focus();
      }}
      attachFile={
        file
          ? () => {
              void askFileRef(file, qc).then(
                (ref) => {
                  setFile({ ref, name: file.name });
                  composerApi.current?.focus();
                },
                (err) => toast.error(errorMessage(err)),
              );
            }
          : undefined
      }
    />
  ) : null;
  const settings = useBotChatSettings(conversationId, queueEnabled && variant !== "quick");
  const updateSettings = useUpdateBotChatSettings(conversationId, queue.view?.runningEventId ?? null);
  const controls = showChatControls(settings) ? (
    <>
      <ChatModelControl
        dock={variant === "dock"}
        view={settings}
        agentName={commands?.agentName ?? pinsName}
        {...updateSettings}
      />
      <EffortChip
        dock={variant === "dock"}
        view={settings}
        agentName={commands?.agentName ?? pinsName}
        save={updateSettings.save}
        saving={updateSettings.saving}
      />
    </>
  ) : null;
  const [pending, setPending] = useState<PendingMessage[]>([]);

  // 07.27 (D-31, D-32): the `/` menu's skills (asked once, the first time a slash word is typed) and `/compact`.
  const botChat = commands?.botChat === true;
  const [skillsWanted, setSkillsWanted] = useState<string | null>(null);
  const skillsQ = useConversationSkills(conversationId, {
    enabled: botChat && skillsWanted === conversationId,
  });
  const compacting = useCompactCommand(conversationId, commands?.agentName ?? "this agent");
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  const markReadNow = useCallback(
    (seq: number) => (markReadRef.current ? markReadRef.current(seq) : markDmRead(qc, conversationId, seq)),
    [qc, conversationId],
  );

  // ---------------------------------------------------------------- permalink window (CHAT-14)
  const win = usePermalinkWindow({
    convId: conversationId,
    tail: messages.data,
    permalinkId,
    linkedTop: permalinkId,
  });
  const { detached, shown } = win;
  // 07.8-20: what the bot is doing in its sandbox or browser right now (the live label under the last message).
  const live = useLiveActivity(conversationId, null, messages.data?.messages ?? []);

  // ---------------------------------------------------------------- realtime
  const onFrame = (frame: TopicFrame) => {
    if (frame.op === "eph") {
      // 07.8-20 (R2): a bot turn's sandbox and browser activity while it runs (readers of this conversation only).
      if (frame.type === EphemeralTypes.turnActivity) {
        applyTurnActivity(qc, frame.data as TurnActivityEvent);
        return;
      }
      if (frame.type === EphemeralTypes.agentTyping) {
        // Private chats are flat: the typer is at the conversation level whatever the frame says.
        touch({ ...agentTyper(frame.data as AgentTypingEvent), threadRootId: null });
        return;
      }
      // 07.23 D-09: a stopped turn's typing and live activity go at once, for every reader.
      if (frame.type === EphemeralTypes.agentTurnStopped) {
        const d = frame.data as AgentTurnStoppedEvent;
        stopTurn(d.eventId);
        finishTurnActivity(qc, conversationId, d.eventId);
      }
      return;
    }
    if (frame.type === EventTypes.messageUpdated) {
      applyMessageUpdate(qc, (frame.data as MessageUpdatedEvent).message);
      return;
    }
    if (frame.type === EventTypes.messageDeleted) {
      applyMessageDeleted(qc, frame.data as MessageDeletedEvent);
      return;
    }
    if (frame.type === EventTypes.pinUpdated) {
      applyPinUpdate(qc, frame.data as PinUpdatedEvent);
      return;
    }
    if (frame.type === EventTypes.reactionUpdated) {
      applyReactionUpdate(qc, frame.data as ReactionUpdatedEvent, me.id);
      return;
    }
    if (frame.type !== EventTypes.messageCreated) return;
    const { message } = frame.data as MessageCreatedEvent;
    applyMessage(qc, message);
    if (message.systemEvent === "context_compacted") compacting.onDivider(message.conversationId);
    if (message.authorKind !== "system") clear(message.authorKind, message.authorId);
    if (message.authorKind === "agent" && agentId && message.authorId === agentId) {
      // The event is shared. Only a fresh, per-reader page can decorate a reply with the turn's chosen model.
      void qc.invalidateQueries({ queryKey: chatKeys.messages(conversationId) });
      // A bot reply is one more turn today (the usage chip), and may come after the bot saved a note.
      void qc.invalidateQueries({ queryKey: capabilityKeys.bot(agentId) });
      void qc.invalidateQueries({ queryKey: capabilityKeys.memories(agentId) });
    }
    if (!message.threadId) {
      bumpDmLatest(qc, conversationId, message.seq, message.createdAt, message.body);
      // Reading old history (a detached window) never reads the live end (CHAT-09).
      if (!detached && document.visibilityState === "visible") markReadNow(message.seq);
    }
  };
  useTopic(
    messages.data && !lost ? `conv:${conversationId}` : null,
    onFrame,
    messages.data?.lastSeq,
    () => {
      invalidateQuotes(qc, conversationId);
      void qc.invalidateQueries({ queryKey: chatKeys.messages(conversationId) });
    },
    {
      onRevoked: () => {
        invalidateQuotes(qc, conversationId, undefined, true);
        setLost(true);
        void qc.invalidateQueries({ queryKey: chatKeys.dms });
        qc.removeQueries({ queryKey: chatKeys.messages(conversationId) });
        onLost?.();
      },
    },
  );

  // ---------------------------------------------------------------- sending
  const scroll = useStickToBottom(
    `${detached ? "window" : "tail"}:${shown?.messages.length ?? 0}:${pending.length}:${typers.length}`,
    conversationId,
    detached,
  );

  // ---------------------------------------------------------------- read cursor (CHAT-09)
  const lastSeq = messages.data?.messages.at(-1)?.seq ?? 0;
  const reading = useReadCursor({
    convId: conversationId,
    tailLastSeq: lastSeq,
    windowLastSeq: detached ? (shown?.messages.at(-1)?.seq ?? null) : null,
    scrollRef: scroll.ref,
    ...(markRead ? { markRead } : {}),
  });
  const markUnreadFrom = useCallback(
    (m: Message) =>
      void markConversationUnread(qc, conversationId, m.id).catch((err) => toast.error(errorMessage(err))),
    [qc, conversationId],
  );
  // A deleted target hidden by P-05 lands on its nearest visible neighbour, without a highlight.
  const [fallback, setFallback] = useState<{ link: string; target: string | null } | null>(null);
  const onAnchorHidden = useCallback(
    (neighbourId: string | null) => {
      if (!permalinkId) return;
      toast("This message was deleted");
      setFallback({ link: permalinkId, target: neighbourId });
    },
    [permalinkId],
  );
  const fallbackTarget = fallback && fallback.link === permalinkId ? fallback.target : null;
  useCentreOnce(scroll, permalinkId, fallbackTarget ?? win.centreTarget);

  const { release } = win;
  const jumpToLatest = useCallback(() => {
    release();
    scroll.scrollToBottom();
    router.replace(pathname, { scroll: false });
  }, [release, scroll, router, pathname]);

  const defaultLinkFor = useCallback(
    (m: Message) => permalinkPath({ id: conversationId, kind: "dm" }, m.id),
    [conversationId],
  );
  const linkFor = linkForProp ?? defaultLinkFor;

  const quote = useQuoteDraft(me.id, conversationId, null, composerApi, linkFor, !readOnly && !lost);
  const deliver = useCallback(
    async (p: PendingMessage, shortcut: typeof queue.shortcut = null) => {
      try {
        const msg = await postMessage(conversationId, {
          body: p.body,
          ...(p.learningInput ? { learningInput: p.learningInput } : {}),
          ...quoteFields(p.quotedMessageId),
          clientMessageId: p.clientMessageId,
          ...askContextBody(p.attachedContext ?? []),
          ...(p.attachedFile ? { fileRef: p.attachedFile.ref } : {}),
          ...(p.attachments?.length ? { attachmentIds: p.attachments.map((a) => a.id) } : {}),
        });
        applyMessage(qc, msg);
        afterPost(msg.id, shortcut, !!(p.attachments?.length || p.attachedContext?.length || p.attachedFile));
        setPending((prev) => prev.filter((x) => x.clientMessageId !== p.clientMessageId));
        // Sending ends a "marked unread" hold: the member is reading here (CHAT-09).
        setReadHold(conversationId, null);
        markReadNow(msg.seq);
      } catch (err) {
        if (
          p.restoreQuote &&
          isApiError(err) &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 429
        ) {
          if (p.attachedContext) setAttached((prev) => appendContext(p.attachedContext ?? [], prev));
          if (p.attachedFile) setFile(p.attachedFile);
          if (err.code === "queue_full") setFull(true);
          if (err.code === "context_unreadable" || err.code === "file_not_found") setUnreadable(true);
          p.restoreQuote();
          setPending((prev) => prev.filter((x) => x.clientMessageId !== p.clientMessageId));
          toast.error("Your reply was not sent. Check the original message or remove the quote.");
          return;
        }
        if (
          isApiError(err) &&
          (err.code === "queue_full" || err.code === "context_unreadable" || err.code === "file_not_found")
        ) {
          // The refusal may mean a linked source on an older message is no longer readable.
          // Refresh the visible tail and any open permalink without dropping the unsent draft.
          if (err.code === "context_unreadable")
            void qc.invalidateQueries({ queryKey: chatKeys.messages(conversationId) });
          setFull(err.code === "queue_full");
          setUnreadable(err.code !== "queue_full");
          if (p.attachedContext) setAttached((prev) => appendContext(p.attachedContext ?? [], prev));
          if (p.attachedFile) setFile(p.attachedFile);
          setPending((prev) => prev.filter((x) => x.clientMessageId !== p.clientMessageId));
          if (p.body) composerApi.current?.restoreDraft?.(p.body);
          for (const file of p.attachments ?? []) composerApi.current?.addServerAttachment(file);
          return;
        }
        setPending((prev) =>
          prev.map((x) => (x.clientMessageId === p.clientMessageId ? { ...x, failed: true } : x)),
        );
        toast.error(errorMessage(err));
      }
    },
    [conversationId, qc, markReadNow, afterPost, setFull, composerApi, setAttached],
  );

  const send = useCallback(
    (
      body: string,
      attachments: Attachment[] = [],
      learningInput: LearningInput = { kind: "excluded" },
      shortcut: typeof queue.shortcut = null,
    ) => {
      if (!checkChatIntent(body)) return;
      const submission = quote.take(body, attachments);
      const p: PendingMessage = {
        clientMessageId: newId(),
        ...submission,
        learningInput:
          submission.quotedMessageId || (contextEnabled && (attached.length || attachedFile))
            ? { kind: "excluded" }
            : learningInput,
        body,
        threadRootId: null,
        failed: false,
        createdAt: new Date().toISOString(),
        ...(attachments.length ? { attachments } : {}),
        ...(contextEnabled && attached.length ? { attachedContext: attached } : {}),
        ...(contextEnabled && attachedFile ? { attachedFile } : {}),
      };
      setAttached([]);
      setFile(null);
      setUnreadable(false);
      // Posting from old history returns to the live tail, where the message appears.
      if (detached) jumpToLatest();
      scroll.scrollToBottom();
      setPending((prev) => [...prev, p]);
      void deliver(p, shortcut);
    },
    [
      contextEnabled,
      attached,
      attachedFile,
      setAttached,
      deliver,
      scroll,
      detached,
      jumpToLatest,
      quote.take,
    ],
  );

  const retry = useCallback(
    (p: PendingMessage) => {
      if (!checkChatIntent(p.body)) return;
      setPending((prev) =>
        prev.map((x) => (x.clientMessageId === p.clientMessageId ? { ...x, failed: false } : x)),
      );
      void deliver({ ...p, failed: false });
    },
    [deliver],
  );

  // ---------------------------------------------------------------- older / newer pages
  const { onScroll, loadingOlder, loadingNewer } = useWindowPaging({
    convId: conversationId,
    scroll,
    shown,
    windowId: win.windowId,
    detached,
  });

  // ---------------------------------------------------------------- render
  if (lost || win.unavailable) {
    // A permalink never says whether the conversation exists (T-04-03-01).
    if (permalinkId && !lost) return <MessageUnavailable />;
    return <>{unavailable}</>;
  }

  const canDrop = canAttach && filesConfig.data?.enabled === true;
  // § 8: in a private chat only the person who started the turn stops it here (the server decides again).
  // Only a rendered activity row can replace typing or take over its Stop button.
  const liveRows = detached || messages.isPending || messages.isError || win.loading || win.error ? [] : live;
  const liveStop = stopInHeader ? undefined : (row: LiveActivityRow) => canStopTurn(row, { meId: me.id });
  const typingStop = stopInHeader
    ? undefined
    : {
        conversationId,
        threadRootId: null,
        canStop: (t: Typer) => canStopTurn(t, { meId: me.id }),
        onLiveRow: new Set(liveRows.map((r) => r.eventId)),
      };
  const ctx: ChatBodyContext = {
    lastSeq,
    latestMessageId: messages.data?.messages.at(-1)?.id ?? null,
    pinsCount: pins.data?.pins.length ?? 0,
    openPins: () => setPinsOpen(true),
    typers,
  };
  const inset = cn(agentId && "mx-auto w-full max-w-3xl", GUTTER[variant]);
  const composerCommands: ComposerCommands | undefined = commands
    ? {
        ...(commands.onImport ? { onImport: commands.onImport } : {}),
        personalOwner: commands.personalOwner ?? true,
        ...(botChat
          ? {
              botChat: true,
              turnRunning: !!agentId && botTurnRunning(typers, agentId),
              skills: toSlashSkills(skillsQ.data),
              onMenuOpen: () => setSkillsWanted(conversationId),
              onCompact: compacting.compact,
            }
          : {}),
      }
    : undefined;

  const renderChat = (panel: ReactNode) => (
    <MentionContext.Provider value={mentionCtx}>
      {/* min-h-0: inside a column (the Agent section's chat column from 768) a chat taller than the screen scrolls in
          its list instead of growing the column and pushing the composer below the fold. */}
      <div ref={viewport} className="flex min-h-0 min-w-0 flex-1 pb-[var(--chat-inset,0px)]" {...rootProps}>
        <div className="flex min-w-0 flex-1 flex-col">
          <TurnStopFocus value={composerApi}>
            {typeof header === "function" ? header(ctx) : header}
          </TurnStopFocus>
          <PinnedSheet
            conversation={{ id: conversationId, kind: "dm", name: pinsName }}
            open={pinsOpen}
            onOpenChange={setPinsOpen}
          />

          <DropZone
            conversationLabel={dropLabel}
            enabled={canDrop}
            hint={attachmentLimitsHint(filesConfig.data)}
            onFiles={(files) => composerApi.current?.addFiles(files)}
          >
            <div className="relative flex min-h-0 flex-1 flex-col">
              <div
                ref={scroll.ref}
                onScroll={onScroll}
                {...(variant === "quick"
                  ? { role: "log", "aria-label": "Answer", tabIndex: 0 }
                  : DM_SCROLL_A11Y)}
                className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
                data-testid={variant === "quick" ? "quick-chat-answer" : "dm-scroll"}
                data-detached={detached ? "true" : undefined}
              >
                {messages.isPending || win.loading ? (
                  <div className="flex flex-1 items-end justify-center pb-8 text-muted-foreground">
                    <Spinner />
                  </div>
                ) : messages.isError || win.error ? (
                  <EmptyState
                    icon={isApiError(messages.error, 404) ? Lock : Bot}
                    title="Couldn't load messages"
                    description={errorMessage(messages.error ?? win.error)}
                  >
                    <Button
                      variant="outline"
                      onClick={() => (messages.isError ? void messages.refetch() : win.retry())}
                    >
                      Try again
                    </Button>
                  </EmptyState>
                ) : (
                  <div className="mt-auto">
                    {loadingOlder ? (
                      <div className="flex justify-center py-3 text-muted-foreground">
                        <Spinner />
                      </div>
                    ) : null}
                    <MessageList
                      messages={shown?.messages ?? []}
                      pending={detached ? [] : pending}
                      me={me}
                      typers={typers}
                      onRetry={retry}
                      showThreadSummary={false}
                      privateAgent={!!agentId}
                      privateBrief={privateBrief}
                      widgetAgentId={workDialogue && !privateBrief ? agentId : undefined}
                      quick={variant === "quick"}
                      intro={shown && shown.nextBefore === null ? intro : null}
                      readOnly={readOnly}
                      anchorId={permalinkId}
                      linkFor={linkFor}
                      onQuote={quote.choose}
                      onAnchorHidden={onAnchorHidden}
                      canUnpinAny
                      dividerAfterSeq={reading.dividerAfterSeq}
                      onMarkUnread={markUnreadFrom}
                      live={liveRows}
                      {...(agentId
                        ? { queue, onResend: (body: string) => composerApi.current?.restoreDraft?.(body) }
                        : {})}
                      {...(liveStop ? { liveStop } : {})}
                    />
                    {loadingNewer ? (
                      <div className="flex justify-center py-3 text-muted-foreground">
                        <Spinner />
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
              {detached ? <JumpToLatest newCount={win.newCount} onJump={jumpToLatest} /> : null}
            </div>

            <TypingIndicator
              typers={typers}
              {...(agentId ? { privateChat: { inset, live: liveRows } } : {})}
              {...(typingStop ? { stop: typingStop } : {})}
            />
            <div
              ref={trayRef}
              data-chat-tray=""
              className={cn(
                "min-w-0 shrink-0 pb-[max(env(safe-area-inset-bottom),12px)] max-h-[var(--chat-tray,none)] [overflow-y:var(--chat-overflow,visible)]",
                inset,
                // The fog's own stacking context keeps it behind the tray's content. z-30 is the level the in-tray
                // mention and slash menus had (above Jump to latest's z-20); the drop overlay (z-30, later) still wins.
                fog !== "off" && "relative isolate z-30",
              )}
            >
              {fog !== "off" ? (
                <FogBackground
                  variant="subtle"
                  leaving={fog === "leaving"}
                  className="absolute inset-0 -z-10"
                />
              ) : null}
              {inactiveLine ? (
                inactiveLine
              ) : (
                <>
                  {composerNote}
                  {panel}
                  {compacting.pending ? <CompactPendingNote /> : null}
                  {queueEnabled ? (
                    <BotQueueLine
                      count={queue.count}
                      show={() => {
                        if (detached) jumpToLatest();
                        requestAnimationFrame(() =>
                          scroll.ref.current
                            ?.querySelector<HTMLElement>(`[data-message-id="${queue.first}"]`)
                            ?.scrollIntoView({ block: "center" }),
                        );
                      }}
                    />
                  ) : null}
                  <Composer
                    privateAgent={!!agentId}
                    quoteDraft={quote.draft}
                    placeholder={
                      editingDraft && editingDraft.id === ctx.latestMessageId
                        ? editingDraft.placeholder
                        : placeholder
                    }
                    candidates={candidates ?? []}
                    mentions={mentions}
                    conversationId={conversationId}
                    attachments={canAttach}
                    apiRef={composerApi}
                    controls={controls}
                    {...(variant === "quick"
                      ? { quick: quickDesktop ? ("desktop" as const) : ("browser" as const) }
                      : {})}
                    contextTray={tray}
                    senderId={me.id}
                    feedbackChoices={
                      composerCommands?.personalOwner &&
                      !(contextEnabled && (attached.length || attachedFile))
                        ? feedbackChoices(messages.data?.messages ?? [], me.id, conversationId)
                        : []
                    }
                    disabled={!!workDialogue?.busy}
                    onSend={(body, _ids, files, marker) => {
                      // A queue update can arrive between a proposal and "cancel". Resolve plain
                      // local replies first so they cannot leak into the running agent turn.
                      // Quotes, explicit feedback, attachments and steering keep their original path.
                      if (
                        !files.length &&
                        !attached.length &&
                        !attachedFile &&
                        !quote.draft &&
                        !(marker.kind === "typed" && marker.feedback) &&
                        workDialogue?.send(body)
                      )
                        return;
                      send(body, files, marker);
                    }}
                    {...(queueEnabled
                      ? {
                          mode: queue.mode,
                          steerKey: queue.shortcut,
                          queueAnchor,
                          errorId: queue.full ? queueAlertId : unreadable ? contextAlertId : undefined,
                          ...(queue.shortcut
                            ? {
                                onSteerKey: (
                                  body: string,
                                  _ids: string[],
                                  files: Attachment[],
                                  marker: LearningInput,
                                ) => send(body, files, marker, queue.shortcut),
                              }
                            : {}),
                        }
                      : {})}
                    {...(composerCommands ? { commands: composerCommands } : {})}
                    autoFocus={autoFocus}
                    footer={
                      queueEnabled ? null : (
                        <p className="mt-1.5 hidden px-1 text-[11px] text-muted-foreground md:block">
                          <kbd className="font-sans font-medium">Enter</kbd> to send ·{" "}
                          <kbd className="font-sans font-medium">Shift + Enter</kbd> for a new line
                        </p>
                      )
                    }
                  />
                  {queueEnabled ? (
                    <SteerConfirm
                      trigger={null}
                      anchor={queueAnchor}
                      requested={queue.confirm !== null}
                      close={() => queue.setConfirm(null)}
                      steer={() => {
                        if (queue.confirm) void queue.act(queue.confirm, "steer");
                      }}
                      finalFocus={() => {
                        composerApi.current?.focus();
                        return null;
                      }}
                    />
                  ) : null}
                  {contextEnabled && unreadable ? <ContextUnreadable id={contextAlertId} /> : null}
                  {queueEnabled && queue.full ? (
                    <p
                      role="alert"
                      id={queueAlertId}
                      className="mt-1 text-[12px] text-destructive"
                      data-testid="bot-queue-full"
                    >
                      {BOT_QUEUE_FULL_TEXT}
                    </p>
                  ) : null}
                  {queueEnabled && queue.note ? (
                    <p
                      role="status"
                      className={
                        queue.note === CONTEXT_WAITS ? "mt-1 text-[12px] text-muted-foreground" : "sr-only"
                      }
                    >
                      {queue.note}
                    </p>
                  ) : null}
                </>
              )}
            </div>
          </DropZone>
        </div>
      </div>
    </MentionContext.Provider>
  );
  if (!workDialogue || inactiveLine) return renderChat(null);
  const tail =
    !detached &&
    !readOnly &&
    !privateBrief &&
    !messages.isError &&
    !pending.length &&
    !queue.count &&
    !queue.view?.runningEventId
      ? (messages.data?.messages ?? [])
      : [];
  return workDialogue.content(tail, renderChat, (placeholder, revision) => {
    if (!ctx.latestMessageId) return;
    setEditingDraft({ id: ctx.latestMessageId, placeholder });
    // Append the visible revision to any existing instructions. Only the user submits them.
    if (revision) composerApi.current?.restoreDraft?.(revision);
    composerApi.current?.focus();
  });
}

/** The read-only line that replaces the composer when the other side can't answer any more. */
export function InactiveLine({ kind, children }: { kind: "agent" | "user"; children: ReactNode }) {
  return (
    <div
      className="flex items-center gap-3 rounded-xl border bg-muted/40 px-4 py-3 text-muted-foreground text-sm"
      data-testid="dm-readonly"
    >
      {kind === "agent" ? <Bot className="size-4 shrink-0" /> : <UserX className="size-4 shrink-0" />}
      <span>{children}</span>
    </div>
  );
}

/** The bot fields a private bot chat needs (a bot DM's counterpart, or a personal agent). */
export interface PrivateBot {
  id: string;
  name: string;
  avatarUrl: string | null;
  status: string;
  /** A team bot's private chat reads "private chat", a personal bot's "personal bot". */
  scope?: "personal" | "team";
}

/** Direct messages and private agent chats share the same quiet privacy line. */
function AgentChatIntro({
  chat,
  variant,
}: {
  chat: AgentChatSummary | null | undefined;
  variant: ChatBodyVariant;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-center gap-x-2 gap-y-1 pt-5 pb-1 text-muted-foreground text-xs wrap-anywhere",
        GUTTER[variant],
      )}
      data-testid={!chat || (chat.isFirstChat && variant !== "dock") ? "dm-intro" : "agent-chat-intro"}
      data-compact={variant === "dock" || undefined}
    >
      {chat?.openedByAgent ? <span>Your assistant opened this chat.</span> : null}
      <span className="inline-flex items-center gap-1.5">
        <ShieldCheck className="size-3.5 shrink-0" aria-hidden />
        {chat
          ? "Only you can read this chat."
          : "Nobody else can read this conversation — not other members, not admins."}
      </span>
    </div>
  );
}

/**
 * Whether the composer takes the focus when it mounts (07.26-31, UI-SPEC § 1.2). After a successful act of the interview
 * strip (`settled`) it always does: when the offer leaves, the Agent section's work dialogue wraps the chat and mounts a
 * new composer, so focusing the old one is lost where the chat does not autofocus (phones). Before any act the chat's own
 * choice (`autoFocus`) stands.
 */
export function composerAutoFocus(autoFocus: boolean | undefined, settled: boolean): boolean | undefined {
  return settled ? true : autoFocus;
}

/** The owner's interview with a personal agent, as the chat around the composer needs it (07.26 D-01, D-60). */
export interface ChatOnboarding {
  /** `GET /agents/:id/onboarding`: null for no row the viewer may see (404), undefined while it loads or failed. */
  state: OnboardingState | null | undefined;
  /** The conversation this chat is (the running strip shows only in the one the row names). */
  conversationId: string;
  /** After a successful act of the strip (the composer takes the focus, UI-SPEC § 1.2). */
  onSettled?: () => void;
}

/**
 * What a private bot chat says around its messages (UI-SPEC § 1.3, § 5.4): the intro, the composer's placeholder, the
 * line that replaces the composer when the bot is off, the archived note and whether files and edits are allowed.
 * Without `chat` (the DM route) everything is as it was before the Agent section.
 *
 * 07.26 (D-01, D-11, D-35, D-60; UI-SPEC § 1.1–1.3, § 3): with `onboarding`, the interview's offer or running strip goes
 * in the composer's note slot (after the archived note when both apply), never in the intro; only for a personal agent
 * that is on, in a DM the system has not archived. `commands` says whether the composer offers `/profile` and `/import`
 * (the same agents: a personal agent's chats are only ever its owner's); `botChat` whether it offers `/compact` and the
 * conversation's skills (07.27).
 */
export function privateBotChatParts({
  bot,
  chat,
  variant = "page",
  archived = false,
  onboarding,
}: {
  bot: PrivateBot;
  chat?: AgentChatSummary | null | undefined;
  variant?: ChatBodyVariant;
  /** The DM was archived by the system (a bot switched off by an admin): history only. */
  archived?: boolean;
  onboarding?: ChatOnboarding | undefined;
}): {
  intro: ReactNode;
  placeholder: string;
  readOnly: boolean;
  inactiveLine: ReactNode;
  composerNote: ReactNode;
  /** Phase 33 D-01 (UI-SPEC § 3): the subtle fog in the tray, exactly while the running strip shows in this chat. */
  trayFog: boolean;
  canAttach: boolean;
  commands: boolean;
  botChat: boolean;
} {
  const off = bot.status === "disabled";
  const inSection = !!chat;
  const ownAgent = bot.scope === "personal" && !off && !archived;
  const strip =
    ownAgent && onboarding
      ? interviewStripFor(onboarding.state, {
          conversationId: onboarding.conversationId,
          // The DM route is the agent's first chat (R6).
          firstChat: !chat || chat.isFirstChat,
        })
      : null;
  const archivedNote = chat?.archived ? (
    <p className="px-1 pb-1.5 text-muted-foreground text-xs" data-testid="agent-chat-archived-note">
      This chat is archived. Sending a message brings it back to your list.
    </p>
  ) : null;
  const stripNode = strip ? (
    <div className="pb-2">
      {strip === "offer" ? (
        <InterviewOffer agentId={bot.id} onSettled={onboarding?.onSettled} />
      ) : (
        <InterviewStrip agentId={bot.id} onSettled={onboarding?.onSettled} />
      )}
    </div>
  ) : null;
  const intro = <AgentChatIntro chat={chat} variant={variant} />;
  return {
    intro,
    placeholder: "Write a message",
    readOnly: archived || off,
    inactiveLine: off ? (
      <InactiveLine kind="agent">
        {inSection
          ? `This assistant is turned off. Its chats stay readable here.`
          : `This assistant is turned off. Its history stays readable here.`}
      </InactiveLine>
    ) : null,
    // The owner's archive only hides the chat from the list: sending brings it back (D-05), so the composer stays.
    composerNote:
      archivedNote && stripNode ? (
        <>
          {archivedNote}
          {stripNode}
        </>
      ) : (
        (archivedNote ?? stripNode)
      ),
    trayFog: strip === "running",
    // Since 07.15 bots read attachments through the Agent Channel API (ADR-0037), with the same limits and upload
    // path as a person DM (CHAT-12, P-10).
    canAttach: !off && !archived,
    commands: ownAgent,
    // 07.27 (D-32): `/compact` and the skills in every live bot chat (the owner's agents, team bot DMs); the server
    // decides who may compact (`compact_not_allowed`) and which skills it lists.
    botChat: !off && !archived,
  };
}

export interface PrivateBotChatViewProps {
  workDialogue?: WorkDialogue;
  conversationId: string;
  bot: PrivateBot;
  header: DirectChatBodyProps["header"];
  variant?: ChatBodyVariant;
  /**
   * The agent chat's row when rendered in the Agent section (absent on the DM route): picks the intro, the archived
   * note and the section's wording.
   */
  chat?: AgentChatSummary | null;
  /** The DM was archived (a bot switched off by an admin): history only. */
  archived?: boolean;
  linkFor?: (m: Message) => string;
  markRead?: (seq: number) => void;
  unavailable: ReactNode;
  onLost?: () => void;
  autoFocus?: boolean;
  rootProps?: DirectChatBodyProps["rootProps"];
}

/**
 * A private chat with a bot (D-02, UI-SPEC § 5.4): the bot answers every message without an @mention and only the
 * person can read it. The DM route renders it with its page header; the Agent section with the agent chat header.
 */
export function PrivateBotChatView({
  workDialogue,
  conversationId,
  bot,
  header,
  variant = "page",
  chat,
  archived = false,
  linkFor,
  markRead,
  unavailable,
  onLost,
  autoFocus,
  rootProps,
}: PrivateBotChatViewProps) {
  const router = useRouter();
  const composerApi = useRef<ComposerApi | null>(null);
  // Team bots never ask (and a turned-off agent or a system-archived DM shows no strip): no request for them. The API
  // answers 404 to anyone but the owner, read as no strip.
  const asks = bot.scope === "personal" && bot.status !== "disabled" && !archived;
  const onboardingQ = useOnboarding(bot.id, { enabled: asks });
  const [settled, setSettled] = useState(false);
  const parts = privateBotChatParts({
    bot,
    chat,
    variant,
    archived,
    onboarding: {
      state: onboardingQ.data,
      conversationId,
      onSettled: () => {
        setSettled(true);
        composerApi.current?.focus();
      },
    },
  });
  const focusOnMount = composerAutoFocus(autoFocus, settled);
  const inSection = !!chat;
  return (
    <DirectChatBody
      conversationId={conversationId}
      header={header}
      variant={variant}
      intro={parts.intro}
      privateBrief={chat?.privateBrief === true}
      agentId={bot.id}
      placeholder={parts.placeholder}
      readOnly={parts.readOnly}
      inactiveLine={parts.inactiveLine}
      workDialogue={asks && inSection && !parts.composerNote ? workDialogue : undefined}
      composerNote={parts.composerNote}
      trayFog={parts.trayFog}
      composerApiRef={composerApi}
      {...(parts.commands || parts.botChat
        ? {
            commands: {
              personalOwner: parts.commands,
              botChat: parts.botChat,
              agentName: bot.name,
              ...(parts.commands ? { onImport: () => router.push(importPath(bot.id)) } : {}),
            },
          }
        : {})}
      canAttach={parts.canAttach}
      dropLabel={`your conversation with ${bot.name}`}
      pinsName={inSection ? (chat?.title ?? bot.name) : bot.name}
      {...(linkFor ? { linkFor } : {})}
      {...(markRead ? { markRead } : {})}
      unavailable={unavailable}
      {...(onLost ? { onLost } : {})}
      {...(focusOnMount !== undefined ? { autoFocus: focusOnMount } : {})}
      {...(rootProps ? { rootProps } : {})}
      stopInHeader={inSection}
    />
  );
}
