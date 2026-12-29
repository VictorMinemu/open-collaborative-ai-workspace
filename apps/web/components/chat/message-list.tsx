"use client";

import type { Attachment, LearningInput, Message, MessageAuthor, OriginsResponse } from "@ocw/contracts";
import { BRIEF_REQUEST, removeChatSecrets } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Bookmark, Clock, Eye, MoreHorizontal, Pin, RotateCw, Trash2 } from "lucide-react";
import { Fragment, memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { OriginChip } from "@/components/agent/origin-chip";
import { DraftBody } from "@/components/agent/today/draft-body";
import { WidgetAnswer } from "@/components/agent/widgets/answer";
import { WidgetChoices } from "@/components/agent/widgets/controls";
import {
  BotActivity,
  BotActivityLive,
  type LiveActivityRow,
  stepViewerOf,
} from "@/components/browser/bot-activity";
import { ChatSecretWarning } from "@/components/chat/chat-secret-warning";
import { ROW_BUTTON } from "@/components/common/row-button";
import { FileRefChip } from "@/components/files/file-ref-chip";
import { SharedFileChip } from "@/components/files/shared-file-chip";
import { ReviewedFiles } from "@/components/sharing/reviewed-files";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { useCopy } from "@/hooks/use-copy";
import { useOrigins } from "@/lib/agent-queries";
import { errorMessage, isApiError } from "@/lib/api";
import type { BotQueueController } from "@/lib/bot-queue-queries";
import { resolveQueueItems } from "@/lib/bot-queue-queries";
import { liveQueueState, QUEUED_SHOWN } from "@/lib/bot-steer";
import {
  applyMessageDeleted,
  applyMessageUpdate,
  applyPinUpdate,
  applySaveUpdate,
  deleteMessage,
  editMessage,
  pinMessage,
  saveMessage,
  toggleReaction,
  unpinMessage,
  unsaveMessage,
} from "@/lib/chat-queries";
import { clockFormat, useClock } from "@/lib/clock";
import type { AskContext } from "@/lib/open-context";
import { checkChatIntent } from "@/lib/secret-preflight";
import { useGrowthInput } from "@/lib/use-growth-input";
import { cn, relativeTime } from "@/lib/utils";
import { AgentCardView } from "./agent-card";
import { AnswerModelLine } from "./answer-model-line";
import { MessageAttachments } from "./attachments/attachment-grid";
import { ChatLightboxMenu } from "./attachments/file-card";
import { Lightbox } from "./attachments/lightbox";
import { ChatName } from "./chat-name";
import { CompactedDivider } from "./compacted-divider";
import { ConsultChip } from "./consult-chip";
import { ContextRefChip } from "./context-ref-chip";
import type { AskFile } from "./context-tray";
import { copyCurrentMessage } from "./copy-message";
import { EmojiPicker } from "./emoji-picker";
import { InvokedSkillChip } from "./invoked-skill-chip";
import { Markdown } from "./markdown";
import {
  DeleteMessageDialog,
  feedbackOptions,
  hasMessageActions,
  type MessageActionSet,
  MessageActionSheet,
  MessageActions,
} from "./message-actions";
import { ResearchReport } from "./message-card";
import { BotBadge, PrincipalAvatar } from "./principal-avatar";
import { QueueStrip } from "./queue-strip";
import { QuotePreview, type QuoteSubmission } from "./quote-preview";
import { ReactionBar } from "./reactions";
import { SteeredMark } from "./steered-mark";
import { type Typer, TypingDots } from "./typing";

/** A message being sent (optimistic) or that failed to send. */
export interface PendingMessage extends QuoteSubmission {
  learningInput?: LearningInput;
  clientMessageId: string;
  body: string;
  threadRootId: string | null;
  failed: boolean;
  /** The server did not answer: it goes out by itself when it does (`lib/chat-outbox.ts`). */
  waiting?: boolean;
  createdAt: string;
  /** Verified uploads sent with the message (CHAT-12); shown in the optimistic row and resent on retry. */
  attachments?: Attachment[];
  attachedContext?: AskContext[];
  attachedFile?: AskFile;
}

const GROUP_WINDOW_MS = 5 * 60_000;

const timeFmt = clockFormat("en", { hour: "numeric", minute: "2-digit" });
const fullFmt = clockFormat("en", { dateStyle: "full", timeStyle: "short" });

export function formatTime(iso: string) {
  return timeFmt.format(new Date(iso));
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en", {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  });
}

const authorKey = (a: MessageAuthor | undefined, m: { authorKind: string; authorId: string | null }) =>
  `${a?.kind ?? m.authorKind}:${a?.id ?? m.authorId ?? ""}`;

function DayDivider({ label, quiet }: { label: string; quiet: boolean }) {
  if (quiet)
    return (
      <div
        role="separator"
        className="mx-5 mt-3 flex items-center justify-center gap-4 text-muted-foreground text-xs before:h-px before:max-w-16 before:flex-1 before:bg-border after:h-px after:max-w-16 after:flex-1 after:bg-border"
      >
        {label}
      </div>
    );
  return (
    <div className="relative my-3 flex items-center px-4 sm:px-5" role="separator">
      <div className="h-px flex-1 bg-border" />
      <span className="mx-3 rounded-full border bg-background px-3 py-0.5 font-medium text-[11.5px] text-muted-foreground">
        {label}
      </span>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}

/** Where the member's unread messages start (CHAT-09): on open, or from a message they marked unread. */
function NewMessagesDivider() {
  return (
    <div
      className="relative my-2 flex items-center gap-2 px-4 sm:px-5"
      role="separator"
      aria-label="New messages"
      data-testid="new-messages-divider"
    >
      <div className="h-px flex-1 bg-destructive/60" />
      <span className="font-semibold text-[11px] text-destructive uppercase tracking-wider">New</span>
    </div>
  );
}

function ThreadSummary({
  message,
  typers,
  onOpen,
}: {
  message: Message;
  typers: Typer[];
  onOpen: () => void;
}) {
  const replying = typers.filter((t) => t.threadRootId === message.id);
  if (message.replyCount === 0 && replying.length === 0) return null;
  const participants = message.replyParticipants ?? [];
  return (
    <button
      type="button"
      data-testid="thread-summary"
      onClick={onOpen}
      className="group/thread -ml-1.5 mt-1 flex max-w-full items-center gap-2 rounded-lg border border-transparent px-1.5 py-1 text-left text-[13px] outline-none transition-colors hover:border-border hover:bg-background focus-visible:ring-[3px] focus-visible:ring-ring/40"
    >
      {participants.length > 0 ? (
        <span className="flex -space-x-1">
          {participants.slice(0, 4).map((p) => (
            <PrincipalAvatar
              key={`${p.kind}:${p.id}`}
              kind={p.kind}
              name={p.displayName}
              avatarUrl={p.avatarUrl}
              seed={p.id}
              compact
              className="size-5 text-[9px] ring-2 ring-background"
            />
          ))}
        </span>
      ) : null}
      {message.replyCount > 0 ? (
        <span className="font-semibold text-primary">
          {message.replyCount} {message.replyCount === 1 ? "reply" : "replies"}
        </span>
      ) : null}
      {replying.length > 0 ? (
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <TypingDots className="text-primary" />
          {replying[0]?.name} is replying
        </span>
      ) : message.lastReplyAt ? (
        <span className="truncate text-muted-foreground">
          <span className="group-hover/thread:hidden">Last reply {relativeTime(message.lastReplyAt)}</span>
          <span className="hidden group-hover/thread:inline">View thread</span>
        </span>
      ) : null}
    </button>
  );
}

/** Inline editor that replaces a message body (Enter saves, Shift+Enter is a newline, Escape cancels). */
function MessageEditor({ message, onDone }: { message: Message; onDone: () => void }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(message.body);
  const growth = useGrowthInput(message.id);
  const [warned, setWarned] = useState(false);
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // After a touch sheet closes it hands focus back to the row: take it on the next frame.
    const raf = requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(raf);
  }, []);
  const save = async () => {
    const body = value.trim();
    if (!checkChatIntent(body)) {
      setWarned(true);
      ref.current?.focus();
      return;
    }
    if (body === message.body.trim()) return onDone();
    if (!body) {
      toast.error("A message can't be empty. Delete it instead.");
      return;
    }
    setSaving(true);
    try {
      applyMessageUpdate(qc, await editMessage(message.id, body, growth.chat()));
      onDone();
    } catch (err) {
      if (isApiError(err) && err.code === "secret_detected") setWarned(true);
      else toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="mt-1 grid gap-2" data-testid="message-editor">
      {warned ? (
        <ChatSecretWarning
          onEdit={() => {
            setWarned(false);
            ref.current?.focus();
          }}
          onRemove={() => {
            setValue(removeChatSecrets(value));
            setWarned(false);
            ref.current?.focus();
          }}
        />
      ) : null}
      <Textarea
        ref={ref}
        value={value}
        aria-label="Edit message"
        data-testid="edit-input"
        disabled={saving}
        {...growth.fields}
        onChange={(e) => {
          growth.change(e.nativeEvent);
          setValue(e.target.value);
          if (warned && checkChatIntent(e.target.value)) setWarned(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onDone();
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void save();
          }
        }}
        className="max-h-72 min-h-11 resize-none bg-background text-[14.5px] [field-sizing:content]"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={onDone} disabled={saving} data-testid="edit-cancel">
          Cancel
        </Button>
        <Button size="sm" onClick={() => void save()} disabled={saving} data-testid="edit-save">
          {saving ? <Spinner /> : null}
          Save
        </Button>
        <span className="hidden text-muted-foreground text-xs sm:inline">
          Escape to cancel · Enter to save
        </span>
      </div>
    </div>
  );
}

/** "(edited)" after the body, with the edit time on hover. */
function EditedMarker({ editedAt }: { editedAt: string }) {
  return (
    <Tooltip content={`Edited ${fullFmt.format(new Date(editedAt))}`}>
      <span
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focusable so keyboard users can read the edit time
        tabIndex={0}
        data-testid="edited-marker"
        className="ml-1 select-none rounded-sm text-[11.5px] text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        (edited)
      </span>
    </Tooltip>
  );
}

const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;

interface RowProps {
  message: Message;
  continuation: boolean;
  typers: Typer[];
  onOpenThread?: ((id: string) => void) | undefined;
  highlighted: boolean;
  /** The permalink target (CHAT-14): flashes, then keeps a steady tint while the link is open. */
  anchored: boolean;
  showThreadSummary: boolean;
  meId: string;
  readOnly: boolean;
  canDeleteAny: boolean;
  /** The viewer may react (channel.post: a member of a live conversation). */
  canReact: boolean;
  /** The viewer may unpin anyone's pin (channel moderators, every DM participant). */
  canUnpinAny: boolean;
  /** Who pinned each pinned message (from the pins list), so pinners can unpin their own. */
  pinnedBy?: ReadonlyMap<string, string> | undefined;
  onQuote?: ((m: Message) => void) | undefined;
  linkFor?: ((m: Message) => string) | undefined;
  /** Marks the conversation unread from a message (stable callback; top-level messages only). */
  onMarkUnread?: ((m: Message) => void) | undefined;
  /**
   * Replaces the inline editor of the author's own messages (stable callback); null = no edit offered. `inline` starts
   * the inline editor after all (an override that first has to ask whether the message is a board card).
   */
  onEdit?: EditOverride | null | undefined;
  /**
   * 07.23 (§ 5.6): what the batched lookup gave a message that arrived live: its origin name (null = kind only) and
   * (07.23-33) an automation's trigger, which no realtime frame carries ("From scheduled task", not "From automation").
   */
  originLookup?: OriginsResponse["origins"][string] | undefined;
  /** The permalink of the task card a task-started message came from, when this list holds it. */
  taskHref?: string | null | undefined;
  queueStrip?: ReactNode;
  privateAgent: boolean;
  widget?: { question: Message | undefined; history: readonly Message[] } | undefined;
  quick: boolean;
  steered?: ReactNode;
}

/** Another editor for a message; `inline()` falls back to the row's own inline editor. */
export type EditOverride = (m: Message, inline: () => void) => void;

const agentProse = "text-[15px] leading-[1.65] tracking-[-0.006em] [&>div>p:not(:first-child)]:mt-3";

/** Identical geometry while sending, after acknowledgement and on retry. */
function promptClass(quick: boolean) {
  return cn(
    "ml-auto min-w-0 max-w-[min(88%,40rem)] rounded-[18px] rounded-br-md bg-primary/[0.075] px-4 py-2.5 wrap-anywhere dark:bg-primary/20",
    quick && "rounded-xl px-3 py-2 [&_p]:text-[13px]",
  );
}

const MessageRow = memo(function MessageRow({
  message,
  continuation,
  typers,
  onOpenThread,
  highlighted,
  anchored,
  showThreadSummary,
  meId,
  readOnly,
  canDeleteAny,
  canReact,
  canUnpinAny,
  pinnedBy,
  linkFor,
  onQuote,
  onMarkUnread,
  onEdit: editOverride,
  originLookup,
  taskHref,
  queueStrip,
  quick,
  privateAgent,
  widget,
  steered,
}: RowProps) {
  useClock();
  const author = message.author ?? {
    kind: message.authorKind,
    id: message.authorId,
    displayName: "Unknown",
    avatarUrl: null,
  };
  const isBot = author.kind === "agent";
  const [editing, setEditing] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  // Mounted on the first long press only: one dialog root per row would be wasted on long lists.
  const [sheetUsed, setSheetUsed] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmUsed, setConfirmUsed] = useState(false);
  // The full picker opened from the touch sheet (the toolbar and the reaction bar anchor their own).
  const [pickerOpen, setPickerOpen] = useState(false);
  // The image viewer (CHAT-12), opened on one of this message's images.
  const [lightbox, setLightbox] = useState<number | null>(null);
  const images = (message.attachments ?? []).filter((a) => a.isImage && a.previewUrl);
  // 07.25 D-42: this chat hosts the shared file viewer and menu (the Ask target when the viewer may post, D-41).
  const viewer = useMemo(
    () => ({ conversationId: message.conversationId, canPost: !readOnly }),
    [message.conversationId, readOnly],
  );
  const qc = useQueryClient();
  const { copy } = useCopy();
  const deleted = !!message.deletedAt;
  const own = message.authorKind === "user" && !!meId && message.authorId === meId;
  const outgoing = privateAgent && own;
  const reply = privateAgent && isBot;
  const timestamp = outgoing || reply ? fullFmt.format(new Date(message.createdAt)) : undefined;
  const mutable = !readOnly && !deleted && !liveQueueState(message.botQueue?.state);
  const reactable = canReact && !deleted && !!meId;
  const showReactions = reactable && !privateAgent;
  const acknowledged =
    outgoing &&
    !deleted &&
    message.reactions?.some((r) => r.emoji === "👀" && r.members.some((m) => m.kind === "agent"));
  const react = (emoji: string) =>
    void toggleReaction(qc, message, emoji, meId).catch((err) => toast.error(errorMessage(err)));
  const copyable =
    !deleted && !!meId && !!message.body && (message.status === "sent" || message.status === "completed");
  const copyBody = (format: "text" | "markdown") => {
    void copyCurrentMessage(message.id, format).then(
      () => toast.success("Copied"),
      () =>
        toast.error("Clipboard access is unavailable.", {
          action: { label: "Try again", onClick: () => copyBody(format) },
        }),
    );
  };
  const actions: MessageActionSet = {
    onQuote:
      onQuote && reactable && (message.status === "sent" || message.status === "completed")
        ? () => onQuote(message)
        : undefined,
    onCopyText: copyable ? () => copyBody("text") : undefined,
    onCopyMarkdown: copyable ? () => copyBody("markdown") : undefined,
    onReply: onOpenThread ? () => onOpenThread(message.id) : undefined,
    onEdit:
      !own || !mutable || editOverride === null
        ? undefined
        : editOverride
          ? () => editOverride(message, () => setEditing(true))
          : () => setEditing(true),
    onDelete:
      mutable && (own || canDeleteAny)
        ? () => {
            setConfirmUsed(true);
            setConfirmOpen(true);
          }
        : undefined,
    onCopyLink:
      linkFor && !deleted
        ? () =>
            copy(`${window.location.origin}${linkFor(message)}`).then(
              () => toast.success("Link copied"),
              () => toast.error("Couldn't copy the link"),
            )
        : undefined,
    onReact: showReactions ? react : undefined,
    feedback: reactable && reply && !message.card ? feedbackOptions(message, react) : undefined,
    onAddReaction: showReactions ? () => setPickerOpen(true) : undefined,
    onPin: reactable && !message.pinned ? () => void setPin(true) : undefined,
    onUnpin:
      !deleted && message.pinned && (canUnpinAny || pinnedBy?.get(message.id) === meId)
        ? () => void setPin(false)
        : undefined,
    // Saving is personal and works wherever the message is readable (archived conversations included).
    onToggleSave: !deleted && meId ? () => void setSaved(!message.saved) : undefined,
    saved: !!message.saved,
    onMarkUnread: onMarkUnread && !message.threadId && !deleted ? () => onMarkUnread(message) : undefined,
  };
  async function setSaved(saved: boolean) {
    try {
      await (saved ? saveMessage : unsaveMessage)(message.id);
      applySaveUpdate(qc, { messageId: message.id, saved });
      toast.success(saved ? "Saved for later" : "Removed from saved");
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }
  async function setPin(pinned: boolean) {
    try {
      await (pinned ? pinMessage : unpinMessage)(message.conversationId, message.id);
      applyPinUpdate(qc, { conversationId: message.conversationId, messageId: message.id, pinned });
      toast.success(pinned ? "Pinned to this conversation" : "Unpinned");
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }
  const confirmDelete = async () => {
    try {
      await deleteMessage(message.id);
      setConfirmOpen(false);
      applyMessageDeleted(qc, {
        messageId: message.id,
        conversationId: message.conversationId,
        threadId: message.threadId,
        deletedAt: new Date().toISOString(),
        replyCount: message.replyCount,
      });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  const actionable = hasMessageActions(actions) && !editing;
  const privateToolbar = !!timestamp && actionable;
  const touchActions = actionable ? (
    <button
      type="button"
      aria-label="Message actions"
      data-testid="touch-message-actions"
      className={cn(
        "hidden size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground focus-visible:ring-2 [@media(hover:none)]:flex",
        outgoing && "order-first ml-auto",
        reply && "-ml-2",
      )}
      onClick={() => {
        setSheetUsed(true);
        setSheetOpen(true);
      }}
    >
      <MoreHorizontal className="size-4" />
    </button>
  ) : null;

  // Touch: a long press opens the action sheet; a short tap keeps opening the thread.
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(
    () => () => {
      if (press.current) window.clearTimeout(press.current.timer);
    },
    [],
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: touch-only shortcuts; keyboard users get the toolbar buttons
    <div
      data-testid="message"
      data-message-id={message.id}
      data-author-kind={author.kind}
      data-outgoing={outgoing || undefined}
      data-chat-row={privateAgent ? "private" : "shared"}
      data-chat-own={own || undefined}
      data-highlighted={anchored ? "true" : undefined}
      onPointerDown={(e) => {
        if (e.pointerType !== "touch" || !actionable) return;
        cancelPress();
        longPressed.current = false;
        press.current = {
          x: e.clientX,
          y: e.clientY,
          timer: window.setTimeout(() => {
            press.current = null;
            longPressed.current = true;
            setSheetUsed(true);
            setSheetOpen(true);
          }, LONG_PRESS_MS),
        };
      }}
      onPointerMove={(e) => {
        const p = press.current;
        if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP_PX) cancelPress();
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onContextMenu={(e) => {
        // The long press owns the gesture on touch screens (no native callout over the sheet).
        if (actionable && window.matchMedia("(hover: none)").matches) e.preventDefault();
      }}
      onClick={(e) => {
        if (longPressed.current) {
          longPressed.current = false;
          return;
        }
        if (editing) return;
        // Touch screens have no hover toolbar: tapping a message opens its thread (like Slack mobile).
        if (!onOpenThread || !window.matchMedia("(hover: none)").matches) return;
        if ((e.target as HTMLElement).closest("a, button, pre, code")) return;
        if (window.getSelection()?.toString()) return;
        onOpenThread(message.id);
      }}
      className={cn(
        "group relative flex px-4 py-1 sm:px-5 [-webkit-touch-callout:none]",
        privateAgent
          ? "group/message gap-1.5"
          : "gap-3 transition-colors hover:bg-muted/45 dark:hover:bg-white/[0.025]",
        continuation ? "py-0.5" : privateAgent ? "mt-5" : "mt-2 pt-1.5",
        privateToolbar && "[@media(hover:hover)]:flex-col [@media(hover:hover)]:gap-0.5",
        privateToolbar && !continuation && "[@media(hover:hover)]:mt-1",
        privateToolbar && continuation && "[@media(hover:hover)]:gap-0 [@media(hover:hover)]:py-0",
        highlighted && "chat-flash",
        anchored && "chat-anchor",
        (editing || sheetOpen) && "bg-muted/45 dark:bg-white/[0.025]",
        message.pinned &&
          !deleted &&
          !anchored &&
          "bg-amber-50/70 hover:bg-amber-50 dark:bg-amber-400/[0.05] dark:hover:bg-amber-400/[0.07]",
      )}
    >
      {outgoing || reply ? null : (
        <div className="w-9 shrink-0">
          {deleted ? (
            <div className="mt-0.5 flex size-9 items-center justify-center rounded-full border border-dashed text-muted-foreground/70">
              <Trash2 className="size-4" />
            </div>
          ) : continuation ? (
            <Tooltip content={fullFmt.format(new Date(message.createdAt))}>
              <time
                dateTime={message.createdAt}
                className="mt-[3px] block text-right text-[10.5px] text-muted-foreground/0 tabular-nums leading-5 group-hover:text-muted-foreground"
              >
                {formatTime(message.createdAt).replace(/\s?[AP]M$/i, "")}
              </time>
            </Tooltip>
          ) : (
            <PrincipalAvatar
              kind={author.kind}
              name={author.displayName}
              avatarUrl={author.avatarUrl}
              seed={author.id}
              className="mt-0.5 size-9"
            />
          )}
        </div>
      )}
      <div
        // A card, an editor, a report or a tombstone is not something said: it never takes a bubble (ADR-0163).
        data-chat-body={deleted || message.card || editing || message.research ? "plain" : "said"}
        className={cn(
          outgoing ? promptClass(quick) : "min-w-0 flex-1",
          outgoing && actionable && "[@media(hover:none)]:ml-0",
          outgoing && editing && "w-full",
        )}
        title={privateToolbar ? undefined : timestamp}
      >
        {timestamp ? (
          <span className="sr-only">
            {outgoing ? "You, " : "Assistant, "}
            <time dateTime={message.createdAt}>{timestamp}</time>
          </span>
        ) : null}
        {privateAgent && !continuation && !deleted ? (
          <ChatName>{outgoing ? "You" : author.displayName}</ChatName>
        ) : null}
        {(message.pinned || message.saved) && !deleted ? (
          <div className="flex items-center gap-2.5 pb-0.5 font-medium text-[11.5px]">
            {message.pinned ? (
              <span
                data-testid="pinned-label"
                className="flex items-center gap-1 text-amber-700 dark:text-amber-400"
              >
                <Pin className="size-3 -rotate-45" /> Pinned
              </span>
            ) : null}
            {message.saved ? (
              <span data-testid="saved-label" className="flex items-center gap-1 text-primary">
                <Bookmark className="size-3 fill-current" /> Saved for later
              </span>
            ) : null}
          </div>
        ) : null}
        {outgoing || reply || continuation || deleted ? null : (
          <div data-chat-head="" className="flex items-baseline gap-1.5">
            <span className="truncate font-semibold text-[14.5px] leading-6" data-testid="message-author">
              {author.displayName}
            </span>
            {isBot ? <BotBadge className="relative -top-px self-center" /> : null}
            <Tooltip content={fullFmt.format(new Date(message.createdAt))}>
              <time
                dateTime={message.createdAt}
                className="shrink-0 text-muted-foreground text-xs tabular-nums"
              >
                {formatTime(message.createdAt)}
              </time>
            </Tooltip>
          </div>
        )}
        {/* 07.7-10: a consult hop's provenance and live status (server side data), also on continuation rows. */}
        {/* 07.23 (D-07, § 5.6): else where an unrequested bot message came from; one provenance chip per message. */}
        {/* 07.23-33: never on the platform's own card (a run card names its automation itself), so a run shows one. */}
        {/* 07.27 (D-31, § 11.3): the skill a person's `/name` ran with (server data); it links only when readable. */}
        {deleted ? null : message.consult ? (
          <ConsultChip consult={message.consult} meId={meId} canModerate={canDeleteAny} />
        ) : message.invokedSkill ? (
          <InvokedSkillChip
            invoked={message.invokedSkill}
            href={
              message.invokedSkill.readable === true && message.invokedSkill.skillId
                ? `/skills/${message.invokedSkill.skillId}`
                : null
            }
          />
        ) : isBot && message.origin && !message.card?.platformOwned ? (
          <OriginChip
            origin={
              message.origin.name === undefined && originLookup !== undefined
                ? {
                    ...message.origin,
                    ...(message.origin.trigger === undefined && originLookup.trigger
                      ? { trigger: originLookup.trigger }
                      : {}),
                    name: originLookup.name,
                  }
                : message.origin
            }
            taskHref={taskHref}
            botId={author.id}
          />
        ) : null}
        {/* 07.8-20 (R2): what the bot did in its sandbox and browser this turn, above its reply, for every reader. */}
        {!deleted && message.activity ? (
          <BotActivity
            activity={message.activity}
            viewer={stepViewerOf(message.activity, meId || null)}
            bot={
              isBot && author.id
                ? { id: author.id, name: author.displayName, avatarUrl: author.avatarUrl }
                : undefined
            }
          />
        ) : null}
        {!deleted && steered}
        {/* 07.25 D-19 (§ 9.4): the file a question is about, above its text, only as this reader may see it. */}
        {!deleted && (message.fileRef || message.sharedRef || message.contextRefs?.length) ? (
          <div className="mt-0.5 mb-1 flex max-w-full flex-wrap gap-1">
            {message.contextRefs?.map((item) => (
              <ContextRefChip key={item.ordinal} item={item} />
            ))}
            {message.sharedRef ? <SharedFileChip target={message.sharedRef} /> : null}
            {message.fileRef ? (
              <FileRefChip fileRef={message.fileRef} conversationId={message.conversationId} />
            ) : null}
          </div>
        ) : null}
        {!deleted && message.quote ? (
          <QuotePreview
            quote={message.quote}
            href={
              message.quote.state === "available" && linkFor
                ? linkFor({ ...message, id: message.quote.id, threadId: null })
                : undefined
            }
          />
        ) : null}
        {deleted ? (
          <p
            data-testid="message-tombstone"
            className="py-2 text-[14px] text-muted-foreground italic leading-5"
          >
            This message was deleted.
          </p>
        ) : message.card ? (
          // An Agent Card (06-15): the body is its summary, given to screen readers by the card (never twice).
          <AgentCardView
            privateConversationId={reply ? message.conversationId : undefined}
            workMessage={message}
            messageId={message.id}
            card={message.card}
            summary={message.body}
            authorName={author.displayName}
            reportLinkFor={linkFor ? (id) => linkFor({ ...message, id }) : undefined}
            {...(isBot && author.id
              ? { author: { id: author.id, name: author.displayName, avatarUrl: author.avatarUrl } }
              : {})}
          />
        ) : editing ? (
          <MessageEditor message={message} onDone={() => setEditing(false)} />
        ) : message.plainText ? (
          <>
            <p className="whitespace-pre-wrap wrap-anywhere leading-6">
              {message.body}
              {message.editedAt ? <EditedMarker editedAt={message.editedAt} /> : null}
            </p>
            <ReviewedFiles id={message.id} conversationId={message.conversationId} />
          </>
        ) : message.research && isBot ? (
          <>
            <ResearchReport
              messageId={message.id}
              body={message.body}
              research={message.research}
              agentName={author.displayName}
            />
            {message.editedAt ? <EditedMarker editedAt={message.editedAt} /> : null}
          </>
        ) : message.editedAt ? (
          // The marker flows after the last paragraph ("…text (edited)") instead of on a line of its own.
          <div className="[&>:first-child>p:last-child]:inline [&>:first-child]:inline">
            <Markdown body={message.body} className={privateAgent && !quick ? agentProse : undefined} />
            <EditedMarker editedAt={message.editedAt} />
          </div>
        ) : widget && reply ? (
          <WidgetAnswer question={widget.question} history={widget.history} answer={message} viewer={meId} />
        ) : reply && message.body ? (
          <DraftBody messageId={message.id}>
            <Markdown body={message.body} className={!quick ? agentProse : undefined} />
          </DraftBody>
        ) : message.body ? (
          <Markdown body={message.body} className={privateAgent && !quick ? agentProse : undefined} />
        ) : null}
        {deleted ? null : (
          <MessageAttachments attachments={message.attachments} onOpenImage={setLightbox} viewer={viewer} />
        )}
        {!deleted && message.turnModel ? <AnswerModelLine model={message.turnModel} /> : null}
        {!deleted && queueStrip}
        {acknowledged ? (
          <span
            className="mt-1 flex justify-end text-muted-foreground"
            data-testid="agent-acknowledged"
            title="Agent acknowledged this message"
          >
            <Eye aria-hidden className="size-3.5" />
            <span className="sr-only">Agent acknowledged this message</span>
          </span>
        ) : null}
        {editing || privateAgent ? null : (
          <ReactionBar message={message} meId={meId} canReact={reactable} onToggle={react} />
        )}
        {reply && actionable ? (
          <div className="hidden items-center gap-1 [@media(hover:none)]:flex">
            {touchActions}
            <time
              aria-hidden
              dateTime={message.createdAt}
              className="text-[11px] text-muted-foreground tabular-nums"
            >
              {formatTime(message.createdAt)}
            </time>
          </div>
        ) : null}
        {showThreadSummary && onOpenThread ? (
          <ThreadSummary message={message} typers={typers} onOpen={() => onOpenThread(message.id)} />
        ) : null}
      </div>
      {!reply && touchActions}
      {privateToolbar ? (
        <div className={cn("flex min-w-0 [@media(hover:none)]:hidden", outgoing && "justify-end")}>
          <MessageActions
            actions={actions}
            quick={quick}
            messageTime={
              <time
                dateTime={message.createdAt}
                data-testid="message-time"
                aria-hidden
                title={timestamp}
                className="mr-1.5 text-[11px] text-muted-foreground tabular-nums"
              >
                {formatTime(message.createdAt)}
              </time>
            }
          />
        </div>
      ) : actionable ? (
        <MessageActions actions={actions} quick={quick} />
      ) : null}
      {sheetUsed && hasMessageActions(actions) ? (
        <MessageActionSheet
          heading={
            timestamp ? (
              <>
                {outgoing ? "You" : "Assistant"}
                <time
                  dateTime={message.createdAt}
                  className="mt-1 block font-normal text-muted-foreground text-xs"
                >
                  {timestamp}
                </time>
              </>
            ) : undefined
          }
          message={message}
          actions={actions}
          open={sheetOpen}
          onOpenChange={setSheetOpen}
        />
      ) : null}
      {showReactions && pickerOpen ? <EmojiPicker open onOpenChange={setPickerOpen} onPick={react} /> : null}
      {lightbox !== null && !deleted ? (
        <Lightbox
          images={images}
          index={lightbox}
          onClose={() => setLightbox(null)}
          menu={({ image, trigger }) => {
            const attachment = images.find((a) => a.id === image.id);
            return attachment ? (
              <ChatLightboxMenu
                attachment={attachment}
                viewer={viewer}
                trigger={trigger}
                onClose={() => setLightbox(null)}
              />
            ) : null;
          }}
        />
      ) : null}
      {confirmUsed ? (
        <DeleteMessageDialog
          message={message}
          moderated={!own}
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          onConfirm={confirmDelete}
        />
      ) : null}
    </div>
  );
});

/**
 * A bot turn that is still running (07.8-20, UI-SPEC Surface 5 "While the turn runs"): the bot's author block with the
 * live label, under the last message. Replaced by the reply (and its collapsed activity) when the reply arrives.
 */
function LiveActivityRowView({
  privateAgent,
  row,
  canStop,
  steered,
  continuation,
}: {
  row: LiveActivityRow;
  continuation: boolean;
  privateAgent: boolean;
  canStop: boolean;
  steered?: ReactNode;
}) {
  return (
    <div
      data-testid="bot-activity-row"
      data-chat-row={privateAgent ? "private" : "shared"}
      data-agent-id={row.agentId}
      className={cn("flex gap-3 px-4 py-1 sm:px-5", continuation ? "mt-0" : "mt-2 pt-1.5")}
    >
      {privateAgent ? null : (
        <div className="w-9 shrink-0">
          <PrincipalAvatar
            kind="agent"
            name={row.name}
            avatarUrl={row.avatarUrl}
            seed={row.agentId}
            className="mt-0.5 size-9"
          />
        </div>
      )}
      <div className="min-w-0 flex-1">
        {privateAgent ? null : (
          <div className="flex items-baseline gap-1.5">
            <span
              data-testid="message-author-live"
              className="truncate font-semibold text-[14.5px] leading-6"
            >
              {row.name}
            </span>
            <BotBadge className="relative -top-px self-center" />
            <time
              dateTime={new Date(row.startedAt).toISOString()}
              className="shrink-0 text-muted-foreground text-xs tabular-nums"
            >
              {formatTime(new Date(row.startedAt).toISOString())}
            </time>
          </div>
        )}
        <BotActivityLive
          compact={privateAgent}
          startedAt={row.startedAt}
          bot={row.name}
          phrase={row.phrase}
          step={row.step}
          stop={
            canStop
              ? {
                  eventId: row.eventId,
                  conversationId: row.conversationId,
                  threadRootId: row.threadRootId,
                  agentName: row.name,
                }
              : null
          }
        />
        {steered}
      </div>
    </div>
  );
}

function PendingRow({
  privateAgent,
  quick,
  pending,
  me,
  continuation,
  onRetry,
}: {
  pending: PendingMessage;
  privateAgent: boolean;
  quick: boolean;
  me: { id: string; name: string };
  continuation: boolean;
  onRetry: (p: PendingMessage) => void;
}) {
  return (
    <div
      data-testid="message-pending"
      data-chat-row={privateAgent ? "private" : "shared"}
      data-chat-own="true"
      data-outgoing={privateAgent || undefined}
      className={cn(
        "flex gap-3 px-4 py-0.5 sm:px-5",
        continuation ? "" : privateAgent ? "mt-5 py-1" : "mt-2 pt-1.5",
        !pending.failed && !pending.waiting && !privateAgent && "opacity-60",
      )}
    >
      {privateAgent ? null : (
        <div className="w-9 shrink-0">
          {continuation ? null : (
            <PrincipalAvatar kind="user" name={me.name} seed={me.id} className="mt-0.5 size-9" />
          )}
        </div>
      )}
      <div data-chat-body="said" className={privateAgent ? promptClass(quick) : "min-w-0 flex-1"}>
        {privateAgent && !continuation ? <ChatName>You</ChatName> : null}
        {privateAgent ? (
          <span className="sr-only">You</span>
        ) : continuation ? null : (
          <div data-chat-head="" className="flex items-baseline gap-1.5">
            <span className="font-semibold text-[14.5px] leading-6">{me.name}</span>
            {pending.waiting ? null : <span className="text-muted-foreground text-xs">Sending…</span>}
          </div>
        )}
        {pending.body ? (
          <Markdown body={pending.body} className={privateAgent && !quick ? agentProse : undefined} />
        ) : null}
        <MessageAttachments attachments={pending.attachments} onOpenImage={() => {}} />
        {pending.waiting ? (
          <p
            role="status"
            data-testid="message-waiting"
            className={cn(
              "mt-1 flex items-center gap-1.5 text-muted-foreground text-xs",
              privateAgent && "justify-end",
            )}
          >
            <Clock aria-hidden className="size-3.5 shrink-0" /> Waiting for the connection. It will be sent
            automatically.
          </p>
        ) : null}
        {privateAgent && !pending.failed && !pending.waiting ? (
          <span
            role="status"
            className="mt-1 flex items-center justify-end gap-1 text-muted-foreground text-xs"
          >
            <Spinner className="size-3 motion-reduce:animate-none" /> Sending…
          </span>
        ) : null}
        {pending.failed ? (
          <button
            type="button"
            onClick={() => onRetry(pending)}
            className="mt-1 inline-flex min-h-8 items-center gap-1.5 text-destructive text-xs hover:underline max-lg:min-h-11"
          >
            <AlertCircle className="size-3.5" /> Not sent. <RotateCw className="size-3" /> Retry
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** Reports a hidden permalink target once per anchor (after render, never during it). */
function useHiddenAnchor(
  anchorId: string | null,
  neighbour: string | null,
  report: ((neighbourId: string | null) => void) | undefined,
) {
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!anchorId || !report || reported.current === anchorId) return;
    reported.current = anchorId;
    report(neighbour);
  }, [anchorId, neighbour, report]);
}

/** Origin kinds whose chip can carry a name the viewer may read (§ 5.6). */
const NAMED_ORIGINS = new Set(["automation", "automation_item", "task", "work_session"]);

/**
 * Pure: the bot messages whose origin still needs its per-viewer name: they arrived live (no `name` key; REST always
 * sends one, null when unreadable) and show an origin chip (no consult chip, not deleted).
 */
export function unnamedOriginIds(messages: readonly Message[]): string[] {
  const ids: string[] = [];
  for (const m of messages) {
    if (m.authorKind !== "agent" || m.deletedAt || m.consult || !m.origin) continue;
    if (NAMED_ORIGINS.has(m.origin.kind) && m.origin.name === undefined) ids.push(m.id);
  }
  return ids;
}

/**
 * Slack-style list: day dividers, consecutive messages from the same author within 5 minutes collapse
 * under one avatar/name, bots carry a BOT badge, roots show their thread summary.
 */
export function MessageList({
  messages,
  pending,
  me,
  typers,
  onOpenThread,
  onRetry,
  highlightId,
  intro,
  showThreadSummary = true,
  startDay,
  readOnly = false,
  canDeleteAny = false,
  canReact,
  canUnpinAny = false,
  pinnedBy,
  showTombstones = false,
  anchorId,
  linkFor,
  onQuote,
  onAnchorHidden,
  dividerAfterSeq = null,
  onMarkUnread,
  onEdit,
  editorFor,
  live = [],
  liveStop,
  queue,
  onResend,
  quick = false,
  privateAgent = quick,
  privateBrief = false,
  widgetAgentId,
}: {
  /** A one-to-one agent conversation, including the first send before it has an id. */
  privateAgent?: boolean;
  privateBrief?: boolean;
  widgetAgentId?: string | null | undefined;
  queue?: BotQueueController;
  quick?: boolean;
  onResend?: (body: string) => void;
  messages: Message[];
  pending: PendingMessage[];
  me: { id: string; name: string };
  typers: Typer[];
  onOpenThread?: (id: string) => void;
  onRetry: (p: PendingMessage) => void;
  highlightId?: string | null;
  intro?: ReactNode;
  showThreadSummary?: boolean;
  /** ISO date already shown above the list (thread root): no divider for messages of that same day. */
  startDay?: string;
  /** Archived conversations: no edit or delete (the API answers 410 anyway). */
  readOnly?: boolean;
  /** The channel's `viewerCan` has `message.delete_any` (admins in channels; never in DMs). */
  canDeleteAny?: boolean;
  /** The viewer may add reactions (members of a live conversation); defaults to `!readOnly`. */
  canReact?: boolean;
  /** The viewer may unpin anyone's pin (channel moderators; every participant of a direct conversation). */
  canUnpinAny?: boolean;
  /** messageId → pinner id, from the conversation's pins list. */
  pinnedBy?: ReadonlyMap<string, string>;
  /** Show a deleted message as a tombstone even without replies (the thread panel's root). */
  showTombstones?: boolean;
  /** The permalink target to highlight (`data-highlighted`, CHAT-14). */
  anchorId?: string | null;
  /** Builds a message's permalink path; absent = no "Copy link" (e.g. optimistic rows). Must be stable. */
  onQuote?: ((m: Message) => void) | undefined;
  linkFor?: (m: Message) => string;
  /**
   * The permalink target is a deleted message this list hides (P-05, no replies): called once per anchor with the
   * nearest visible neighbour (the next one, else the previous one), so the view can say so and land nearby.
   */
  onAnchorHidden?: (neighbourId: string | null) => void;
  /** A "New messages" divider above the first message after this seq (CHAT-09); null = none. */
  dividerAfterSeq?: number | null;
  /** "Mark unread" on top-level messages (CHAT-09); must be stable. */
  onMarkUnread?: (m: Message) => void;
  /**
   * The author's "Edit message": absent = the inline editor (default); a function opens another editor instead (a
   * board card's root opens the card editor, 07.1-11); null = not offered. Must be stable.
   */
  onEdit?: EditOverride | null;
  /**
   * Per-message `onEdit` for lists that mix kinds (a board's Messages view: card roots open the card editor, other
   * messages keep the inline editor). Its answer wins over `onEdit`; undefined falls back to `onEdit`. Answers must be
   * stable callbacks.
   */
  editorFor?: (m: Message) => EditOverride | null | undefined;
  /** Bot turns still running here (07.8-20): each shows its live label under the last message. */
  live?: readonly LiveActivityRow[];
  /**
   * Whether a live row offers Stop after its phrase (07.23 D-09, § 8: `canStopTurn` for the viewer). Absent = never
   * (the Agent section, the dock and the window carry Stop in their header).
   */
  liveStop?: (row: LiveActivityRow) => boolean;
}) {
  // 07.23 (§ 5.6, Pitfall 10): a bot message that arrived live carries its origin's kind only; its name for this viewer
  // comes from one batched `GET /origins` for the whole list (unreadable sources answer no name: the kind stays).
  const unnamed = useMemo(() => unnamedOriginIds(messages), [messages]);
  const origins = useOrigins(unnamed);
  // A task-started message links to its task card when the card is in this list.
  const taskCards = useMemo(() => {
    const out = new Map<string, Message>();
    for (const m of messages) {
      const taskId = m.card?.task?.taskId;
      if (taskId && !m.deletedAt) out.set(taskId, m);
    }
    return out;
  }, [messages]);
  const taskHrefOf = (m: Message): string | null => {
    if (m.origin?.kind !== "task" || !m.origin.refId || !linkFor) return null;
    const card = taskCards.get(m.origin.refId);
    return card ? linkFor(card) : null;
  };
  // null (not offered) must win over the list default, so `??` would be wrong here.
  const editorOf = (m: Message) => {
    const own = editorFor?.(m);
    return own === undefined ? onEdit : own;
  };
  let prev: { key: string; at: number; day: string } | null = startDay
    ? { key: "", at: 0, day: new Date(startDay).toDateString() }
    : null;
  const rows: ReactNode[] = [];
  const waitingRows: ReactNode[] = [];
  const [allQueued, setAllQueued] = useState(false);
  const items = queue?.view?.items;
  const usesQueue = !!queue;
  const ordered = useMemo(
    () => (usesQueue ? resolveQueueItems(messages, items ?? []) : messages),
    [messages, items, usesQueue],
  );
  const [choices] = useState(() => new Map<string, string | number | boolean>());
  const steeredByTurn = new Map<string, ReactNode[]>();
  if (items?.some((item) => item.state === "steered")) {
    const byId = new Map(messages.map((m) => [m.id, m]));
    for (const item of items) {
      if (item.state !== "steered" || !item.intoEventId) continue;
      const m = byId.get(item.messageId);
      if (!m || m.deletedAt) continue;
      const marks = steeredByTurn.get(item.intoEventId) ?? [];
      marks.push(<SteeredMark key={m.id} body={m.body} />);
      steeredByTurn.set(item.intoEventId, marks);
    }
  }
  let hiddenAnchor = false;
  let lastVisible: string | null = null;
  let neighbour: string | null = null;
  let wantNext = false;
  let dividerShown = false;
  for (const [index, m] of ordered.entries()) {
    const waiting = !!queue && liveQueueState(m.botQueue?.state);
    if (waiting && !allQueued && (m.botQueue?.position ?? 0) > QUEUED_SHOWN && anchorId !== m.id) continue;
    const group = waiting ? waitingRows : rows;
    // P-05: a deleted message disappears, unless its thread keeps it as a tombstone.
    if (m.deletedAt && m.replyCount === 0 && !showTombstones) {
      if (anchorId && m.id === anchorId) {
        hiddenAnchor = true;
        neighbour = lastVisible;
        wantNext = true;
      }
      continue;
    }
    if (wantNext) {
      neighbour = m.id;
      wantNext = false;
    }
    lastVisible = m.id;
    const key = m.deletedAt ? `deleted:${m.id}` : authorKey(m.author, m);
    const at = new Date(m.createdAt).getTime();
    const day = new Date(m.createdAt).toDateString();
    if (!prev || prev.day !== day)
      group.push(<DayDivider key={`day-${m.id}`} label={dayLabel(m.createdAt)} quiet={privateAgent} />);
    const newHere = dividerAfterSeq !== null && !dividerShown && m.seq > dividerAfterSeq;
    if (newHere) {
      dividerShown = true;
      group.push(<NewMessagesDivider key={`new-${m.id}`} />);
    }
    // Retain the original instruction for inspection without attributing generated copy to the viewer.
    if (
      privateBrief &&
      privateAgent &&
      m === ordered[0] &&
      m.authorKind === "user" &&
      m.authorId === me.id &&
      !m.editedAt &&
      !m.deletedAt &&
      m.body === BRIEF_REQUEST
    ) {
      group.push(
        <details
          key={m.id}
          data-message-id={m.id}
          data-private-brief
          className="mx-auto my-2 max-w-prose px-4 text-center text-xs text-muted-foreground"
        >
          <summary className="cursor-pointer">
            {typeof navigator !== "undefined" && navigator.language.startsWith("es")
              ? "Instrucción de preparación privada"
              : "Private briefing instruction"}
          </summary>
          <p className="mt-2">{m.body}</p>
        </details>,
      );
      prev = { key: `system:${m.id}`, at, day };
      continue;
    }
    // 07.27 (D-32, § 11.4): where the context was compacted, a divider every reader sees instead of a bubble.
    if (m.systemEvent === "context_compacted" && !m.deletedAt) {
      group.push(<CompactedDivider key={m.id} at={m.createdAt} />);
      prev = { key: `system:${m.id}`, at, day };
      continue;
    }
    // A pinned message always shows its author under its "Pinned" label (and so does the first new one).
    const continuation =
      !waiting &&
      !newHere &&
      !m.pinned &&
      !!prev &&
      prev.day === day &&
      prev.key === key &&
      at - prev.at < GROUP_WINDOW_MS;
    group.push(
      <MessageRow
        key={m.id}
        quick={quick}
        message={m}
        widget={
          widgetAgentId &&
          privateAgent &&
          !privateBrief &&
          m.authorKind === "agent" &&
          m.authorId === widgetAgentId &&
          m.body.trimStart().startsWith("\x60\x60\x60ocw-widget")
            ? { question: ordered[index - 1], history: ordered.slice(Math.max(0, index - 17), index) }
            : undefined
        }
        privateAgent={privateAgent}
        continuation={continuation}
        typers={typers}
        onOpenThread={onOpenThread}
        highlighted={m.id === highlightId}
        anchored={!!anchorId && m.id === anchorId}
        showThreadSummary={showThreadSummary}
        meId={me.id}
        readOnly={readOnly}
        canDeleteAny={canDeleteAny}
        canReact={canReact ?? !readOnly}
        canUnpinAny={canUnpinAny && !readOnly}
        pinnedBy={pinnedBy}
        linkFor={linkFor}
        onQuote={onQuote}
        onMarkUnread={onMarkUnread}
        onEdit={waiting ? null : editorOf(m)}
        steered={m.activity ? steeredByTurn.get(m.activity.eventId) : null}
        queueStrip={
          queue && m.botQueue ? (
            <QueueStrip
              messageId={m.id}
              item={m.botQueue}
              count={queue.count}
              steerable={queue.canSteer}
              remove={() => void queue.act(m.id, "remove")}
              runNext={() => void queue.act(m.id, "run-next")}
              steer={() => void queue.act(m.id, "steer")}
              resend={() => onResend?.(m.body)}
            />
          ) : null
        }
        originLookup={origins.data?.[m.id]}
        taskHref={taskHrefOf(m)}
      />,
    );
    // A thread separates authors except in the flat private agent transcript.
    prev = {
      key: m.replyCount > 0 && !(privateAgent && !showThreadSummary) ? `${key}:thread` : key,
      at,
      day,
    };
  }
  useHiddenAnchor(hiddenAnchor ? (anchorId ?? null) : null, neighbour, onAnchorHidden);
  for (const row of live) {
    rows.push(
      <LiveActivityRowView
        key={`live-${row.eventId}`}
        continuation={
          privateAgent &&
          prev?.key === `agent:${row.agentId}` &&
          Math.abs(row.startedAt - prev.at) < GROUP_WINDOW_MS
        }
        row={row}
        privateAgent={privateAgent}
        steered={steeredByTurn.get(row.eventId)}
        canStop={liveStop?.(row) ?? false}
      />,
    );
  }
  const running = queue?.view?.runningEventId;
  if (
    running &&
    !live.some((row) => row.eventId === running) &&
    !messages.some((m) => m.activity?.eventId === running)
  ) {
    rows.push(
      <div key="steers" className="min-w-0 pr-4 pl-16">
        {steeredByTurn.get(running)}
      </div>,
    );
  }
  rows.push(...waitingRows);
  if (queue && queue.count > QUEUED_SHOWN && !allQueued)
    rows.push(
      <button
        type="button"
        key="all-queued"
        className={cn(ROW_BUTTON, "ml-14 self-start")}
        data-testid="queue-show-all"
        onClick={() => setAllQueued(true)}
      >
        Show all {queue.count} queued
      </button>,
    );
  const meKey = `user:${me.id}`;
  for (const p of pending) {
    const at = new Date(p.createdAt).getTime();
    const continuation = !!prev && prev.key === meKey && at - prev.at < GROUP_WINDOW_MS;
    rows.push(
      <Fragment key={p.clientMessageId}>
        <PendingRow
          privateAgent={privateAgent}
          quick={quick}
          pending={p}
          me={me}
          continuation={continuation}
          onRetry={onRetry}
        />
      </Fragment>,
    );
    prev = { key: meKey, at, day: new Date(p.createdAt).toDateString() };
  }
  return (
    <div
      className={cn("flex flex-col pb-2", privateAgent && "mx-auto w-full max-w-3xl pb-3")}
      data-testid="message-list"
    >
      {intro}
      <WidgetChoices.Provider value={choices}>{rows}</WidgetChoices.Provider>
    </div>
  );
}
