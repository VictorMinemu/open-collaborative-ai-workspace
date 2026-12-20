"use client";

import {
  type ChannelList,
  INTERNAL_SEARCH_LIMITS,
  type SearchMessageHit,
  type SearchPerson,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Hash, Lock, MessageCircle, Search, SearchX, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useOpenDm } from "@/lib/bots-queries";
import { chatKeys, createDm, useDms } from "@/lib/chat-queries";
import { useMe } from "@/lib/queries";
import {
  filtersForKind,
  hitPath,
  kindCountText,
  kindFromParam,
  kindWords,
  type SearchKind,
} from "@/lib/search-model";
import {
  rememberSearch,
  type SearchFilters,
  type SearchPage,
  searchErrorMessage,
  useDebounced,
  useSearchHistoryOwner,
  useSearchKind,
} from "@/lib/search-queries";
import { formatDate, relativeTime } from "@/lib/utils";
import { CardHitRow, FileHitRow, MemoryHitRow, SharedHitRow } from "./hit-rows";
import { KindChips } from "./kind-chips";
import { Empty, KindEmpty } from "./kind-empty";
import { MeaningNote } from "./meaning-note";
import { boardChannels, type FilterValues, SearchFilterBar } from "./search-filters";
import { Snippet } from "./snippet";

const FILTER_KEYS = ["in", "from", "after", "before"] as const;

/** Reads the results page state from the URL (`q`, `in`, `from`, `after`, `before`). */
function filtersFrom(params: Pick<URLSearchParams, "get">): SearchFilters {
  const v = (k: string) => params.get(k)?.trim() || undefined;
  return { q: v("q") ?? "", in: v("in"), from: v("from"), after: v("after"), before: v("before") };
}

export function hrefFor(filters: SearchFilters, kind: SearchKind): string {
  const f = filtersForKind(kind, filters);
  const p = new URLSearchParams();
  if (f.q.trim()) p.set("q", f.q.trim());
  if (kind !== "messages") p.set("kind", kind);
  for (const k of FILTER_KEYS) {
    const value = f[k];
    if (value) p.set(k, value);
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** `/search`: the full results page, query and filters in the URL so results can be shared and revisited. */
export function SearchPageView() {
  const router = useRouter();
  const cache = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  const params = useSearchParams();
  const kind = kindFromParam(params.get("kind"));
  const urlFilters = filtersForKind(kind, filtersFrom(params));
  const [q, setQ] = useState(urlFilters.q);
  const debounced = useDebounced(q);
  const inputRef = useRef<HTMLInputElement>(null);

  // Typing replaces the URL's q (debounced); filters are written immediately.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the debounced text drives this
  useEffect(() => {
    if (debounced.trim() === urlFilters.q) return;
    router.replace(`${pathname}${hrefFor({ ...urlFilters, q: debounced }, kind)}`, { scroll: false });
  }, [debounced]);

  // Back/forward or a palette "See all" while on the page: the input follows the URL.
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the URL only
  useEffect(() => {
    if (urlFilters.q !== debounced.trim()) setQ(urlFilters.q);
  }, [urlFilters.q]);

  const setFilters = (next: FilterValues) =>
    router.replace(`${pathname}${hrefFor({ ...urlFilters, ...next, q: urlFilters.q }, kind)}`, {
      scroll: false,
    });

  const setKind = (next: SearchKind) => {
    if (next === kind) return;
    const filters = { ...urlFilters, q };
    if (next === "cards" && filters.in) {
      const channels = cache.getQueryData<ChannelList>(chatKeys.channels)?.channels;
      if (channels && !boardChannels(channels).some((c) => c.id === filters.in)) delete filters.in;
    }
    scrollRef.current?.scrollTo({ top: 0 });
    router.replace(`${pathname}${hrefFor(filters, next)}`, { scroll: false });
  };
  const label = `Search ${kind === "ai_chats" ? "AI chats" : kindWords[kind].label.toLowerCase()}`;

  const historyOwner = useSearchHistoryOwner();
  useEffect(() => {
    if (urlFilters.q) rememberSearch(urlFilters.q, historyOwner);
  }, [urlFilters.q, historyOwner]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <PageHeader
        title="Search"
        icon={<Search />}
        description="Messages, cards, files and memory you can open"
      />
      <div ref={scrollRef} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 pt-4 pb-10 sm:px-6">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-[18px] -translate-y-1/2 text-muted-foreground" />
            <input
              ref={inputRef}
              data-testid="search-page-input"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={label}
              aria-label={label}
              maxLength={200}
              enterKeyHint="search"
              autoComplete="off"
              spellCheck={false}
              className="h-11 w-full rounded-lg border border-input bg-background pr-10 pl-10 text-base shadow-xs outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 md:text-[15px] dark:bg-input/25"
            />
            {q ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQ("");
                  inputRef.current?.focus();
                }}
                className="absolute top-1/2 right-1.5 inline-flex size-8 max-lg:right-0 max-lg:size-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            ) : null}
          </div>
          <div className="mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
            <KindChips kind={kind} onChange={setKind} />
            <SearchFilterBar
              kind={kind}
              value={{
                in: urlFilters.in,
                from: urlFilters.from,
                after: urlFilters.after,
                before: urlFilters.before,
              }}
              onChange={setFilters}
            />
          </div>
          <div className="mt-5">
            {urlFilters.q ? (
              <SearchResults
                filters={urlFilters}
                kind={kind}
                onClear={() => router.replace(`${pathname}${hrefFor({ q }, kind)}`, { scroll: false })}
              />
            ) : (
              <Empty
                icon={<Search className="size-5" />}
                title="Search your workspace"
                body="Type a few words. Accents are optional, in Spanish or English; narrow down with the kinds, In, From and Date."
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Consecutive hits of the same conversation share one header (results stay newest first). */
function groupByConversation(hits: SearchMessageHit[]) {
  const groups: Array<{
    key: string;
    conversation: SearchMessageHit["conversation"];
    hits: SearchMessageHit[];
  }> = [];
  for (const h of hits) {
    const last = groups[groups.length - 1];
    if (last && last.conversation.id === h.conversation.id) last.hits.push(h);
    else groups.push({ key: `${h.conversation.id}:${h.messageId}`, conversation: h.conversation, hits: [h] });
  }
  return groups;
}

function MessageGroups({ pages }: { pages: SearchPage[] }) {
  const groups = useMemo(
    () =>
      groupByConversation(
        pages.flatMap((page) =>
          page.kind && page.kind !== "messages" ? [] : page.hits.slice(0, INTERNAL_SEARCH_LIMITS.pageSize),
        ),
      ),
    [pages],
  );
  return (
    <div className="grid gap-3">
      {groups.map((g) => {
        const Icon =
          g.conversation.kind === "channel"
            ? g.conversation.visibility === "private"
              ? Lock
              : Hash
            : g.conversation.kind === "ai_chat"
              ? Sparkles
              : MessageCircle;
        return (
          <section
            key={g.key}
            data-testid="search-page-group"
            data-kind={g.conversation.kind}
            className="overflow-hidden rounded-xl border bg-card"
          >
            <header className="flex items-center gap-1.5 border-b bg-muted/40 px-3.5 py-2 font-medium text-[13px]">
              <Icon className="size-3.5 text-muted-foreground" aria-hidden />
              <span className="truncate">
                {g.conversation.kind === "channel"
                  ? g.conversation.label.replace(/^#/, "")
                  : g.conversation.label}
              </span>
              {g.conversation.kind === "ai_chat" ? (
                <span className="rounded bg-brand-soft px-1 font-normal text-[10px] text-brand-soft-foreground">
                  AI chat
                </span>
              ) : null}
              {g.conversation.archived ? (
                <span className="rounded bg-muted px-1 font-normal text-[10px] text-muted-foreground">
                  archived
                </span>
              ) : null}
            </header>
            <ul className="divide-y">
              {g.hits.map((hit) => {
                const href = hitPath({ kind: "message", hit });
                const body = (
                  <>
                    <PrincipalAvatar
                      kind={hit.author.kind}
                      name={hit.author.displayName}
                      avatarUrl={hit.author.avatarUrl}
                      seed={hit.author.id}
                      className="mt-0.5 size-8"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="wrap-anywhere font-semibold text-sm">{hit.author.displayName}</span>
                        <time
                          dateTime={hit.createdAt}
                          title={formatDate(hit.createdAt)}
                          className="text-muted-foreground text-xs tabular-nums"
                        >
                          {relativeTime(hit.createdAt)}
                        </time>
                        {hit.threadRootId ? (
                          <span className="text-muted-foreground text-xs">in a thread</span>
                        ) : null}
                      </span>
                      <Snippet text={hit.snippet} className="mt-0.5 block text-sm leading-relaxed" />
                    </span>
                  </>
                );
                return (
                  <li key={hit.messageId}>
                    {href ? (
                      <Link
                        href={href}
                        data-testid="search-page-hit"
                        data-message-id={hit.messageId}
                        className="flex gap-3 px-3.5 py-3 outline-none transition-colors hover:bg-accent/50 focus-visible:bg-accent/60 motion-reduce:transition-none"
                      >
                        {body}
                      </Link>
                    ) : (
                      <div className="flex gap-3 px-3.5 py-3">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const rowClass =
  "flex w-full min-h-16 items-center gap-3 px-3.5 py-3 text-left outline-none hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

function PersonRow({ person }: { person: SearchPerson }) {
  const me = useMe({ enabled: false });
  const dms = useDms();
  const openDm = useOpenDm();
  const router = useRouter();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const message = async () => {
    setBusy(true);
    try {
      const id =
        person.kind === "agent"
          ? (await openDm.mutateAsync(person.id)).dmId
          : (await createDm(qc, [{ kind: "user", id: person.id }])).id;
      router.push(`/chat/dm/${id}`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const details = (
    <>
      <PrincipalAvatar
        kind={person.kind}
        name={person.displayName}
        avatarUrl={person.avatarUrl}
        seed={person.id}
        className="size-8"
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate font-semibold text-sm" title={person.displayName}>
            {person.displayName}
          </span>
          <span className="truncate text-muted-foreground text-xs" title={`@${person.handle}`}>
            @{person.handle}
          </span>
        </span>
        {person.subtitle ? (
          <span className="block truncate text-muted-foreground text-xs" title={person.subtitle}>
            {person.subtitle}
          </span>
        ) : null}
      </span>
    </>
  );
  if (person.kind === "agent") {
    const existing = dms.data?.dms.find(
      (dm) => dm.counterpart.kind === "agent" && dm.counterpart.id === person.id,
    );
    return existing ? (
      <Link
        href={`/chat/dm/${existing.id}`}
        data-testid="search-page-hit"
        data-kind="agent"
        className={rowClass}
      >
        {details}
      </Link>
    ) : (
      <button
        type="button"
        className={rowClass}
        data-testid="search-page-hit"
        data-kind="agent"
        disabled={busy}
        onClick={() => void message()}
      >
        {details}
        {busy ? <Spinner /> : null}
      </button>
    );
  }
  return (
    <div
      className="flex min-h-16 items-center gap-3 px-3.5 py-3"
      data-testid="search-page-hit"
      data-kind="person"
    >
      {details}
      {me.data && me.data.user.id !== person.id ? (
        <Button
          variant="outline"
          size="sm"
          className="max-lg:h-11"
          data-testid="search-person-message"
          aria-label={`Message ${person.displayName}`}
          disabled={busy}
          onClick={() => void message()}
        >
          {busy ? <Spinner /> : null}Message
        </Button>
      ) : null}
    </div>
  );
}

function PageRows({ page }: { page: SearchPage }) {
  const size = INTERNAL_SEARCH_LIMITS.pageSize;
  switch (page.kind) {
    case "cards":
      return page.hits.slice(0, size).map((hit) => (
        <li key={hit.id}>
          <CardHitRow size="page" hit={hit} />
        </li>
      ));
    case "files":
      return [
        ...page.hits.slice(0, size).map((hit) => (
          <li key={`${hit.source}:${hit.id}`}>
            <FileHitRow size="page" hit={hit} />
          </li>
        )),
        ...(page.sharedFiles ?? []).map((hit) => (
          <li key={`shared:${hit.ref.itemId}`}>
            <SharedHitRow size="page" hit={hit} />
          </li>
        )),
      ].slice(0, size);
    case "memory":
      return page.hits.slice(0, size).map((hit) => (
        <li key={`${hit.scopeId}/${hit.path}`}>
          <MemoryHitRow size="page" hit={hit} />
        </li>
      ));
    case "people":
      return page.hits.slice(0, size).map((person) => (
        <li key={`${person.kind}:${person.id}`}>
          <PersonRow person={person} />
        </li>
      ));
    case "channels":
      return page.hits.slice(0, size).map((channel) => {
        const Icon = channel.visibility === "private" ? Lock : Hash;
        return (
          <li key={channel.id}>
            <Link
              href={`/chat/${channel.id}`}
              data-testid="search-page-hit"
              data-kind="channel"
              data-id={channel.id}
              className={rowClass}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <Icon aria-hidden className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-sm" title={channel.name}>
                  {channel.name}
                  {channel.archived ? " · archived" : ""}
                </span>
                <span
                  className="block truncate text-muted-foreground text-xs tabular-nums"
                  title={channel.topic ?? undefined}
                >
                  {channel.memberCount.toLocaleString("en")}{" "}
                  {channel.memberCount === 1 ? "member" : "members"}
                  {channel.isMember ? " · joined" : ""}
                  {channel.topic ? ` · ${channel.topic}` : ""}
                </span>
              </span>
            </Link>
          </li>
        );
      });
    case "ai_chats":
      return page.hits.slice(0, size).map((chat) => (
        <li key={chat.id}>
          <Link
            href={`/chat/ai/${chat.id}`}
            data-testid="search-page-hit"
            data-kind="ai_chat"
            data-id={chat.id}
            className={rowClass}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-soft-foreground">
              <Sparkles aria-hidden className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-sm" title={chat.title}>
                {chat.title}
                {chat.archived ? " · archived" : ""}
              </span>
              <span className="block truncate text-muted-foreground text-xs">
                Your AI chat{chat.lastModelLabel ? ` · ${chat.lastModelLabel}` : ""} ·{" "}
                <time dateTime={chat.lastActivityAt} title={formatDate(chat.lastActivityAt)}>
                  {relativeTime(chat.lastActivityAt)}
                </time>
              </span>
            </span>
          </Link>
        </li>
      ));
    case "messages":
      return null;
  }
}

export function SearchResults({
  filters,
  kind = "messages",
  onClear,
}: {
  filters: SearchFilters;
  kind?: SearchKind;
  onClear?: () => void;
}) {
  const res = useSearchKind(kind, filters);
  if (res.isPending)
    return (
      <div className="grid gap-3" aria-busy>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-20 w-full rounded-xl" />
        ))}
      </div>
    );
  if (!res.data || (res.isError && !res.isFetchNextPageError))
    return (
      <Empty
        icon={<SearchX className="size-5" aria-hidden />}
        title="Search failed"
        body={searchErrorMessage(res.error)}
        action={
          <Button size="sm" variant="outline" className="max-lg:min-h-11" onClick={() => void res.refetch()}>
            Try again
          </Button>
        }
      />
    );
  const { pages, pageParams } = res.data;
  const count = pages.reduce(
    (n, page) =>
      n +
      Math.min(
        page.hits.length + (page.kind === "files" ? (page.sharedFiles?.length ?? 0) : 0),
        INTERNAL_SEARCH_LIMITS.pageSize,
      ),
    0,
  );
  if (!count) return <KindEmpty kind={kind} filters={filters} onClear={onClear} />;
  return (
    <div data-testid="search-results">
      <p data-testid="search-count" role="status" className="mb-3 text-muted-foreground text-xs tabular-nums">
        {kindCountText(kind, count, res.hasNextPage)}
        {pages[0]?.meaning && !res.isFetching && !res.isError ? (
          <>
            {" "}
            · <MeaningNote inline />
          </>
        ) : null}
      </p>
      {kind === "messages" ? (
        <MessageGroups pages={pages} />
      ) : (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card">
          {pages.map((page, i) => (
            <PageRows key={pageParams[i] === null ? "first" : `cursor:${pageParams[i]}`} page={page} />
          ))}
        </ul>
      )}
      {res.hasNextPage ? (
        <div className="mt-4 grid justify-items-center gap-2">
          {res.isFetchNextPageError ? (
            <p role="alert" className="text-muted-foreground text-sm">
              {searchErrorMessage(res.error)}
            </p>
          ) : null}
          <Button
            variant="outline"
            data-testid="search-load-more"
            disabled={res.isFetchingNextPage}
            onClick={() => void res.fetchNextPage()}
            focusableWhenDisabled
            className="min-w-36 max-lg:min-h-11"
          >
            {res.isFetchingNextPage ? <Spinner /> : null}
            {res.isFetchNextPageError ? "Try again" : "Load more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
