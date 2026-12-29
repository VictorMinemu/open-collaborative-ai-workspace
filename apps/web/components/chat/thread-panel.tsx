"use client";

import type { Attachment, ChannelSummary, Message } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { MessagesSquare, MoreHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { canStopTurn } from "@/components/agent/model";
import { type LiveActivityRow, useLiveActivity } from "@/components/browser/bot-activity";
import { LiveChip } from "@/components/browser/live-chip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { ChatLaunchItem } from "@/components/work-zone/chat-launch";
import { useChatLaunch } from "@/components/work-zone/new-session-dialog";
import { useIsDesktop } from "@/hooks/use-media-query";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { useCardRootEditor } from "@/lib/board-manage-queries";
import { findCard, useBoard } from "@/lib/board-queries";
import { markThreadRead, useThread } from "@/lib/chat-queries";
import { permalinkPath } from "@/lib/permalink";
import { useOfferContext } from "@/lib/use-open-context";
import { AskMyAgentItem } from "./ask-my-agent";
import { DropZone } from "./attachments/drop-zone";
import { attachRefusal } from "./attachments/files";
import { CardEditDialog } from "./board/card-edit-dialog";
import { isCardAuthor, menuColumns } from "./board/card-menu";
import { CardStrip, cardRootView } from "./board/card-strip";
import { attachmentLimitsHint, Composer, type ComposerApi, type MentionCandidate } from "./composer";
import { MessageList, type PendingMessage } from "./message-list";
import { PrincipalAvatar } from "./principal-avatar";
import { type QuoteSubmission, useQuoteDraft } from "./quote-preview";
import { type Typer, TypingIndicator } from "./typing";
import type { UnitMentionCandidate } from "./use-chat-directory";
import { useCentreOnce } from "./use-permalink-window";
import { useStickToBottom } from "./use-stick-to-bottom";

interface ThreadPanelProps {
  channel: ChannelSummary;
  rootId: string;
  me: { id: string; name: string };
  candidates: MentionCandidate[];
  /** Teams and departments for the reply composer (07.17 PD-19; a thread of a channel, board cards included). */
  unitMentions?: UnitMentionCandidate[];
  typers: Typer[];
  pending: PendingMessage[];
  canPost: boolean;
  onClose: () => void;
  onSend: (
    body: string,
    threadRootId: string,
    attachments: Attachment[],
    submission: QuoteSubmission,
  ) => void;
  onRetry: (p: PendingMessage) => void;
  onTyping: (threadRootId: string) => void;
  /** A permalink to a reply of this thread (`m` with `thread`): scrolled to and highlighted (CHAT-14). */
  highlightId?: string | null;
  /** Channel moderators unpin anyone's pin. */
  canUnpinAny?: boolean;
  /** messageId → pinner id (the channel's pins list). */
  pinnedBy?: ReadonlyMap<string, string>;
}

function ThreadBody({
  channel,
  rootId,
  me,
  candidates,
  unitMentions,
  typers,
  pending,
  canPost,
  onClose,
  onSend,
  onRetry,
  onTyping,
  highlightId = null,
  canUnpinAny = false,
  pinnedBy,
}: ThreadPanelProps) {
  const thread = useThread(rootId);
  const composerApi = useRef<ComposerApi | null>(null);
  const filesConfig = useAttachmentsConfig();
  const replies = thread.data?.replies ?? [];
  // 07.8-20: a bot turn running in this thread shows its live label under the last reply.
  const live = useLiveActivity(channel.id, rootId, replies);
  const myPending = pending.filter((p) => p.threadRootId === rootId);
  const threadTypers = typers.filter((t) => t.threadRootId === rootId);
  // § 8: the thread's running turns are stopped from here, by their starter or a channel moderator (the API decides).
  const canModerate = channel.viewerCan?.includes("message.delete_any") ?? false;
  const liveStop = (row: LiveActivityRow) => canStopTurn(row, { meId: me.id, canModerate });
  const typingStop = {
    conversationId: channel.id,
    threadRootId: rootId,
    canStop: (t: Typer) => canStopTurn(t, { meId: me.id, canModerate }),
    onLiveRow: new Set(live.map((r) => r.eventId)),
  };
  const scroll = useStickToBottom(`${replies.length}:${myPending.length}:${threadTypers.length}`, rootId);
  const participants = thread.data?.participants ?? [];
  useOfferContext("thread", channel.id, thread.isSuccess ? `#${channel.name}` : null, rootId);
  // CHAT-02: an open, visible thread is read up to its newest reply (the Threads view and other devices follow
  // through `thread.read`); new replies arriving while it is open are read too.
  const qc = useQueryClient();
  const lastReplySeq = replies.reduce((max, r) => Math.max(max, r.seq), 0);
  useEffect(() => {
    if (!lastReplySeq) return;
    const mark = () => {
      if (document.visibilityState === "visible") markThreadRead(qc, rootId, lastReplySeq);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [qc, rootId, lastReplySeq]);
  // Centre the linked reply once it rendered; a deleted one is gone from the list (P-05), so say so instead.
  useCentreOnce(scroll, highlightId, highlightId);
  const onReplyHidden = useCallback(() => toast("This message was deleted"), []);
  // Replies link to the thread form (`?thread=<root>&m=<reply>`); the root links as a channel message.
  const linkFor = useCallback(
    (m: Message) => permalinkPath({ id: channel.id, kind: "channel" }, m.id, m.threadId),
    [channel.id],
  );

  const quote = useQuoteDraft(me.id, channel.id, rootId, composerApi, linkFor, canPost);
  // A board card's thread (07.1-11, BOARD-02): when the root is a card in the loaded board cache, the card strip sits
  // under the header with the card's structured data, the root shows only the description, and the author's "Edit
  // message" on the root opens the card editor (the generic edit refuses card roots). Every other thread, and every
  // reply, is unchanged.
  const board = useBoard(channel.id, { enabled: false });
  const snapshot = channel.layout === "board" ? board.data : undefined;
  const card = snapshot ? (findCard(snapshot, rootId)?.card ?? null) : null;
  const columns = useMemo(() => (snapshot ? menuColumns(snapshot) : []), [snapshot]);
  const [editingCard, setEditingCard] = useState(false);
  const openCardEditor = useCallback(() => setEditingCard(true), []);
  const isAuthor = !!card && isCardAuthor(card, me.id);
  const root = thread.data?.root;
  const launch = useChatLaunch(
    canPost &&
      channel.isMember &&
      !channel.archivedAt &&
      channel.layout !== "board" &&
      thread.isSuccess &&
      root?.id === rootId &&
      root.conversationId === channel.id &&
      !root.deletedAt &&
      !root.threadId &&
      (root.status === "sent" || root.status === "completed")
      ? { kind: "thread", conversationId: channel.id, threadRootId: rootId }
      : null,
    `#${channel.name}`,
  );
  // A card root past its column's loaded page has no strip, but its own "Edit message" still opens the card editor
  // after a lookup by id (07.1 fix); a plain root keeps the inline editor.
  const deepCard = useCardRootEditor(channel.id, snapshot, canPost);
  const deepEdit = channel.layout === "board" && root && !card ? deepCard.editorFor(root) : undefined;
  const description = card?.description;
  const title = card?.title;
  const rootView = useMemo(
    () =>
      root && description !== undefined && title !== undefined
        ? cardRootView(root, { description, title })
        : root,
    [root, description, title],
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="thread-panel">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
        <MessagesSquare className="size-[18px] shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold text-[15px] leading-tight tracking-tight">Thread</h2>
          <p className="truncate text-muted-foreground text-xs">#{channel.name}</p>
        </div>
        {participants.length > 0 ? (
          <div className="flex -space-x-1.5" role="img" aria-label={`${participants.length} participants`}>
            {participants.slice(0, 4).map((p) => (
              <PrincipalAvatar
                key={`${p.kind}:${p.id}`}
                kind={p.kind}
                name={p.displayName}
                avatarUrl={p.avatarUrl}
                seed={p.id}
                compact
                className="size-6 text-[10px] ring-2 ring-background"
              />
            ))}
          </div>
        ) : null}
        {/* 07.8-26 (UI-SPEC Surface 1b): a bot's browser opened in this thread. */}
        <LiveChip conversationId={channel.id} threadRootId={rootId} />
        {launch.enabled ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label="Thread options"
              ref={launch.trigger}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-lg:size-11"
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <ChatLaunchItem open={launch.open} />
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {thread.isSuccess ? (
          <AskMyAgentItem
            onSelect={onClose}
            item={{
              ref: { kind: "thread", conversationId: channel.id, rootMessageId: rootId },
              label: `#${channel.name}`,
            }}
          />
        ) : null}
        <button
          type="button"
          aria-label="Close thread"
          data-testid="close-thread"
          onClick={onClose}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          <X className="size-4" />
        </button>
      </header>
      {launch.dialog}
      {card && snapshot ? (
        <CardStrip
          convId={channel.id}
          card={card}
          board={snapshot.board}
          columns={columns}
          canPost={canPost}
          isAuthor={isAuthor}
          onEdit={openCardEditor}
        />
      ) : null}

      <DropZone
        conversationLabel="this thread"
        enabled={canPost && filesConfig.data?.enabled === true}
        hint={attachmentLimitsHint(filesConfig.data)}
        refusal={canPost ? attachRefusal(filesConfig.data) : null}
        onFiles={(files) => composerApi.current?.addFiles(files)}
      >
        <div
          ref={scroll.ref}
          onScroll={scroll.onScroll}
          role="region"
          aria-label="Thread messages"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard (axe scrollable-region-focusable; a thread on a touch screen has no hover toolbar to focus)
          tabIndex={0}
          data-testid="thread-scroll"
          className="scrollbar-thin min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
        >
          {thread.isPending ? (
            <div className="grid gap-3 p-5">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : thread.isError ? (
            <p className="p-6 text-center text-muted-foreground text-sm">
              This thread is no longer available.
            </p>
          ) : thread.data ? (
            <>
              <MessageList
                messages={[rootView ?? thread.data.root]}
                pending={[]}
                me={me}
                typers={[]}
                onRetry={onRetry}
                showThreadSummary={false}
                readOnly={!!channel.archivedAt}
                canDeleteAny={channel.viewerCan?.includes("message.delete_any") ?? false}
                canReact={canPost}
                canUnpinAny={canUnpinAny}
                {...(pinnedBy ? { pinnedBy } : {})}
                showTombstones
                anchorId={highlightId}
                linkFor={linkFor}
                onQuote={quote.choose}
                {...(card
                  ? { onEdit: canPost && isAuthor ? openCardEditor : null }
                  : deepEdit !== undefined
                    ? { onEdit: deepEdit }
                    : {})}
              />
              <div className="flex items-center gap-3 px-4 py-1.5 sm:px-5" data-testid="thread-reply-count">
                <span className="text-muted-foreground text-xs">
                  {thread.data.root.replyCount === 0
                    ? "No replies yet"
                    : `${thread.data.root.replyCount} ${thread.data.root.replyCount === 1 ? "reply" : "replies"}`}
                </span>
                <div className="h-px flex-1 bg-border" />
              </div>
              <MessageList
                startDay={thread.data.root.createdAt}
                messages={replies}
                pending={myPending}
                me={me}
                typers={[]}
                onRetry={onRetry}
                showThreadSummary={false}
                readOnly={!!channel.archivedAt}
                canDeleteAny={channel.viewerCan?.includes("message.delete_any") ?? false}
                canReact={canPost}
                canUnpinAny={canUnpinAny}
                {...(pinnedBy ? { pinnedBy } : {})}
                anchorId={highlightId}
                linkFor={linkFor}
                onQuote={quote.choose}
                onAnchorHidden={onReplyHidden}
                live={live}
                liveStop={liveStop}
              />
            </>
          ) : null}
        </div>

        <TypingIndicator typers={threadTypers} stop={typingStop} />
        <div className="shrink-0 px-4 pb-[max(env(safe-area-inset-bottom),12px)] sm:px-5">
          <Composer
            quoteDraft={quote.draft}
            testId="thread-composer"
            placeholder={canPost ? "Reply…" : "Join the channel to reply"}
            disabled={!canPost}
            candidates={candidates}
            unitMentions={unitMentions}
            autoFocus
            onTyping={() => onTyping(rootId)}
            conversationId={channel.id}
            apiRef={composerApi}
            onSend={(body, _ids, files) => {
              scroll.scrollToBottom();
              onSend(body, rootId, files, quote.take(body, files));
            }}
          />
        </div>
      </DropZone>
      {card && snapshot && isAuthor && canPost ? (
        <CardEditDialog
          convId={channel.id}
          card={card}
          board={snapshot.board}
          open={editingCard}
          onOpenChange={setEditingCard}
        />
      ) : null}
      {!card && deepCard.editingCard && snapshot && canPost ? (
        <CardEditDialog
          convId={channel.id}
          card={deepCard.editingCard}
          board={snapshot.board}
          open
          onOpenChange={(o) => {
            if (!o) deepCard.close();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Desktop: side panel next to the channel. Mobile: full-screen sheet. `data-thread-panel` (07.23-30) only tells the
 * right dock that a thread panel is open, so it collapses beside it (D-06, U-3).
 */
export function ThreadPanel(props: ThreadPanelProps) {
  const isDesktop = useIsDesktop();
  if (isDesktop) {
    return (
      <aside
        data-thread-panel=""
        aria-label="Thread"
        className="flex w-[min(420px,42vw)] shrink-0 flex-col border-l bg-background lg:w-[440px]"
      >
        <ThreadBody {...props} />
      </aside>
    );
  }
  return (
    <Sheet open onOpenChange={(o) => !o && props.onClose()}>
      <SheetContent side="right" showClose={false} className="w-full max-w-none border-l-0 p-0">
        <SheetTitle className="sr-only">Thread</SheetTitle>
        <ThreadBody {...props} />
      </SheetContent>
    </Sheet>
  );
}
