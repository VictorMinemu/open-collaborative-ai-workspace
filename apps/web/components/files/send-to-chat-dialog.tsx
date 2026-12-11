"use client";

import {
  type AgentChatSummary,
  agentChatEmojiGlyph,
  type ChannelSummary,
  type DmSummary,
} from "@ocw/contracts";
import { Hash, RotateCcw, Search, Users } from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatBytes } from "@/components/chat/attachments/files";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { flattenAgentChats, useAgentChats, usePersonalAgents } from "@/lib/agent-queries";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { useChannels, useDms } from "@/lib/chat-queries";
import { cn } from "@/lib/utils";
import { FIELD, InlineError, rejectionText } from "./dialog-shared";

/**
 * Send to a chat (07.25-12, D-22, UI-SPEC § 11.8, R18): a picker of the conversations the viewer can post in, most
 * recent first, filtered as they type. Picking one hands the target to the runner (plan 22), which makes the server
 * copy (plan 28), navigates there and puts the copy in that chat's composer tray (`handOffAttachment`); nothing is
 * posted until the person presses Send. The list is UI only: the server decides the copy and the post again.
 */

export interface SendTarget {
  conversationId: string;
  kind: "channel" | "dm" | "group" | "agent_chat";
  title: string;
  /** Agent chats: the agent, its name and the chat's glyph. */
  agentId?: string;
  agentName?: string;
  emoji?: string;
  /** DMs: the other party's avatar. */
  avatar?: { kind: "user" | "agent"; id: string; avatarUrl: string | null };
  lastActivityAt: string;
}

export interface SendTargetLists {
  channels?: readonly ChannelSummary[];
  dms?: readonly DmSummary[];
  agentChats?: ReadonlyArray<{ agentName: string; chats: readonly AgentChatSummary[] }>;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** A channel the viewer is in and may post in (`channel.post` when the resolver sent its grants). */
function postable(c: ChannelSummary): boolean {
  if (!c.isMember || c.archivedAt) return false;
  return !c.viewerCan || c.viewerCan.includes("channel.post");
}

/**
 * The conversations to offer: the viewer's agents' chats (not archived), their DMs and group DMs, and the channels they
 * can post in; each conversation once (an agent's first chat is its DM: it shows as the agent chat), newest activity
 * first, filtered by `q` on the title, the name and the agent's name (case and accents folded).
 */
export function sendTargets(lists: SendTargetLists, q: string): SendTarget[] {
  const out: SendTarget[] = [];
  const seen = new Set<string>();
  const push = (t: SendTarget, extra: readonly string[] = []) => {
    const key = t.conversationId.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const needle = fold(q.trim());
    if (needle && ![t.title, t.agentName ?? "", ...extra].some((s) => fold(s).includes(needle))) return;
    out.push(t);
  };
  for (const { agentName, chats } of lists.agentChats ?? []) {
    for (const c of chats) {
      if (c.archived) continue;
      push({
        conversationId: c.id,
        kind: "agent_chat",
        title: c.title,
        agentId: c.agentId,
        agentName,
        emoji: agentChatEmojiGlyph(c.emoji),
        lastActivityAt: c.lastActivityAt,
      });
    }
  }
  for (const d of lists.dms ?? []) {
    if (d.archivedAt) continue;
    const who = d.counterpart;
    const handle = who.kind === "user" ? who.handle : who.kind === "agent" ? who.username : "";
    push(
      {
        conversationId: d.id,
        kind: who.kind === "group" || d.kind === "group" ? "group" : "dm",
        title: who.name,
        ...(who.kind === "group" ? {} : { avatar: { kind: who.kind, id: who.id, avatarUrl: who.avatarUrl } }),
        lastActivityAt: d.lastMessageAt ?? d.createdAt,
      },
      who.kind === "group" ? who.members.map((m) => m.name) : [handle],
    );
  }
  for (const c of lists.channels ?? []) {
    if (!postable(c)) continue;
    push({
      conversationId: c.id,
      kind: "channel",
      title: c.name ?? c.slug ?? "",
      lastActivityAt: c.lastMessageAt ?? c.createdAt,
    });
  }
  return out.sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
}

const SKELETONS = ["a", "b", "c", "d", "e"] as const;

const KIND_LABEL: Record<Exclude<SendTarget["kind"], "agent_chat">, string> = {
  channel: "Channel",
  dm: "Direct message",
  group: "Group",
};

export interface SendToChatViewProps {
  status: "loading" | "error" | "ready";
  targets: readonly SendTarget[];
  query: string;
  onQueryChange: (q: string) => void;
  onRetry: () => void;
  onPick: (target: SendTarget) => void;
  /** The row being added (its spinner shows; the others wait). */
  pendingId: string | null;
  /** "Couldn't add the file. Try again." after a failed copy. */
  error: string | null;
  /** The size sentence when the file can't go in a message: replaces the list. */
  tooLarge: string | null;
  inputRef?: RefObject<HTMLInputElement | null>;
}

/** The search field and the list, with their states (loading, empty, error, too large). */
export function SendToChatView({
  status,
  targets,
  query,
  onQueryChange,
  onRetry,
  onPick,
  pendingId,
  error,
  tooLarge,
  inputRef,
}: SendToChatViewProps) {
  const id = useId();
  const listId = `${id}-list`;
  const [active, setActive] = useState(0);
  const count = targets.length;
  // A new query or list starts from the top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the query or the list changes
  useEffect(() => setActive(0), [query, count]);
  const activeIndex = Math.min(active, Math.max(0, count - 1));
  const optionId = (i: number) => `${id}-opt-${i}`;
  const listed = status === "ready" && !tooLarge && count > 0;

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!listed) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setActive((activeIndex + d + count) % count);
    } else if (e.key === "Home" && e.ctrlKey) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End" && e.ctrlKey) {
      e.preventDefault();
      setActive(count - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const t = targets[activeIndex];
      if (t && !pendingId) onPick(t);
    }
  };

  // The active row stays in view as the arrows move.
  useEffect(() => {
    if (!listed) return;
    document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: "nearest" });
  });

  return (
    <div className="grid gap-3">
      <div className="relative">
        <Search
          aria-hidden
          className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground"
        />
        <Input
          ref={inputRef}
          role="combobox"
          aria-label="Search chats and people"
          aria-expanded={listed}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={listed ? optionId(activeIndex) : undefined}
          placeholder="Search chats and people"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={onKeyDown}
          className={cn("pl-9", FIELD)}
        />
      </div>
      {tooLarge ? (
        <p data-testid="file-send-too-large" className="px-1 py-6 text-center text-muted-foreground text-sm">
          {tooLarge}
        </p>
      ) : status === "loading" ? (
        <div role="status" aria-busy="true" aria-label="Loading your chats" className="grid gap-1">
          {SKELETONS.map((k) => (
            <Skeleton
              key={k}
              data-testid="send-target-skeleton"
              className="h-11 motion-reduce:animate-none"
            />
          ))}
        </div>
      ) : status === "error" ? (
        <div role="alert" className="grid justify-items-center gap-2 py-6 text-center text-sm">
          <p className="text-muted-foreground">Couldn't load your chats.</p>
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onRetry}>
            <RotateCcw />
            Try again
          </Button>
        </div>
      ) : (
        <div
          id={listId}
          role="listbox"
          aria-label="Chats"
          className="scrollbar-thin -mx-1 grid max-h-80 gap-px overflow-y-auto px-1"
        >
          {count === 0 ? (
            <p className="px-1 py-6 text-center text-muted-foreground text-sm">
              No chats match “{query.trim()}”.
            </p>
          ) : (
            targets.map((t, i) => (
              <TargetRow
                key={t.conversationId}
                id={optionId(i)}
                target={t}
                active={i === activeIndex}
                pending={pendingId === t.conversationId}
                waiting={pendingId !== null && pendingId !== t.conversationId}
                onHover={() => setActive(i)}
                onPick={() => {
                  if (!pendingId) onPick(t);
                }}
              />
            ))
          )}
        </div>
      )}
      <InlineError message={error} testId="file-send-error" />
    </div>
  );
}

function TargetRow({
  id,
  target: t,
  active,
  pending,
  waiting,
  onHover,
  onPick,
}: {
  id: string;
  target: SendTarget;
  active: boolean;
  pending: boolean;
  waiting: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  const kind = t.kind === "agent_chat" ? (t.agentName ?? "Agent") : KIND_LABEL[t.kind];
  return (
    <button
      type="button"
      role="option"
      id={id}
      tabIndex={-1}
      aria-selected={active}
      aria-disabled={waiting || undefined}
      aria-busy={pending || undefined}
      data-testid="send-target"
      data-kind={t.kind}
      // The search field keeps focus (aria-activedescendant).
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={onHover}
      onClick={onPick}
      className={cn(
        "flex h-11 w-full min-w-0 items-center gap-3 rounded-lg px-2 text-left outline-none transition-colors",
        active ? "bg-accent" : "hover:bg-accent/60",
        waiting && "opacity-60",
      )}
    >
      <TargetIcon target={t} />
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-medium text-sm">
          {t.kind === "channel"
            ? `# ${t.title}`
            : t.kind === "agent_chat"
              ? `${t.emoji ?? ""} ${t.title}`
              : t.title}
        </span>
        <span className="truncate text-muted-foreground text-xs">{kind}</span>
      </span>
      {pending ? <Spinner className="shrink-0 text-muted-foreground" /> : null}
    </button>
  );
}

function TargetIcon({ target: t }: { target: SendTarget }) {
  if (t.avatar) {
    return (
      <PrincipalAvatar
        kind={t.avatar.kind}
        name={t.title}
        avatarUrl={t.avatar.avatarUrl}
        seed={t.avatar.id}
        className="size-7"
      />
    );
  }
  const Icon = t.kind === "group" ? Users : t.kind === "channel" ? Hash : null;
  return (
    <span
      aria-hidden
      className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
    >
      {Icon ? <Icon className="size-4" /> : <span className="text-[15px] leading-none">{t.emoji}</span>}
    </span>
  );
}

// ---------------------------------------------------------------- the dialog (data)

interface Feed {
  pending: boolean;
  error: boolean;
  agentName: string;
  chats: AgentChatSummary[];
}

/** One personal agent's first page of chats, reported up (hooks can't run in a loop over the agents). */
function AgentChatsFeed({
  agentId,
  agentName,
  onChange,
}: {
  agentId: string;
  agentName: string;
  onChange: (agentId: string, feed: Feed | null) => void;
}) {
  const q = useAgentChats(agentId);
  const { pinned, chats } = useMemo(() => flattenAgentChats(q.data), [q.data]);
  useEffect(() => {
    onChange(agentId, { pending: q.isPending, error: q.isError, agentName, chats: [...pinned, ...chats] });
  }, [agentId, agentName, onChange, q.isPending, q.isError, pinned, chats]);
  useEffect(() => () => onChange(agentId, null), [agentId, onChange]);
  return null;
}

export interface SendToChatDialogProps {
  open: boolean;
  /** The file's size: above the attachment limit the list is replaced by the size sentence. */
  size: number;
  /** Adds the file to that chat's composer (the runner); a rejection shows inline. Resolving closes the dialog. */
  onPick: (target: SendTarget) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}

export function SendToChatDialog(props: SendToChatDialogProps) {
  if (!props.open) return null;
  return <SendToChatBody {...props} />;
}

function SendToChatBody({ size, onPick, onOpenChange, returnFocus }: SendToChatDialogProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const channels = useChannels();
  const dms = useDms();
  const agents = usePersonalAgents();
  const config = useAttachmentsConfig();
  const [feeds, setFeeds] = useState<Record<string, Feed>>({});
  const [query, setQuery] = useState("");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onFeed = useCallback((agentId: string, feed: Feed | null) => {
    setFeeds((prev) => {
      if (feed === null) {
        const { [agentId]: _gone, ...rest } = prev;
        return rest;
      }
      return { ...prev, [agentId]: feed };
    });
  }, []);

  const bots = agents.data?.bots ?? [];
  const feedList = bots.map((b) => feeds[b.id]);
  // The Bots module off answers 403 for the agents: there are simply no agent chats.
  const loading =
    channels.isPending ||
    dms.isPending ||
    agents.isPending ||
    feedList.some((f) => f === undefined || f.pending);
  const failed = channels.isError && dms.isError && (agents.isError || feedList.every((f) => f?.error));

  const targets = useMemo(
    () =>
      sendTargets(
        {
          channels: channels.data?.channels,
          dms: dms.data?.dms,
          agentChats: Object.values(feeds).map((f) => ({ agentName: f.agentName, chats: f.chats })),
        },
        query,
      ),
    [channels.data, dms.data, feeds, query],
  );

  const maxBytes = config.data?.maxBytes;
  const tooLarge =
    maxBytes !== undefined && size > maxBytes
      ? `This file is larger than ${formatBytes(maxBytes)}, the most a message can carry.`
      : null;

  const pick = (target: SendTarget) => {
    if (pendingId) return;
    setPendingId(target.conversationId);
    setError(null);
    onPick(target).then(
      () => {
        setPendingId(null);
        onOpenChange(false);
      },
      (err: unknown) => {
        setPendingId(null);
        setError(rejectionText(err, "Couldn't add the file. Try again."));
      },
    );
  };

  const retry = () => {
    if (channels.isError) void channels.refetch();
    if (dms.isError) void dms.refetch();
    if (agents.isError) void agents.refetch();
  };

  return (
    <Dialog open onOpenChange={(o) => !pendingId && onOpenChange(o)}>
      <DialogContent data-testid="file-send-dialog" initialFocus={inputRef} finalFocus={returnFocus}>
        {bots.map((b) => (
          <AgentChatsFeed key={b.id} agentId={b.id} agentName={b.name} onChange={onFeed} />
        ))}
        <DialogHeader>
          <DialogTitle>Send to a chat</DialogTitle>
          <DialogDescription className="text-[13px]">
            It's added to a message you can still edit before sending.
          </DialogDescription>
        </DialogHeader>
        <SendToChatView
          status={loading ? "loading" : failed ? "error" : "ready"}
          targets={targets}
          query={query}
          onQueryChange={(q) => {
            setQuery(q);
            setError(null);
          }}
          onRetry={retry}
          onPick={pick}
          pendingId={pendingId}
          error={error}
          tooLarge={tooLarge}
          inputRef={inputRef}
        />
      </DialogContent>
    </Dialog>
  );
}
