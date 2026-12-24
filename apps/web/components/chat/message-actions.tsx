"use client";

import type { Message } from "@ocw/contracts";
import {
  Bookmark,
  BookmarkCheck,
  CircleDot,
  Copy,
  Link2,
  MessageSquareReply,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  SmilePlus,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { EmojiPicker } from "./emoji-picker";

/** The quick reactions offered next to the full picker (toolbar and long-press sheet). */
export const QUICK_REACTIONS = ["👍", "✅", "👀"] as const;

/**
 * The one place message actions live (P-09): a hover toolbar on pointer devices and a long-press bottom sheet on
 * touch. Later plans (reactions, pins, saves, permalinks) add their actions to `MessageActionSet` and both
 * surfaces render them. Absent handlers mean "not offered": the caller decides what this viewer may do.
 */
export interface MessageActionSet {
  onQuote?: (() => void) | undefined;
  onReply?: (() => void) | undefined;
  onEdit?: (() => void) | undefined;
  /** Own messages, or anyone's when the channel's `viewerCan` has `message.delete_any` (never in DMs). */
  onDelete?: (() => void) | undefined;
  /** Copies the message's permalink (CHAT-13); every readable, non-deleted message offers it. */
  onCopyText?: (() => void) | undefined;
  onCopyMarkdown?: (() => void) | undefined;
  onCopyLink?: (() => void) | undefined;
  /** Toggles the viewer's reaction (CHAT-07): members who may post, on non-deleted messages. */
  onReact?: ((emoji: string) => void) | undefined;
  /** Private agent replies keep a useful-response signal without the social reaction controls. */
  feedback?: ReturnType<typeof feedbackOptions> | undefined;
  /** Opens the full picker from the touch sheet (the toolbar anchors its own picker). */
  onAddReaction?: (() => void) | undefined;
  /** Pins the message to its conversation (CHAT-13): members who may post. */
  onPin?: (() => void) | undefined;
  /** Unpins it: the pinner, a channel moderator or any DM participant. */
  onUnpin?: (() => void) | undefined;
  /** Toggles the viewer's private save (CHAT-13); `saved` says which way it goes. */
  onToggleSave?: (() => void) | undefined;
  saved?: boolean | undefined;
  /** Marks the conversation unread from this message (CHAT-09): top-level messages of a joined conversation. */
  onMarkUnread?: (() => void) | undefined;
}

export const hasMessageActions = (a: MessageActionSet) =>
  !!(
    a.onQuote ||
    a.onReply ||
    a.onEdit ||
    a.onDelete ||
    a.onCopyLink ||
    a.onCopyText ||
    a.onCopyMarkdown ||
    a.onReact ||
    a.feedback?.length ||
    a.onPin ||
    a.onUnpin ||
    a.onToggleSave ||
    a.onMarkUnread
  );

/** Keep the two existing feedback signals behind More. Remove a prior rating before offering another. */
export function feedbackOptions(message: Message, toggle: (emoji: string) => void) {
  const options = [
    { id: "response-helpful", emoji: "👍", label: "Helpful", Icon: ThumbsUp },
    { id: "response-unhelpful", emoji: "👎", label: "Not helpful", Icon: ThumbsDown },
  ];
  const mine = options.filter((o) => message.reactions?.some((r) => r.mine && r.emoji === o.emoji));
  return (mine.length ? mine : options).map(({ id, emoji, label, Icon }) => ({
    id,
    Icon,
    label: mine.length ? `Remove “${label}” feedback` : label,
    onClick: () => toggle(emoji),
  }));
}

function referenceOptions(actions: MessageActionSet) {
  return [
    ["quote-message", "Reply with quote", actions.onQuote],
    ["copy-text", "Copy text", actions.onCopyText],
    ["copy-markdown", "Copy Markdown", actions.onCopyMarkdown],
  ] as const;
}
const toolbarBase =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-md lg:size-7 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 data-[popup-open]:bg-accent data-[popup-open]:text-foreground";

/** Private messages reserve a line for actions so the toolbar never covers text or card buttons. */
export function MessageActions({
  actions,
  quick = false,
  messageTime,
}: {
  actions: MessageActionSet;
  quick?: boolean;
  messageTime?: ReactNode;
}) {
  const compact = !!messageTime;
  const toolbarButton = cn(toolbarBase, compact && "size-7", quick && "size-11 lg:size-11");
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const react = actions.onReact;
  const more: Array<{ key: string; node: ReactNode }> = [];
  for (const [key, label, fn] of referenceOptions(actions)) {
    if (compact && key === "copy-text") continue;
    if (fn)
      more.push({
        key,
        node: (
          <DropdownMenuItem key={key} data-testid={key} onClick={fn}>
            {key === "quote-message" ? <MessageSquareReply /> : <Copy />}
            {label}
          </DropdownMenuItem>
        ),
      });
  }
  for (const { id, Icon, label, onClick } of actions.feedback ?? []) {
    more.push({
      key: id,
      node: (
        <DropdownMenuItem key={id} onClick={onClick} data-testid={id}>
          <Icon />
          {label}
        </DropdownMenuItem>
      ),
    });
  }
  if (actions.onCopyLink) {
    more.push({
      key: "copy-link",
      node: (
        <DropdownMenuItem key="copy-link" onClick={actions.onCopyLink} data-testid="copy-link">
          <Link2 /> Copy link
        </DropdownMenuItem>
      ),
    });
  }
  if (actions.onMarkUnread) {
    more.push({
      key: "mark-unread",
      node: (
        <DropdownMenuItem key="mark-unread" onClick={actions.onMarkUnread} data-testid="mark-unread">
          <CircleDot /> Mark unread
        </DropdownMenuItem>
      ),
    });
  }
  const togglePin = actions.onUnpin ?? actions.onPin;
  if (togglePin) {
    more.push({
      key: "pin",
      node: (
        <DropdownMenuItem key="pin" onClick={togglePin} data-testid="pin-message">
          {actions.onUnpin ? <PinOff /> : <Pin />}{" "}
          {actions.onUnpin ? "Unpin from conversation" : "Pin to conversation"}
        </DropdownMenuItem>
      ),
    });
  }
  if (actions.onEdit && !compact) {
    more.push({
      key: "edit",
      node: (
        <DropdownMenuItem key="edit" onClick={actions.onEdit}>
          <Pencil /> Edit message
        </DropdownMenuItem>
      ),
    });
  }
  if (actions.onDelete) {
    more.push({
      key: "delete",
      node: (
        <DropdownMenuItem
          key="delete"
          variant="destructive"
          onClick={actions.onDelete}
          data-testid="delete-message"
        >
          <Trash2 /> Delete message
        </DropdownMenuItem>
      ),
    });
  }
  return (
    <div
      data-testid="message-toolbar"
      className={cn(
        // Pointer devices only (P-09): touch screens use the long-press sheet, so a tapped chip never pops it up.
        compact
          ? "pointer-events-none flex max-w-full flex-wrap items-center gap-0.5 opacity-0 motion-safe:transition-opacity group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100 group-hover/message:pointer-events-auto group-hover/message:opacity-100 [@media(hover:none)]:hidden"
          : "pointer-events-none absolute -top-5 right-2 z-10 flex max-w-[calc(100%-1rem)] flex-wrap justify-end gap-px lg:-top-3.5 lg:max-w-none rounded-lg border bg-background p-0.5 opacity-0 shadow-sm transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 sm:right-5 [@media(hover:none)]:hidden",
        (menuOpen || pickerOpen) && "pointer-events-auto opacity-100",
      )}
    >
      {messageTime}
      {compact && actions.onCopyText ? (
        <Tooltip content="Copy text">
          <button
            type="button"
            aria-label="Copy text"
            data-testid="copy-text"
            onClick={actions.onCopyText}
            className={toolbarButton}
          >
            <Copy className="size-[15px]" />
          </button>
        </Tooltip>
      ) : null}
      {react ? (
        <>
          {QUICK_REACTIONS.map((emoji) => (
            <Tooltip key={emoji} content={`React with ${emoji}`}>
              <button
                type="button"
                aria-label={`React with ${emoji}`}
                data-testid="quick-reaction"
                data-emoji={emoji}
                onClick={() => react(emoji)}
                className={cn(toolbarButton, "text-[15px] leading-none")}
              >
                {emoji}
              </button>
            </Tooltip>
          ))}
          <EmojiPicker
            onPick={react}
            onOpenChange={setPickerOpen}
            trigger={
              <button
                type="button"
                aria-label="Add reaction"
                data-testid="add-reaction"
                className={toolbarButton}
              >
                <SmilePlus className="size-4" />
              </button>
            }
          />
          <span aria-hidden className="mx-0.5 my-1 w-px bg-border" />
        </>
      ) : null}
      {actions.onReply ? (
        <Tooltip content="Reply in thread">
          <button
            type="button"
            aria-label="Reply in thread"
            data-testid="reply-in-thread"
            onClick={actions.onReply}
            className={toolbarButton}
          >
            <MessageSquareReply className="size-4" />
          </button>
        </Tooltip>
      ) : null}
      {actions.onToggleSave ? (
        <Tooltip content={actions.saved ? "Remove from saved" : "Save for later"}>
          <button
            type="button"
            aria-label={actions.saved ? "Remove from saved" : "Save for later"}
            aria-pressed={!!actions.saved}
            data-testid="save-message"
            onClick={actions.onToggleSave}
            className={cn(toolbarButton, actions.saved && "text-primary hover:text-primary")}
          >
            {actions.saved ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />}
          </button>
        </Tooltip>
      ) : null}
      {actions.onEdit ? (
        <Tooltip content="Edit message">
          <button
            type="button"
            aria-label="Edit message"
            data-testid="edit-message"
            onClick={actions.onEdit}
            className={toolbarButton}
          >
            <Pencil className="size-[15px]" />
          </button>
        </Tooltip>
      ) : null}
      {more.length > 0 ? (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger aria-label="More actions" data-testid="message-more" className={toolbarButton}>
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" data-testid="message-menu">
            {more.map((m) => m.node)}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

function SheetRow({
  icon,
  label,
  testId,
  onClick,
  destructive,
}: {
  icon: ReactNode;
  label: string;
  testId: string;
  onClick: () => void;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "flex min-h-12 w-full items-center gap-3.5 rounded-xl px-3.5 text-left font-medium text-[15px] outline-none transition-colors active:bg-accent focus-visible:bg-accent [&_svg]:size-5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        destructive && "text-destructive [&_svg]:text-destructive",
      )}
    >
      {icon}
      {label}
    </button>
  );
}

/** Touch: the same actions as large rows in a bottom sheet, opened by a long press on the message. */
export function MessageActionSheet({
  heading,
  message,
  actions,
  open,
  onOpenChange,
}: {
  heading?: ReactNode;
  message: Message;
  actions: MessageActionSet;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Close first, then act, so the sheet's focus return never fights the action (e.g. the inline editor).
  const run = (fn: (() => void) | undefined) => () => {
    onOpenChange(false);
    if (fn) window.setTimeout(fn, 0);
  };
  const preview = message.body.replace(/\s+/g, " ").trim();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        showClose={false}
        data-testid="message-sheet"
        className="h-auto max-h-[85dvh] overflow-y-auto gap-1 px-3 pt-2 pb-[max(env(safe-area-inset-bottom),14px)]"
      >
        <div aria-hidden className="mx-auto mb-2 h-1 w-10 shrink-0 rounded-full bg-muted-foreground/25" />
        <div className="px-3.5 pb-2">
          <SheetTitle className="font-semibold text-sm">
            {heading ?? message.author?.displayName ?? "Message"}
          </SheetTitle>
          <SheetDescription className="mt-0.5 line-clamp-2 text-muted-foreground text-sm">
            {preview || "Attachment"}
          </SheetDescription>
        </div>
        {actions.onReact ? (
          <div className="flex items-center gap-2 border-t px-1.5 py-2.5" data-testid="sheet-reactions">
            {QUICK_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                aria-label={`React with ${emoji}`}
                data-testid="quick-reaction"
                data-emoji={emoji}
                onClick={run(() => actions.onReact?.(emoji))}
                className="flex size-12 items-center justify-center rounded-full bg-muted text-[22px] leading-none outline-none transition-colors active:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
              >
                {emoji}
              </button>
            ))}
            {actions.onAddReaction ? (
              <button
                type="button"
                aria-label="Add reaction"
                data-testid="add-reaction"
                onClick={run(actions.onAddReaction)}
                className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground outline-none transition-colors active:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
              >
                <SmilePlus className="size-[22px]" />
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="grid gap-0.5 border-t pt-2">
          {actions.feedback?.map(({ id, Icon, label, onClick }) => (
            <SheetRow key={id} icon={<Icon />} label={label} testId={id} onClick={run(onClick)} />
          ))}
          {actions.onReply ? (
            <SheetRow
              icon={<MessageSquareReply />}
              label="Reply in thread"
              testId="reply-in-thread"
              onClick={run(actions.onReply)}
            />
          ) : null}
          {referenceOptions(actions).map(([key, label, fn]) =>
            fn ? (
              <SheetRow
                key={key}
                icon={key === "quote-message" ? <MessageSquareReply /> : <Copy />}
                label={label}
                testId={key}
                onClick={() => {
                  fn();
                  onOpenChange(false);
                }}
              />
            ) : null,
          )}
          {actions.onCopyLink ? (
            <SheetRow
              icon={<Link2 />}
              label="Copy link"
              testId="copy-link"
              onClick={run(actions.onCopyLink)}
            />
          ) : null}
          {actions.onMarkUnread ? (
            <SheetRow
              icon={<CircleDot />}
              label="Mark unread"
              testId="mark-unread"
              onClick={run(actions.onMarkUnread)}
            />
          ) : null}
          {actions.onToggleSave ? (
            <SheetRow
              icon={actions.saved ? <BookmarkCheck /> : <Bookmark />}
              label={actions.saved ? "Remove from saved" : "Save for later"}
              testId="save-message"
              onClick={run(actions.onToggleSave)}
            />
          ) : null}
          {actions.onUnpin ? (
            <SheetRow
              icon={<PinOff />}
              label="Unpin from conversation"
              testId="pin-message"
              onClick={run(actions.onUnpin)}
            />
          ) : actions.onPin ? (
            <SheetRow
              icon={<Pin />}
              label="Pin to conversation"
              testId="pin-message"
              onClick={run(actions.onPin)}
            />
          ) : null}
          {actions.onEdit ? (
            <SheetRow
              icon={<Pencil />}
              label="Edit message"
              testId="edit-message"
              onClick={run(actions.onEdit)}
            />
          ) : null}
          {actions.onDelete ? (
            <SheetRow
              icon={<Trash2 />}
              label="Delete message"
              testId="delete-message"
              onClick={run(actions.onDelete)}
              destructive
            />
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** Confirms a delete with a preview of the message; `moderated` = someone else's message (admin). */
export function DeleteMessageDialog({
  message,
  moderated,
  open,
  onOpenChange,
  onConfirm,
}: {
  message: Message;
  moderated: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const preview = message.body.trim();
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent data-testid="confirm-delete">
        <DialogHeader>
          <DialogTitle>Delete message?</DialogTitle>
          <DialogDescription>
            {moderated
              ? `This removes ${message.author?.displayName ?? "this person"}'s message for everyone. The deletion is recorded in the audit log.`
              : "This removes the message for everyone in the conversation. It can't be undone."}
          </DialogDescription>
        </DialogHeader>
        <blockquote className="line-clamp-4 whitespace-pre-wrap break-words rounded-lg border bg-muted/40 px-3.5 py-2.5 text-[14px] text-foreground/90">
          {preview || "Attachment"}
        </blockquote>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            data-testid="confirm-delete-submit"
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner /> : <Trash2 />}
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
