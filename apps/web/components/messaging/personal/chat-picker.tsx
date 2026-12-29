"use client";
import { type ConnectLanguage, PersonalChatsPage, type PersonalScopeRequest } from "@ocw/contracts";
import { AlertCircle, RefreshCw, Search, User, Users } from "lucide-react";
import {
  type ComponentType,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { ACTION, FOOTER_ROW } from "@/components/chat/connect-parts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { useIsDesktop } from "@/hooks/use-media-query";
import { api, isApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { fill, PERSONAL_WA_COPY } from "../personal-copy";
import {
  type CallOutcome,
  type ChatRow,
  type ChatsFilter,
  chatsUrl,
  readPersonalStatus,
  useChats,
  usePersonalStatus,
  useSaveScope,
} from "./api";

/**
 * Phase 34 (D-02, UI-SPEC § 3, W3): the member chooses which WhatsApp chats Alter may read. Names come from the
 * server 50 at a time (search and filters run there) and render as untrusted text. Alter's suggestions arrive ticked
 * with a "Suggested" chip and nothing is stored until Save. At most 500 chats. Removing a chat that holds stored
 * messages purges them, so the save first asks the server (dry run) and the member confirms with "Keep" focused.
 */

/** The worker scope frame's cap (D-02). */
export const PICK_LIMIT = 500;
const FILTERS = [
  ["all", "picker.filterAll"],
  ["groups", "picker.filterGroups"],
  ["people", "picker.filterPeople"],
  ["chosen", "picker.filterChosen"],
] as const;

/** Calls `fn` with the last value once `ms` passed without another call. */
export function debounced<T>(fn: (value: T) => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call(value: T) {
      clearTimeout(timer);
      timer = setTimeout(() => fn(value), ms);
    },
    cancel() {
      clearTimeout(timer);
    },
  };
}

/** The saved chats (`allowed`) and the starting choice: those, plus every suggestion, within the cap. */
/**
 * The saved chats (`allowed`) and the starting choice: those, plus every suggestion, within the cap. A suggested id is
 * ticked only when the server returned its row in `rows`: an id the member cannot see is never granted (D-02).
 */
export function initialChosen(rows: readonly ChatRow[], suggested: readonly string[]) {
  const baseline = new Set(rows.filter((r) => r.allowed).map((r) => r.id));
  const chosen = new Set(baseline);
  const seen = new Set(rows.map((r) => r.id));
  for (const id of [...rows.filter((r) => r.suggested).map((r) => r.id), ...suggested])
    if (seen.has(id) && chosen.size < PICK_LIMIT) chosen.add(id);
  return { baseline, chosen };
}

/** The live scope revision moved past the one the baseline was read at: Save waits for a review. */
export const scopeStale = (live: number | null, base: number) => live !== null && live !== base;

type Page = { chats: ChatRow[]; nextCursor: string | null; total: number };
/**
 * Reads the scope revision first, then every saved chat (`filter=chosen`) at it, then resolves Alter's suggested ids
 * to rows the server returns (`filter=all`, page by page until all are found, at most `maxPages`). A suggestion the
 * server never returns is dropped. The save later sends `revision`, never a later poll's.
 */
export async function loadBaseline(
  suggested: readonly string[],
  deps: {
    readRevision: () => Promise<number>;
    readPage: (filter: ChatsFilter, cursor: string | null) => Promise<Page>;
  },
  maxPages = 10,
) {
  const revision = await deps.readRevision();
  const read = async (filter: ChatsFilter, until: (rows: ChatRow[]) => boolean) => {
    const rows: ChatRow[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const next: Page = await deps.readPage(filter, cursor);
      rows.push(...next.chats);
      cursor = next.nextCursor;
      if (!cursor || until(rows)) break;
    }
    return rows;
  };
  const saved = await read("chosen", () => false);
  const have = new Set(saved.map((r) => r.id));
  const missing = new Set(suggested.filter((id) => !have.has(id)));
  const found = missing.size
    ? (await read("all", (rows) => [...missing].every((id) => rows.some((r) => r.id === id)))).filter((r) =>
        missing.has(r.id),
      )
    : [];
  const rows = [...saved, ...found];
  return { revision, rows, ...initialChosen(rows, suggested) };
}

/** Ticks or unticks one chat; a new tick past the cap changes nothing. */
export function toggleChat(chosen: ReadonlySet<string>, id: string, cap = PICK_LIMIT): Set<string> {
  if (chosen.has(id)) {
    const next = new Set(chosen);
    next.delete(id);
    return next;
  }
  if (chosen.size >= cap) return chosen as Set<string>;
  return new Set(chosen).add(id);
}

/** The bulk link: clears the visible rows when all are ticked, else ticks them up to the cap. */
export function bulkToggle(chosen: ReadonlySet<string>, visible: readonly string[], cap = PICK_LIMIT) {
  const next = new Set(chosen);
  if (allTicked(chosen, visible)) for (const id of visible) next.delete(id);
  else for (const id of visible) if (next.size < cap) next.add(id);
  return next;
}
const allTicked = (chosen: ReadonlySet<string>, visible: readonly string[]) =>
  visible.length > 0 && visible.every((id) => chosen.has(id));

export function diffScope(baseline: ReadonlySet<string>, chosen: ReadonlySet<string>) {
  return {
    added: [...chosen].filter((id) => !baseline.has(id)),
    removed: [...baseline].filter((id) => !chosen.has(id)),
  };
}

/**
 * After a 409 the member reviews: the server's new saved set, minus what they had removed, plus what they had added
 * and still exists.
 */
export function afterConflict(
  prevBaseline: ReadonlySet<string>,
  prevChosen: ReadonlySet<string>,
  nextBaseline: ReadonlySet<string>,
  existing: ReadonlySet<string>,
) {
  const { added, removed } = diffScope(prevBaseline, prevChosen);
  const next = new Set([...nextBaseline].filter((id) => !removed.includes(id)));
  for (const id of added) if (existing.has(id) && next.size < PICK_LIMIT) next.add(id);
  return next;
}

/** What the list shows: the server's page, or for "Chosen" what is ticked now among the rows already known. */
export function visibleRows(
  filter: ChatsFilter,
  query: string,
  serverRows: readonly ChatRow[],
  known: ReadonlyMap<string, ChatRow>,
  chosen: ReadonlySet<string>,
): ChatRow[] {
  if (filter !== "chosen") return [...serverRows];
  const q = query.trim().toLocaleLowerCase();
  return [...chosen]
    .map((id) => known.get(id))
    .filter((r): r is ChatRow => !!r && (!q || (r.name ?? "").toLocaleLowerCase().includes(q)));
}

/**
 * The rows the list shows: none until the saved chats (the baseline) are read, so the list shows its spinner. The
 * server's page usually answers first; listed then, a saved chat would read unticked and a tick made in that moment
 * would be replaced when the baseline lands.
 */
export function listedRows(baselineRead: boolean, ...rest: Parameters<typeof visibleRows>): ChatRow[] {
  return baselineRead ? visibleRows(...rest) : [];
}

export type SaveResult = "saved" | "kept" | "changed" | "failed" | "unchanged";
/**
 * Saves the full set. When a removed chat is known to hold messages, a dry run counts what would be purged and
 * `confirm(n)` decides; nothing is sent past a "Keep".
 */
export async function saveScope(
  input: {
    baseline: ReadonlySet<string>;
    chosen: ReadonlySet<string>;
    known: ReadonlyMap<string, ChatRow>;
    revision: number;
  },
  send: (body: PersonalScopeRequest) => Promise<CallOutcome<unknown> | null>,
  confirm: (count: number) => Promise<boolean>,
): Promise<SaveResult> {
  // Only chats whose rows the member has on screen are ever sent (no hidden grant).
  const visible = new Set([...input.chosen].filter((id) => input.known.has(id)));
  const { added, removed } = diffScope(input.baseline, visible);
  if (!added.length && !removed.length) return "unchanged";
  const body: PersonalScopeRequest = {
    expectedRevision: input.revision,
    mode: "chosen",
    chats: [...visible],
  };
  const failure = (e: unknown): SaveResult => (isApiError(e, 409) ? "changed" : "failed");
  if (removed.some((id) => input.known.get(id)?.hasMessages)) {
    const dry = await send({ ...body, dryRun: true });
    if (!dry) return "failed";
    if (!dry.ok) return failure(dry.error);
    const count = (dry.data as { removedWithMessages?: number } | null)?.removedWithMessages ?? 0;
    if (count > 0 && !(await confirm(count))) return "kept";
  }
  const out = await send(body);
  if (!out) return "failed";
  return out.ok ? "saved" : failure(out.error);
}

/** "hace 2 h", "ayer": the row's last activity, short. */
export function relativeTime(iso: string, now: number, language: ConnectLanguage) {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  const format = new Intl.RelativeTimeFormat(language, { numeric: "auto", style: "short" });
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["second", 60],
    ["minute", 60],
    ["hour", 24],
    ["day", 7],
    ["week", 4.35],
    ["month", 12],
  ];
  let value = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return format.format(Math.round(value), unit);
    value /= size;
  }
  return format.format(Math.round(value), "year");
}

/** One chat: the checkbox, the kind icon, the name as untrusted text, the chip and the meta line. */
export function ChatRowView({
  language,
  row,
  checked,
  disabled,
  suggested,
  now,
  onToggle,
}: {
  language: ConnectLanguage;
  row: ChatRow;
  checked: boolean;
  disabled: boolean;
  suggested: boolean;
  now: number;
  onToggle: (id: string) => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const Icon = row.group ? Users : User;
  const kind = row.group ? c["picker.group"] : c["picker.person"];
  const meta = row.lastAt
    ? fill(c[row.group ? "picker.metaGroup" : "picker.metaPerson"], {
        relative: relativeTime(row.lastAt, now, language),
      })
    : kind;
  return (
    <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-md px-1 py-1.5 hover:bg-muted/60 has-disabled:cursor-not-allowed has-disabled:opacity-60">
      <input
        type="checkbox"
        className="size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={() => onToggle(row.id)}
      />
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="sr-only">{kind}</span>
      <span className="grid min-w-0 flex-1 gap-0.5 sm:flex sm:items-center sm:gap-3">
        <span className="flex min-w-0 items-center gap-2 sm:flex-1">
          <span className={cn("min-w-0 truncate text-sm", !row.name && "text-muted-foreground")}>
            {row.name ? untrustedNodes(row.name) : kind}
          </span>
          {suggested ? (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 text-primary-text text-xs leading-5">
              {c["picker.suggested"]}
            </span>
          ) : null}
        </span>
        <span className="truncate text-muted-foreground text-xs leading-4 sm:shrink-0 sm:text-right">
          {meta}
        </span>
      </span>
    </label>
  );
}

/** The purge confirmation's content (W3): "Keep chats" first and focused, "Remove and delete" destructive. */
export function PurgeConfirmBody({
  language,
  count,
  onKeep,
  onRemove,
  keepRef,
  Title = "h2",
}: {
  language: ConnectLanguage;
  count: number;
  onKeep: () => void;
  onRemove: () => void;
  keepRef?: RefObject<HTMLButtonElement | null>;
  Title?: ComponentType<{ className?: string; children?: ReactNode }> | "h2";
}) {
  const c = PERSONAL_WA_COPY[language];
  return (
    <>
      <Title className="font-semibold text-base">{fill(c["picker.removeTitle"], { n: count })}</Title>
      <p className="text-muted-foreground text-sm leading-5">{c["picker.removeBody"]}</p>
      <div className={FOOTER_ROW}>
        <Button ref={keepRef} variant="outline" data-initial-focus="true" className={ACTION} onClick={onKeep}>
          {c["picker.keep"]}
        </Button>
        <Button variant="destructive" className={ACTION} onClick={onRemove}>
          {c["picker.removeAction"]}
        </Button>
      </div>
    </>
  );
}

const filterClass = (pressed: boolean) =>
  cn(
    "inline-flex min-h-9 shrink-0 items-center rounded-full px-3 text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11",
    pressed ? "bg-foreground text-background" : "bg-muted text-foreground hover:bg-muted/70",
  );

/** The picker's whole body for a given state (no container): search, filters, rows, paging and the footer. */
export function ChatPickerView({
  language,
  rows,
  chosen,
  suggested,
  total,
  filter,
  query,
  loading,
  failed,
  historyMissing = false,
  hasMore,
  changed,
  conflict,
  saving,
  now,
  onQuery,
  onFilter,
  onToggle,
  onBulk,
  onLoadMore,
  onRetry,
  onReview,
  onSave,
  onDiscard,
}: {
  language: ConnectLanguage;
  rows: readonly ChatRow[];
  chosen: ReadonlySet<string>;
  suggested: ReadonlySet<string>;
  total: number;
  filter: ChatsFilter;
  query: string;
  loading: boolean;
  failed: boolean;
  /** The phone sent no history: an empty list is not one still syncing. */
  historyMissing?: boolean;
  hasMore: boolean;
  changed: boolean;
  conflict: boolean;
  saving: boolean;
  now: number;
  onQuery: (q: string) => void;
  onFilter: (f: ChatsFilter) => void;
  onToggle: (id: string) => void;
  onBulk: () => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onReview: () => void;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const atCap = chosen.size >= PICK_LIMIT;
  const visible = rows.map((r) => r.id);
  const n = (v: number) => v.toLocaleString(language);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="grid min-w-0 gap-3 px-4 pb-3 sm:px-6">
        <div className="relative min-w-0">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            placeholder={c["picker.search"]}
            aria-label={c["picker.search"]}
            className="min-h-11 w-full pl-9 text-base sm:text-sm"
            onChange={(e) => onQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                onQuery("");
              }
            }}
          />
        </div>
        <div
          role="group"
          aria-label={c["picker.filterLabel"]}
          className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0"
        >
          {FILTERS.map(([value, key]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              className={filterClass(filter === value)}
              onClick={() => onFilter(value)}
            >
              {c[key]}
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 text-xs leading-4">
          {rows.length > 0 ? (
            <Button variant="link" className="min-h-11 text-xs lg:min-h-8" onClick={onBulk}>
              {fill(c[allTicked(chosen, visible) ? "picker.bulkOff" : "picker.bulkOn"], {
                n: n(rows.length),
              })}
            </Button>
          ) : (
            <span />
          )}
          <span aria-live="polite" className="text-muted-foreground">
            {fill(c["picker.count"], { n: n(chosen.size) })}
          </span>
        </div>
        {atCap ? <p className="text-muted-foreground text-xs leading-4">{c["picker.limit"]}</p> : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t px-3 py-2 sm:px-5">
        {conflict ? (
          <div role="alert" className="mb-2 grid gap-2 rounded-lg bg-muted/60 p-3 text-sm leading-5">
            <p className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {c["picker.changed"]}
            </p>
            <Button variant="outline" className="min-h-11 w-full sm:w-fit" onClick={onReview}>
              <RefreshCw aria-hidden />
              {c["picker.review"]}
            </Button>
          </div>
        ) : null}
        {rows.map((r) => (
          <ChatRowView
            key={r.id}
            language={language}
            row={r}
            checked={chosen.has(r.id)}
            disabled={atCap && !chosen.has(r.id)}
            suggested={r.suggested || suggested.has(r.id)}
            now={now}
            onToggle={onToggle}
          />
        ))}
        {failed ? (
          <div role="alert" className="grid justify-items-center gap-3 px-2 py-8 text-center text-sm">
            <p>{c["picker.loadError"]}</p>
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              <RefreshCw aria-hidden />
              {c["picker.retry"]}
            </Button>
          </div>
        ) : loading && rows.length === 0 ? (
          <p role="status" className="flex justify-center py-8 text-muted-foreground">
            <Spinner />
          </p>
        ) : rows.length === 0 ? (
          query.trim() ? (
            <div className="grid justify-items-center gap-2 px-2 py-8 text-center text-sm">
              <p>{fill(c["picker.noResults"], { q: query.trim() })}</p>
              <Button variant="link" className="min-h-11" onClick={() => onQuery("")}>
                {c["picker.clearSearch"]}
              </Button>
            </div>
          ) : (
            <div className="grid gap-1 px-2 py-8 text-center">
              <p className="font-semibold text-sm">
                {c[historyMissing ? "picker.noHistoryHeading" : "picker.emptyHeading"]}
              </p>
              <p className="text-muted-foreground text-sm leading-5">
                {c[historyMissing ? "picker.noHistoryBody" : "picker.emptyBody"]}
              </p>
            </div>
          )
        ) : null}
        {rows.length > 0 ? (
          <div className="grid gap-2 py-3">
            {hasMore ? (
              <Button variant="outline" className="min-h-11 w-full" disabled={loading} onClick={onLoadMore}>
                {loading ? <Spinner /> : null}
                {c["picker.loadMore"]}
              </Button>
            ) : null}
            <p className="text-center text-muted-foreground text-xs leading-4">
              {fill(c["picker.shown"], { shown: n(rows.length), total: n(total) })}
            </p>
          </div>
        ) : null}
      </div>

      <div className="sticky bottom-0 flex border-t bg-background/95 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
        <div className={FOOTER_ROW}>
          <Button variant="ghost" className={ACTION} onClick={onDiscard}>
            {c["picker.discard"]}
          </Button>
          <Button
            className={ACTION}
            disabled={!changed || saving || conflict}
            aria-busy={saving}
            onClick={onSave}
          >
            {fill(c["picker.save"], { n: n(chosen.size) })}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * The picker. Mounted means open; `onSaved(n)` runs after a save (the toast already shown), `onClose` when the member
 * leaves without saving. `suggested` are Alter's proposed chat row ids (D-02): ticked, never saved until Save.
 */
export function ChatPicker({
  language,
  suggested,
  onSaved,
  onClose,
}: {
  language: ConnectLanguage;
  suggested?: readonly string[];
  onSaved: (count: number) => void;
  onClose?: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const desktop = useIsDesktop();
  const status = usePersonalStatus();
  const revision = status.data?.link?.settingsRevision ?? null;
  const suggestedSet = useMemo(() => new Set(suggested ?? []), [suggested]);
  const [filter, setFilter] = useState<ChatsFilter>(suggested?.length ? "chosen" : "all");
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const search = useMemo(() => debounced(setQ, 250), []);
  useEffect(() => () => search.cancel(), [search]);
  const server = useChats({ q, filter, enabled: filter !== "chosen" });
  // The baseline and the scope revision it was read at, captured together (a save sends this revision only).
  const [base, setBase] = useState<{ baseline: Set<string>; rows: ChatRow[]; revision: number } | null>(null);
  const [baseFailed, setBaseFailed] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set());
  const [known, setKnown] = useState<Map<string, ChatRow>>(() => new Map());
  const [conflict, setConflict] = useState(false);
  const [purge, setPurge] = useState<{ count: number; resolve: (remove: boolean) => void } | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const save = useSaveScope();
  const now = useMemo(() => Date.now(), []);

  const remember = useCallback((rows: readonly ChatRow[]) => {
    if (!rows.length) return;
    setKnown((prev) => {
      const next = new Map(prev);
      for (const r of rows) next.set(r.id, r);
      return next;
    });
  }, []);
  useEffect(() => remember(server.rows), [server.rows, remember]);

  const loadBase = useCallback(
    async (review?: { baseline: Set<string>; chosen: Set<string>; existing: Set<string> }) => {
      setBaseFailed(false);
      try {
        const next = await loadBaseline(review ? [] : (suggested ?? []), {
          readRevision: async () => {
            const revision = (await readPersonalStatus()).link?.settingsRevision;
            if (revision === undefined) throw new Error("No WhatsApp link");
            return revision;
          },
          readPage: (f, cursor) => api.get(chatsUrl({ filter: f, cursor }), { schema: PersonalChatsPage }),
        });
        remember(next.rows);
        setBase({ baseline: next.baseline, rows: next.rows, revision: next.revision });
        const seen = new Set([...(review?.existing ?? []), ...next.rows.map((r) => r.id)]);
        setChosen(review ? afterConflict(review.baseline, review.chosen, next.baseline, seen) : next.chosen);
      } catch {
        setBaseFailed(true);
      }
    },
    [remember, suggested],
  );
  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  const baseline = base?.baseline ?? new Set<string>();
  const diff = diffScope(baseline, chosen);
  const changed = !!base && (diff.added.length > 0 || diff.removed.length > 0);
  // Changed elsewhere since the baseline was read: show the conflict and require a review before Save.
  const stale = !!base && scopeStale(revision, base.revision);
  const rows = listedRows(!!base, filter, query, server.rows, known, chosen);

  const onSave = async () => {
    if (!base || stale || conflict) return;
    const out = await saveScope(
      { baseline: base.baseline, chosen, known, revision: base.revision },
      save.run,
      (count) => new Promise<boolean>((resolve) => setPurge({ count, resolve })),
    );
    if (out === "saved") {
      toast.success(fill(c["picker.savedToast"], { n: chosen.size.toLocaleString(language) }));
      onSaved(chosen.size);
      void loadBase();
    } else if (out === "changed") setConflict(true);
    else if (out === "failed") toast.error(c["picker.saveError"]);
  };
  const decide = (remove: boolean) => {
    purge?.resolve(remove);
    setPurge(null);
  };
  const review = () => {
    if (!base) return;
    setConflict(false);
    status.reload();
    server.reload();
    void loadBase({ baseline: base.baseline, chosen, existing: new Set(server.rows.map((r) => r.id)) });
  };

  const body = (
    <ChatPickerView
      language={language}
      rows={rows}
      chosen={chosen}
      suggested={suggestedSet}
      total={filter === "chosen" ? chosen.size : server.total}
      filter={filter}
      query={query}
      loading={base === null || (filter !== "chosen" && server.loading)}
      failed={baseFailed || (filter !== "chosen" && server.failed)}
      historyMissing={status.data?.link?.historyState === "unavailable"}
      hasMore={filter !== "chosen" && server.hasMore}
      changed={changed}
      conflict={conflict || stale}
      saving={save.busy}
      now={now}
      onQuery={(v) => {
        setQuery(v);
        if (!v) {
          search.cancel();
          setQ("");
        } else search.call(v);
      }}
      onFilter={setFilter}
      onToggle={(id) => setChosen((s) => toggleChat(s, id))}
      onBulk={() =>
        setChosen((s) =>
          bulkToggle(
            s,
            rows.map((r) => r.id),
          ),
        )
      }
      onLoadMore={server.loadMore}
      onRetry={() => {
        if (baseFailed) void loadBase();
        server.reload();
      }}
      onReview={review}
      onSave={() => void onSave()}
      onDiscard={() => onClose?.()}
    />
  );
  const title = c["picker.title"];
  const onOpenChange = (open: boolean) => {
    if (!open) onClose?.();
  };
  const container = desktop ? (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80dvh] gap-0 overflow-hidden p-0 sm:max-w-lg sm:p-0">
        <DialogTitle className="px-4 pt-5 pr-12 pb-3 sm:px-6">{title}</DialogTitle>
        {body}
      </DialogContent>
    </Dialog>
  ) : (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="overflow-hidden">
        <SheetTitle className="px-4 pt-5 pr-14 pb-3">{title}</SheetTitle>
        {body}
      </SheetContent>
    </Sheet>
  );
  return (
    <>
      {container}
      {purge ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) decide(false);
          }}
        >
          <DialogContent showClose={false} initialFocus={keepRef}>
            <PurgeConfirmBody
              language={language}
              count={purge.count}
              keepRef={keepRef}
              Title={DialogTitle}
              onKeep={() => decide(false)}
              onRemove={() => decide(true)}
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
