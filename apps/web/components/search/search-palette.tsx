"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
  type AgentChatSummary,
  type AiChatSummary,
  INTERNAL_SEARCH_LIMITS,
  type SearchChannel,
  type SearchPerson,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Clock,
  CornerDownLeft,
  Hash,
  Lock,
  MessageCircle,
  MessageSquareText,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { AgentChatGlyph } from "@/components/agent/agent-emoji-tile";
import { chatTitle, rowTime } from "@/components/agent/model";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useOpenDm } from "@/lib/bots-queries";
import { createDm } from "@/lib/chat-queries";
import { useMe } from "@/lib/queries";
import { hitPath, seeAllKind } from "@/lib/search-model";
import {
  readRecentSearches,
  rememberSearch,
  searchErrorMessage,
  useDebounced,
  useSearchHistoryOwner,
  useSearchOverview,
} from "@/lib/search-queries";
import { cn, relativeTime } from "@/lib/utils";
import { BestMatches, PaletteGroup, type RankedItem, rankedItems } from "./best-matches";
import { CardHitRow, FileHitRow, MemoryHitRow, SharedHitRow } from "./hit-rows";
import { MeaningNote } from "./meaning-note";
import { Snippet } from "./snippet";

// ---------------------------------------------------------------- context

interface PaletteState {
  open: boolean;
  /** Bumped on every open so the palette starts fresh. */
  session: number;
  initialQuery: string;
}

interface PaletteApi {
  open(q?: string): void;
  toggle(): void;
  close(): void;
}

const PaletteStateContext = createContext<PaletteState | null>(null);
const PaletteApiContext = createContext<PaletteApi | null>(null);

/** Holds the palette's open state for the shell (mount once, around `SearchPalette`). */
export function SearchPaletteProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<PaletteState>({ open: false, session: 0, initialQuery: "" });
  const apiValue = useMemo<PaletteApi>(
    () => ({
      open: (q = "") => setState((s) => ({ open: true, session: s.session + 1, initialQuery: q })),
      toggle: () =>
        setState((s) =>
          s.open ? { ...s, open: false } : { open: true, session: s.session + 1, initialQuery: "" },
        ),
      close: () => setState((s) => ({ ...s, open: false })),
    }),
    [],
  );
  return (
    <PaletteApiContext.Provider value={apiValue}>
      <PaletteStateContext.Provider value={state}>{children}</PaletteStateContext.Provider>
    </PaletteApiContext.Provider>
  );
}

/** Opens the ⌘K palette (optionally prefilled). */
export function useSearchPalette(): PaletteApi {
  const ctx = useContext(PaletteApiContext);
  if (!ctx) throw new Error("useSearchPalette must be used inside SearchPaletteProvider");
  return ctx;
}

// ---------------------------------------------------------------- items

type Item =
  | { key: string; type: "recent"; query: string }
  | RankedItem
  | { key: string; type: "person"; person: SearchPerson }
  | { key: string; type: "channel"; channel: SearchChannel }
  | { key: string; type: "aiChat"; chat: AiChatSummary }
  | { key: string; type: "agentChat"; chat: AgentChatSummary; agentName: string };

const limit = INTERNAL_SEARCH_LIMITS.perSection;
// Distinct paths in different scripts must never share a combobox option id.
const optionId = (base: string, index: number) => `${base}-row-${index}`;

/**
 * Where an option opens, or null for the options that do something else (a recent search fills the input, a person
 * opens their card or the DM). A message opens at its permalink (an agent chat's at `/agent/c/<id>?m=`, 07.23), an AI
 * chat at its page, an agent chat at `/agent/c/<id>` (its agent comes from the API, UI-SPEC § 9.3).
 */
export function paletteItemPath(item: Item): string | null {
  switch (item.type) {
    case "message":
      return hitPath({ kind: "message", hit: item.hit });
    case "card":
      return hitPath({ kind: "card", hit: item.hit });
    case "file":
      return hitPath({ kind: "file", hit: item.hit });
    case "shared":
      return hitPath({ kind: "shared", hit: item.hit });
    case "memory":
      return hitPath({ kind: "memory", hit: item.hit });
    case "channel":
      return `/chat/${item.channel.id}`;
    case "aiChat":
      return `/chat/ai/${item.chat.id}`;
    case "agentChat":
      return `/agent/c/${encodeURIComponent(item.chat.id)}`;
    default:
      return null;
  }
}

/** ⌘K command palette: messages, people and channels the caller can read (CHAT-11). Mounted once in AppShell. */
export function SearchPalette() {
  const state = useContext(PaletteStateContext);
  const api = useSearchPalette();
  if (!state) throw new Error("SearchPalette must be used inside SearchPaletteProvider");
  return (
    <DialogPrimitive.Root open={state.open} onOpenChange={(open) => (open ? api.open() : api.close())}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none" />
        <DialogPrimitive.Popup
          data-testid="search-palette"
          aria-label="Search"
          className={cn(
            "fixed z-50 flex flex-col overflow-hidden bg-background shadow-2xl outline-none",
            // 390: a full-screen sheet; md+: a top-centred command palette.
            "inset-0",
            "md:inset-auto md:top-[12vh] md:left-1/2 md:max-h-[min(600px,76vh)] md:w-[min(640px,calc(100vw-2rem))] md:-translate-x-1/2 md:rounded-xl md:border",
            "transition-[transform,opacity] duration-150 ease-out data-ending-style:opacity-0 data-starting-style:opacity-0 md:data-starting-style:scale-[0.98] md:data-ending-style:scale-[0.98] motion-reduce:transition-none",
          )}
        >
          <DialogPrimitive.Title className="sr-only">Search</DialogPrimitive.Title>
          {state.open ? (
            <PaletteBody key={state.session} initialQuery={state.initialQuery} onClose={api.close} />
          ) : null}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

type PaletteProps = { initialQuery: string; onClose: () => void };

export function PaletteBody(props: PaletteProps) {
  const owner = useSearchHistoryOwner();
  return <MemberPalette key={owner} {...props} owner={owner} />;
}

function MemberPalette({ initialQuery, onClose, owner }: PaletteProps & { owner: string | null }) {
  const router = useRouter();
  const base = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState(initialQuery);
  const [recent, setRecent] = useState<string[]>([]);
  const [active, setActive] = useState(0);
  /** A person picked from the People section (humans show their card; Plan 07 adds "Message"). */
  const [profile, setProfile] = useState<SearchPerson | null>(null);
  const debounced = useDebounced(q);
  const query = debounced.trim();
  const overview = useSearchOverview(query);
  const openDm = useOpenDm();

  useEffect(() => {
    setRecent(readRecentSearches(owner));
    // Focus after the popup mounted (Base UI focuses the popup itself first).
    const t = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(t);
  }, [owner]);

  const typing = q.trim() !== query;
  const loading = !!q.trim() && (typing || overview.isFetching);
  const failed = !!q.trim() && !typing && overview.isError;
  const data = query && !failed ? overview.data : undefined;
  const items = useMemo<Item[]>(() => {
    if (!q.trim()) return recent.map((r) => ({ key: `recent:${r}`, type: "recent" as const, query: r }));
    if (!data) return [];
    return [
      ...rankedItems(data),
      ...data.people.slice(0, limit).map((person) => ({
        key: `p:${person.kind}:${person.id}`,
        type: "person" as const,
        person,
      })),
      ...data.channels
        .slice(0, limit)
        .map((channel) => ({ key: `c:${channel.id}`, type: "channel" as const, channel })),
      // The member's own AI chats (05-10): only ever theirs, after the shared results.
      ...(data.aiChats ?? [])
        .slice(0, limit)
        .map((chat) => ({ key: `a:${chat.id}`, type: "aiChat" as const, chat })),
      // 07.23 (UI-SPEC § 9.3): the member's own agent chats, last; absent from older servers.
      ...(data.agentChats ?? []).slice(0, limit).map(({ chat, agentName }) => ({
        key: `g:${chat.id}`,
        type: "agentChat" as const,
        chat,
        agentName,
      })),
    ];
  }, [q, recent, data]);

  // Keep the active row valid and visible as results change.
  useEffect(() => {
    setActive((a) => (items.length === 0 ? 0 : Math.min(a, items.length - 1)));
  }, [items.length]);
  const activeId = !profile && items[active] ? optionId(base, active) : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const go = useCallback(
    (path: string) => {
      rememberSearch(q, owner);
      onClose();
      router.push(path);
    },
    [q, owner, onClose, router],
  );

  const run = useCallback(
    (item: Item) => {
      switch (item.type) {
        case "recent":
          setQ(item.query);
          inputRef.current?.focus();
          return;
        case "message":
        case "card":
        case "file":
        case "shared":
        case "memory":
        case "channel":
        case "aiChat":
        case "agentChat": {
          const path = paletteItemPath(item);
          if (path) go(path);
          return;
        }
        case "person":
          if (item.person.kind === "agent") {
            openDm.mutate(item.person.id, { onSuccess: (r) => go(`/chat/dm/${r.dmId}`) });
          } else {
            setProfile(item.person);
          }
          return;
      }
    },
    [go, openDm],
  );

  const seeAll = () => {
    const kind = seeAllKind(typing || overview.isPlaceholderData ? undefined : data);
    go(`/search?q=${encodeURIComponent(q.trim())}${kind === "messages" ? "" : `&kind=${kind}`}`);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (profile) {
      if (e.key === "Backspace" && !q) setProfile(null);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((a) => (a + step + items.length) % items.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      const item = items[active];
      if (item) {
        e.preventDefault();
        run(item);
      }
    }
  };

  const sections: Array<{ title: string; type: "best" | Item["type"]; testId?: string }> = q.trim()
    ? [
        { title: "Best matches", type: "best" },
        { title: "Messages", type: "message" },
        { title: "Cards", type: "card", testId: "search-section-cards" },
        { title: "Files", type: "file", testId: "search-section-files" },
        { title: "Shared with me", type: "shared", testId: "search-section-shared" },
        { title: "Memory", type: "memory", testId: "search-section-memory" },
        { title: "People", type: "person" },
        { title: "Channels", type: "channel" },
        { title: "AI chats", type: "aiChat" },
        { title: "Agent chats", type: "agentChat", testId: "search-section-agent-chats" },
      ]
    : [{ title: "Recent searches", type: "recent" }];
  const expanded = !profile && items.length > 0;
  const listboxId = `${base}-list`;

  return (
    <>
      <div className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:h-[52px] md:px-4">
        <Search className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
        <input
          ref={inputRef}
          data-testid="search-input"
          role="combobox"
          aria-expanded={expanded}
          aria-controls={expanded ? listboxId : undefined}
          aria-activedescendant={activeId}
          aria-label="Search messages, files, people and more"
          placeholder="Search messages, files, people and more"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
            setProfile(null);
          }}
          onKeyDown={onKeyDown}
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          className="h-full min-w-0 flex-1 bg-transparent text-base outline-none md:text-[15px] placeholder:text-muted-foreground/70"
        />
        {loading ? <Spinner className="text-muted-foreground" /> : null}
        {q ? (
          <button
            type="button"
            data-testid="search-clear"
            aria-label="Clear search"
            onClick={() => {
              setQ("");
              inputRef.current?.focus();
            }}
            className="relative inline-flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-md:after:absolute max-md:after:-inset-x-1.5 max-md:after:-inset-y-1.5"
          >
            <X className="size-4" />
          </button>
        ) : null}
        <DialogPrimitive.Close
          aria-label="Close search"
          className="relative inline-flex h-8 items-center rounded-md px-2 font-medium text-muted-foreground text-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-1.5 md:hidden"
        >
          Cancel
        </DialogPrimitive.Close>
        <kbd className="hidden rounded border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground md:inline">
          Esc
        </kbd>
      </div>

      <div
        role="region"
        aria-label="Search preview"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the list's options use aria-activedescendant, so the scrolling region needs its own tab stop.
        tabIndex={0}
        aria-busy={loading}
        className={cn(
          "scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2 outline-none transition-opacity focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/40 motion-reduce:transition-none",
          !!q.trim() && (typing || overview.isPlaceholderData) && "opacity-70",
        )}
      >
        {profile ? (
          <ProfileCard
            person={profile}
            onBack={() => {
              // Move focus to the field before the Back button unmounts: otherwise the dialog restores focus to
              // the popup (again on the next frame) and the next keystrokes are lost.
              inputRef.current?.focus();
              setProfile(null);
            }}
            onMessage={go}
          />
        ) : failed ? (
          <div className="grid justify-items-center gap-2 px-3 py-8 text-center text-muted-foreground text-sm">
            <p role="alert">{searchErrorMessage(overview.error)}</p>
            <Button
              size="sm"
              variant="outline"
              className="max-lg:min-h-11"
              onClick={() => {
                inputRef.current?.focus();
                void overview.refetch();
              }}
            >
              Retry
            </Button>
          </div>
        ) : !q.trim() && recent.length === 0 ? (
          <EmptyHint />
        ) : q.trim() && data && items.length === 0 && !typing ? (
          <p data-testid="search-empty" className="px-3 py-10 text-center text-muted-foreground text-sm">
            No results for “{query}”. Try fewer or different words.
          </p>
        ) : expanded ? (
          <div id={listboxId} role="listbox" aria-label="Search results">
            {sections.map((s) => {
              const rows = items.filter(
                (item) => ("best" in item && item.best ? "best" : item.type) === s.type,
              );
              if (rows.length === 0) return null;
              const options = rows.map((item) => {
                const index = items.indexOf(item);
                return (
                  <Row
                    key={item.key}
                    id={optionId(base, index)}
                    item={item}
                    active={index === active}
                    onHover={() => setActive(index)}
                    onSelect={() => run(item)}
                  />
                );
              });
              return s.type === "best" ? (
                <BestMatches key={s.type}>{options}</BestMatches>
              ) : (
                <PaletteGroup key={s.type} title={s.title} testId={s.testId}>
                  {options}
                </PaletteGroup>
              );
            })}
          </div>
        ) : null}
      </div>

      {expanded && data?.meaning && !loading && !failed && q.trim() ? <MeaningNote /> : null}
      {q.trim() && !profile ? (
        <button
          type="button"
          data-testid="search-see-all"
          onClick={seeAll}
          className="flex shrink-0 items-center gap-2 border-t max-lg:min-h-11 px-4 py-3 text-left font-medium text-primary text-sm outline-none hover:bg-accent/60 focus-visible:bg-accent/60 md:py-2.5"
        >
          <Search className="size-4" aria-hidden />
          <span className="min-w-0 flex-1 truncate">See all results for “{q.trim()}”</span>
          <ArrowRight className="size-4" aria-hidden />
        </button>
      ) : null}
      <div className="hidden shrink-0 items-center gap-4 border-t px-4 py-2 text-[11px] text-muted-foreground md:flex">
        <span className="flex items-center gap-1">
          <kbd className="rounded border bg-muted px-1 font-mono">↑</kbd>
          <kbd className="rounded border bg-muted px-1 font-mono">↓</kbd> to navigate
        </span>
        <span className="flex items-center gap-1">
          <kbd className="inline-flex items-center rounded border bg-muted px-1 font-mono">
            <CornerDownLeft className="size-3" />
          </kbd>
          to open
        </span>
      </div>
    </>
  );
}

/** A member's card inside the palette, with "Message" to open (or create) the DM with them (CHAT-04). */
function ProfileCard({
  person,
  onBack,
  onMessage,
}: {
  person: SearchPerson;
  onBack: () => void;
  onMessage: (path: string) => void;
}) {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const [busy, setBusy] = useState(false);
  const self = person.kind === "user" && person.id === me.data?.user.id;
  const message = async () => {
    setBusy(true);
    try {
      const dm = await createDm(qc, [{ kind: person.kind, id: person.id }]);
      onMessage(`/chat/dm/${dm.id}`);
    } catch (err) {
      toast.error(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <div data-testid="search-profile" className="px-2 py-2">
      <button
        type="button"
        onClick={onBack}
        className="mb-3 inline-flex items-center max-lg:min-h-11 gap-1.5 rounded-md px-2 py-1 text-muted-foreground text-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        <ArrowLeft className="size-4" /> Back to results
      </button>
      <div className="flex items-center gap-4 rounded-xl border bg-card p-4">
        <PrincipalAvatar
          kind={person.kind}
          name={person.displayName}
          avatarUrl={person.avatarUrl}
          seed={person.id}
          className="size-14 text-lg"
        />
        <div className="min-w-0">
          <p className="truncate font-semibold text-base">{person.displayName}</p>
          <p className="truncate text-muted-foreground text-sm">@{person.handle}</p>
          {person.subtitle ? <p className="mt-1 truncate text-sm">{person.subtitle}</p> : null}
        </div>
      </div>
      {self ? null : (
        <Button
          className="mt-3 w-full max-lg:min-h-11 sm:w-auto"
          data-testid="search-profile-message"
          disabled={busy}
          onClick={() => void message()}
        >
          {busy ? <Spinner /> : <MessageCircle />}
          Message
        </Button>
      )}
    </div>
  );
}

function EmptyHint() {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Search className="size-5" />
      </span>
      <p className="font-medium text-sm">Search your workspace</p>
      <p className="max-w-xs text-muted-foreground text-xs">
        Messages, files, memory, people and channels you can open. Accents are optional, in Spanish or
        English.
      </p>
    </div>
  );
}

function Row({
  id,
  item,
  active,
  onHover,
  onSelect,
}: {
  id: string;
  item: Item;
  active: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  const common = {
    id,
    role: "option" as const,
    "aria-selected": active,
    "data-active": active ? "true" : undefined,
    onMouseMove: onHover,
    // Keep focus in the input (keyboard flow); the click still selects.
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
    onClick: onSelect,
    className: cn(
      "flex w-full cursor-pointer items-start gap-3 rounded-lg px-2.5 py-2 text-left outline-none",
      item.type === "message"
        ? "max-md:min-h-[72px]"
        : item.type === "recent"
          ? "max-lg:min-h-11"
          : "max-md:min-h-14",
      active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
    ),
  };
  switch (item.type) {
    case "recent":
      return (
        <div {...common} data-testid="search-recent">
          <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate text-sm">{item.query}</span>
        </div>
      );
    case "card":
      return <CardHitRow hit={item.hit} size="palette" option={common} best={item.best} />;
    case "file":
      return <FileHitRow hit={item.hit} size="palette" option={common} best={item.best} />;
    case "shared":
      return <SharedHitRow hit={item.hit} size="palette" option={common} best={item.best} />;
    case "memory":
      return <MemoryHitRow hit={item.hit} size="palette" option={common} best={item.best} />;
    case "message": {
      const { hit } = item;
      const c = hit.conversation;
      return (
        <div {...common} data-testid="search-result" data-kind="message" data-message-id={hit.messageId}>
          <span
            className={cn(
              "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md",
              c.kind === "ai_chat"
                ? "bg-brand-soft text-brand-soft-foreground"
                : "bg-muted text-muted-foreground",
            )}
          >
            {c.kind === "ai_chat" ? (
              <Sparkles className="size-4" aria-hidden />
            ) : (
              <MessageSquareText className="size-4" aria-hidden />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
              <span className="truncate font-medium text-foreground/80">
                {item.best ? "Message · " : null}
                {c.label}
              </span>
              {c.archived ? (
                <span className="shrink-0 rounded bg-muted px-1 text-[10px]">archived</span>
              ) : null}
              <span aria-hidden>·</span>
              <span className="truncate">{hit.author.displayName}</span>
              {hit.threadRootId ? <span className="shrink-0">· in thread</span> : null}
              <span className="ml-auto shrink-0 pl-2 tabular-nums">{relativeTime(hit.createdAt)}</span>
            </span>
            <Snippet text={hit.snippet} className="mt-0.5 line-clamp-2 block text-[13.5px] leading-snug" />
          </span>
        </div>
      );
    }
    case "person": {
      const { person } = item;
      return (
        <div {...common} data-testid="search-result" data-kind="person" data-person-id={person.id}>
          <PrincipalAvatar
            kind={person.kind}
            name={person.displayName}
            avatarUrl={person.avatarUrl}
            seed={person.id}
            className="size-7"
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate font-medium text-sm">{person.displayName}</span>
              <span className="truncate text-muted-foreground text-xs">@{person.handle}</span>
              {person.kind === "agent" ? (
                <span className="shrink-0 rounded bg-brand-soft px-1 font-medium text-[10px] text-brand-soft-foreground">
                  BOT
                </span>
              ) : null}
            </span>
            {person.subtitle ? (
              <span className="block truncate text-muted-foreground text-xs">{person.subtitle}</span>
            ) : null}
          </span>
        </div>
      );
    }
    case "aiChat": {
      const { chat } = item;
      return (
        <div {...common} data-testid="search-result" data-kind="ai_chat" data-chat-id={chat.id}>
          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-soft-foreground">
            <Sparkles className="size-4" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate font-medium text-sm">{chat.title}</span>
              {chat.archived ? (
                <span className="shrink-0 rounded bg-muted px-1 text-[10px]">archived</span>
              ) : null}
            </span>
            <span className="block truncate text-muted-foreground text-xs">
              Your AI chat{chat.lastModelLabel ? ` · ${chat.lastModelLabel}` : ""} ·{" "}
              {relativeTime(chat.lastActivityAt)}
            </span>
          </span>
        </div>
      );
    }
    case "agentChat": {
      const { chat, agentName } = item;
      const caption = `${agentName} · ${rowTime(chat.lastActivityAt, Date.now()).short}${chat.archived ? " · Archived" : ""}`;
      return (
        <div {...common} data-testid="search-result" data-kind="agent_chat" data-chat-id={chat.id}>
          <span
            aria-hidden
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md text-[16px] leading-none"
          >
            <AgentChatGlyph emoji={chat.emoji} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] leading-5">{chatTitle(chat)}</span>
            <span className="block truncate text-[12px] text-muted-foreground leading-4">{caption}</span>
          </span>
        </div>
      );
    }
    case "channel": {
      const { channel } = item;
      const Icon = channel.visibility === "private" ? Lock : Hash;
      return (
        <div {...common} data-testid="search-result" data-kind="channel" data-channel-id={channel.id}>
          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <Icon className="size-4" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate font-medium text-sm">{channel.name}</span>
              {channel.archived ? (
                <span className="shrink-0 rounded bg-muted px-1 text-[10px]">archived</span>
              ) : null}
            </span>
            <span className="block truncate text-muted-foreground text-xs">
              {channel.memberCount} {channel.memberCount === 1 ? "member" : "members"}
              {channel.isMember ? " · joined" : ""}
              {channel.topic ? ` · ${channel.topic}` : ""}
            </span>
          </span>
        </div>
      );
    }
  }
}
