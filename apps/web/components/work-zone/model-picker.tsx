"use client";

import type { ModelControl, RuntimeChoice, RuntimeId, SessionControls, WorkSession } from "@ocw/contracts";
import { ChevronDown, ChevronRight, Search, Star } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  useSessionControls,
  useSwitchSessionRuntime,
  useUpdateSessionSettings,
} from "@/lib/workzone-queries";
import { ControlChip, ControlSurface, useSheetSurface } from "./control-surface";
import { controlReasonText, isShown, RUNTIMES, RuntimeMark } from "./meta";

// ---------------------------------------------------------------- which catalog row the session runs

const byId = (models: ModelControl[], id: string | null | undefined) =>
  id ? models.find((m) => m.id === id) : undefined;

/**
 * The catalog row for a model id the device reported. The runtime reports the concrete id (Claude's init says
 * `claude-sonnet-5-5`) while the catalog lists aliases (`sonnet`), so a row also matches through its
 * `resolvedModel`; the requested row wins a tie, then a current (non-legacy) row.
 */
export function matchModel(
  models: ModelControl[],
  id: string | null | undefined,
  preferId?: string | null,
): ModelControl | undefined {
  if (!id) return undefined;
  const exact = byId(models, id);
  if (exact) return exact;
  const resolved = models.filter((m) => m.resolvedModel === id);
  return resolved.find((m) => m.id === preferId) ?? resolved.find((m) => !m.legacy) ?? resolved[0];
}

/** What the composer shows for the session's model, and whether the runtime runs something else (D-14). */
export function sessionModel(session: WorkSession, models: ModelControl[]) {
  const { requested, effective, pending } = session.settings;
  const requestedId = requested.model ?? null;
  const fallback = requestedId ? undefined : models.find((m) => m.isDefault);
  const wanted = byId(models, requestedId) ?? fallback;
  const running = matchModel(models, effective?.model, requestedId);
  const shown = pending ? wanted : (running ?? wanted);
  // E.g. Claude Code in Plan mode runs Haiku as Sonnet (03.2-02): say so instead of hiding it.
  const substituted = !pending && running && wanted && running.id !== wanted.id ? { running, wanted } : null;
  return { shown, wanted, substituted };
}

/** The model whose efforts / windows / fast mode the reasoning menu offers: requested while pending, else running. */
export function currentModelControl(session: WorkSession, controls: SessionControls | undefined) {
  return controls ? sessionModel(session, controls.models).shown : undefined;
}

/** ADR-0158: another agent of the session's device; undefined = its own, or an API that offers no change. */
export const switchChoice = (controls: SessionControls | undefined, runtime: RuntimeId) =>
  controls?.switchTo?.find((c) => c.runtime === runtime);

/**
 * ADR-0158: what the next turn runs on. While a change of agent waits for the running turn that is the new agent and its
 * model, else the session's own (null = the device has not told that model).
 */
export function nextAgent(session: WorkSession, controls: SessionControls | undefined) {
  const waiting = session.pendingRuntime;
  if (!waiting) return { runtime: session.runtime, model: currentModelControl(session, controls) ?? null };
  const models = switchChoice(controls, waiting.runtime)?.models ?? [];
  const model = byId(models, waiting.model) ?? models.find((m) => m.isDefault) ?? null;
  return { runtime: waiting.runtime, model };
}

/** Why a row cannot be picked: the whole agent first, then the model. Null = it can. */
export function rowReason(m: ModelControl, runtime: RuntimeId, choice?: RuntimeChoice): string | null {
  if (choice && !choice.available)
    return choice.message ?? `${RUNTIMES[runtime].label} is not available here`;
  return m.available ? null : controlReasonText(m, { runtime });
}

// ---------------------------------------------------------------- favorites (localStorage, per runtime)

const FAVORITES_KEY = "ocw.wz.favorite-models";
type Favorites = Partial<Record<RuntimeId, string[]>>;
const favoriteListeners = new Set<() => void>();

function readFavorites(): string {
  try {
    return window.localStorage.getItem(FAVORITES_KEY) ?? "{}";
  } catch {
    return "{}";
  }
}

function parseFavorites(raw: string): Favorites {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return {};
    const out: Favorites = {};
    for (const r of ["claude-code", "codex"] as const) {
      const ids = (v as Record<string, unknown>)[r];
      if (Array.isArray(ids)) out[r] = ids.filter((x): x is string => typeof x === "string").slice(0, 50);
    }
    return out;
  } catch {
    return {};
  }
}

/** Starred model ids per runtime, shared by every picker on the page and kept across reloads. */
function useFavoriteModels() {
  const raw = useSyncExternalStore(
    (onChange) => {
      favoriteListeners.add(onChange);
      window.addEventListener("storage", onChange);
      return () => {
        favoriteListeners.delete(onChange);
        window.removeEventListener("storage", onChange);
      };
    },
    readFavorites,
    () => "{}",
  );
  const all = useMemo(() => parseFavorites(raw), [raw]);
  const has = (runtime: RuntimeId, id: string) => !!all[runtime]?.includes(id);
  const toggle = useCallback((runtime: RuntimeId, id: string) => {
    const current = parseFavorites(readFavorites());
    const list = current[runtime] ?? [];
    current[runtime] = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
    try {
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(current));
    } catch {
      // Private mode / quota: favorites just do not persist.
    }
    for (const l of favoriteListeners) l();
  }, []);
  return { has, toggle };
}

// ---------------------------------------------------------------- the picker (ref-3)

const isApple = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

type View = "favorites" | RuntimeId;
/** A model and the agent that runs it. */
interface Pick {
  runtime: RuntimeId;
  m: ModelControl;
}

/**
 * Composer model chip and picker (D-08, D-14, D-16; owner's reference picker). The list comes ONLY from the
 * catalog the device's runtime reported (`GET /work-sessions/:id/controls`): search, a favorites star, a provider
 * rail with both runtimes, ⌘1–⌘5 for the first five rows, and the catalog's legacy rows folded into "Legacy models". A
 * change is held as pending until the device reports it. ADR-0158: a model of the other runtime moves the session to
 * that agent, which takes over when the running turn ends and reads the conversation so far.
 */
export function ModelPicker({ session, disabled = false }: { session: WorkSession; disabled?: boolean }) {
  const controls = useSessionControls(session.id);
  const update = useUpdateSessionSettings(session.id);
  const move = useSwitchSessionRuntime(session.id);
  const sheet = useSheetSurface();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>(session.runtime);
  const [query, setQuery] = useState("");
  const [legacyOpen, setLegacyOpen] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const favorites = useFavoriteModels();

  const models = useMemo(() => (controls.data?.models ?? []).filter(isShown), [controls.data]);
  const { pending, requested, effective } = session.settings;
  const { shown, substituted } = sessionModel(session, models);
  const waiting = session.pendingRuntime ?? null;
  const next = nextAgent(session, controls.data);
  const label = waiting
    ? (next.model?.displayName ?? waiting.model ?? RUNTIMES[waiting.runtime].label)
    : (shown?.displayName ?? effective?.model ?? requested.model ?? "Default");
  const currentId = waiting ? (next.model?.id ?? null) : (shown?.id ?? null);
  const movable = (controls.data?.switchTo ?? []).some((c) => c.available);
  const noCatalog = controls.isSuccess && controls.data.catalog === null;
  // An agent that is gone from the device is exactly when the other one is needed.
  const locked = disabled || !(movable || waiting || (!noCatalog && models.some((m) => m.available)));
  const busy = session.status === "running" || session.status === "waiting_approval";
  const note = waiting
    ? `${RUNTIMES[waiting.runtime].label} takes over when the running turn ends. Pick a ${RUNTIMES[session.runtime].label} model to stay on it.`
    : substituted
      ? `${RUNTIMES[session.runtime].label} is running ${substituted.running.displayName} for ${substituted.wanted.displayName}${session.permissionMode === "plan" ? " in Plan mode" : ""}.`
      : null;

  function onOpenChange(opened: boolean) {
    setOpen(opened);
    if (opened) {
      setView(next.runtime);
      setQuery("");
      setLegacyOpen(!!next.model?.legacy);
    }
  }

  const choiceOf = (runtime: RuntimeId) =>
    runtime === session.runtime ? undefined : switchChoice(controls.data, runtime);
  const reasonOf = ({ m, runtime }: Pick) => rowReason(m, runtime, choiceOf(runtime));

  function pick({ m, runtime }: Pick) {
    if (!m.available || reasonOf({ m, runtime })) return;
    setOpen(false);
    if (waiting || runtime !== session.runtime) {
      if (waiting?.runtime === runtime && m.id === currentId) return;
      const agent = RUNTIMES[runtime].label;
      move.mutate(
        { runtime, model: m.id },
        {
          onSuccess: () =>
            toast.success(
              runtime === session.runtime
                ? `Staying on ${agent} · ${m.displayName}`
                : `Continuing with ${agent} · ${m.displayName}`,
              { description: busy ? "Applies when the running turn ends" : undefined },
            ),
          onError: (err) => toast.error(errorMessage(err)),
        },
      );
      return;
    }
    if (m.id === currentId && !pending) return;
    update.mutate(
      { model: m.id },
      {
        onSuccess: () =>
          toast.success(`Model set to ${m.displayName}`, {
            description: busy ? "Applies to the next turn" : undefined,
          }),
        onError: (err) => toast.error(errorMessage(err)),
      },
    );
  }

  // ---- rows of the current view
  const q = query.trim().toLowerCase();
  const matches = (name: string, id: string) =>
    !q || name.toLowerCase().includes(q) || id.toLowerCase().includes(q);
  const other = view !== "favorites" && view !== session.runtime ? view : null;
  const choice = other ? switchChoice(controls.data, other) : undefined;
  const picks = (runtime: RuntimeId, from: ModelControl[]): Pick[] =>
    from.filter((m) => isShown(m) && matches(m.displayName, m.id)).map((m) => ({ runtime, m }));
  // An API without the change still names the other agent's models; nothing there can be picked.
  const named = other
    ? (controls.data?.otherRuntimes.find((r) => r.runtime === other)?.models ?? []).filter((m) =>
        matches(m.displayName, m.id),
      )
    : [];
  const inView: Pick[] =
    view === "favorites"
      ? [
          ...picks(session.runtime, models),
          ...(controls.data?.switchTo ?? []).flatMap((c) => picks(c.runtime, c.models)),
        ].filter((p) => favorites.has(p.runtime, p.m.id))
      : view === session.runtime
        ? picks(session.runtime, models)
        : picks(view, choice?.models ?? []);
  const folds = view !== "favorites" && !q;
  const rows = folds ? inView.filter((p) => !p.m.legacy) : inView;
  const legacyRows = folds ? inView.filter((p) => p.m.legacy) : [];
  const shortcutRows = sheet || (choice && !choice.available) ? [] : rows.slice(0, 5);
  const providerNote = !other
    ? null
    : !choice
      ? named.length > 0
        ? "This session cannot change its agent."
        : null
      : !choice.available
        ? choice.message
        : `${RUNTIMES[other].label} continues this session${busy ? " when the running turn ends" : ""}. It reads the conversation so far.`;

  // ---- ⌘1–⌘5 / Ctrl+1–5 pick one of the first five rows while the picker is open
  const shortcutRef = useRef<{ rows: Pick[]; pick: (p: Pick) => void }>({ rows: [], pick });
  shortcutRef.current = { rows: shortcutRows, pick };
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1 || n > 5) return;
      const row = shortcutRef.current.rows[n - 1];
      if (!row) return;
      e.preventDefault();
      shortcutRef.current.pick(row);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  const mod = isApple() ? "⌘" : "Ctrl ";

  const row = (p: Pick) => {
    const { m, runtime } = p;
    const selected = m.id === currentId && runtime === next.runtime;
    const reason = reasonOf(p);
    const enabled = m.available && !reason;
    const starred = favorites.has(runtime, m.id);
    const shortcut = shortcutRows.indexOf(p);
    return (
      <div
        key={`${runtime}:${m.id}`}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-disabled={!enabled}
        data-testid="model-option"
        data-model-id={m.id}
        data-runtime={runtime}
        className={cn(
          "group relative flex items-center gap-1 rounded-lg pr-1.5 transition-colors",
          selected ? "bg-accent" : "hover:bg-accent/60",
          !enabled && "hover:bg-transparent",
        )}
      >
        <button
          type="button"
          data-surface-item
          aria-disabled={!enabled}
          onClick={() => pick(p)}
          className={cn(
            "flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-lg py-2 pl-3 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/30",
            !enabled && "cursor-not-allowed",
          )}
          title={m.description ?? undefined}
        >
          <span
            className={cn(
              "flex max-w-full items-center gap-1.5 text-[13.5px] leading-5",
              enabled ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <span className="truncate">{m.displayName}</span>
            {m.badge === "new" ? (
              <span className="shrink-0 rounded-[5px] border border-primary/40 bg-primary/8 px-1 font-semibold text-[10px] text-primary leading-4 tracking-wide">
                NEW
              </span>
            ) : null}
          </span>
          <span className="flex max-w-full items-center gap-1.5 text-[12px] text-muted-foreground leading-4">
            {reason ? (
              <span className="truncate">{reason}</span>
            ) : (
              <>
                <RuntimeMark runtime={runtime} className="size-3.5" />
                <span className="truncate">{RUNTIMES[runtime].provider}</span>
              </>
            )}
          </span>
        </button>
        {shortcut >= 0 ? (
          <kbd
            data-testid="model-shortcut"
            className={cn(
              "inline-flex h-6 min-w-8 shrink-0 items-center justify-center rounded-md px-1.5 font-sans text-[11.5px] text-muted-foreground tabular-nums",
              selected ? "bg-background shadow-xs" : "",
            )}
          >
            {mod}
            {shortcut + 1}
          </kbd>
        ) : null}
        <button
          type="button"
          data-testid="model-favorite"
          aria-pressed={starred}
          aria-label={
            starred ? `Remove ${m.displayName} from favorites` : `Add ${m.displayName} to favorites`
          }
          onClick={() => favorites.toggle(runtime, m.id)}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
        >
          <Star className={cn("size-4", starred && "fill-amber-400 text-amber-500")} />
        </button>
      </div>
    );
  };

  const railButton = (v: View, label: string, icon: ReactNode, testId: string) => (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={view === v}
      aria-label={label}
      title={label}
      onClick={() => {
        setView(v);
        search.current?.focus();
      }}
      className={cn(
        "relative inline-flex size-10 items-center justify-center rounded-lg outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/30",
        view === v &&
          "bg-accent/70 after:absolute after:top-2 after:-right-[7px] after:h-6 after:w-[3px] after:rounded-full after:bg-primary",
      )}
    >
      {icon}
    </button>
  );

  const trigger = (
    <ControlChip
      disabled={locked}
      data-testid="model-chip"
      data-model-id={currentId ?? ""}
      data-pending={pending || waiting ? "true" : "false"}
      data-runtime={next.runtime}
      aria-label={`Model: ${label}`}
      title={noCatalog ? "This device has not reported its models yet" : (note ?? undefined)}
      className="max-w-full text-foreground/85"
    >
      <RuntimeMark runtime={next.runtime} />
      <span className="truncate">{label}</span>
      {pending || waiting ? (
        <span
          role="img"
          className="size-1.5 shrink-0 rounded-full bg-warning"
          aria-label={waiting ? "Applies when the running turn ends" : "Applies to the next turn"}
        />
      ) : null}
      {update.isPending || move.isPending ? (
        <Spinner className="size-3" />
      ) : locked ? null : (
        <ChevronDown data-chevron className="size-3.5 shrink-0 opacity-70" />
      )}
    </ControlChip>
  );

  return (
    <ControlSurface
      trigger={trigger}
      title="Model"
      testId="model-picker"
      open={open}
      onOpenChange={onOpenChange}
      initialFocus={sheet ? undefined : search}
      className="w-[min(22.5rem,calc(100vw-1.5rem))] p-0"
      sheetClassName="px-0"
    >
      <div className="flex min-h-0">
        <div className="flex w-14 shrink-0 flex-col items-center gap-1 border-r py-2">
          {railButton(
            "favorites",
            "Favorites",
            <Star className="size-[18px] fill-foreground" />,
            "model-rail-favorites",
          )}
          <div className="my-1 h-px w-7 bg-border" aria-hidden />
          {(["claude-code", "codex"] as const).map((r) =>
            railButton(
              r,
              RUNTIMES[r].label,
              <RuntimeMark runtime={r} className="size-5" />,
              `model-rail-${r}`,
            ),
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="px-3 pt-2.5 pb-2">
            <label className="flex h-9 items-center gap-2 border-b-2 border-border text-[13.5px] transition-colors focus-within:border-primary">
              <Search className="size-4 shrink-0 text-muted-foreground" />
              <input
                ref={search}
                data-testid="model-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const first = rows.find((p) => p.m.available && !reasonOf(p));
                    if (first) pick(first);
                  }
                }}
                placeholder="Search models..."
                aria-label="Search models"
                className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground/80"
              />
            </label>
          </div>
          <div role="listbox" aria-label="Models" className="grid gap-0.5 px-1.5 pb-1.5">
            {providerNote ? (
              <p
                data-testid="model-provider-note"
                className="px-2.5 pt-0.5 pb-1.5 text-[12px] text-muted-foreground leading-snug"
              >
                {providerNote}
              </p>
            ) : null}
            {other && !choice ? (
              <>
                {named.map((m) => (
                  <div
                    key={m.id}
                    role="option"
                    tabIndex={-1}
                    data-surface-item
                    aria-selected={false}
                    aria-disabled
                    data-testid="model-option"
                    data-model-id={m.id}
                    className="flex cursor-not-allowed flex-col gap-0.5 rounded-lg py-2 pl-3"
                  >
                    <span className="truncate text-[13.5px] text-muted-foreground leading-5">
                      {m.displayName}
                    </span>
                    <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground/80 leading-4">
                      <RuntimeMark runtime={other} className="size-3.5 opacity-70" />
                      {RUNTIMES[other].provider}
                    </span>
                  </div>
                ))}
                {named.length === 0 ? (
                  <p className="px-2.5 py-3 text-[12.5px] text-muted-foreground">
                    {q ? `No models match “${query.trim()}”` : "This device reported no models for it."}
                  </p>
                ) : null}
              </>
            ) : (
              <>
                {rows.map(row)}
                {rows.length === 0 ? (
                  <p className="px-2.5 py-3 text-[12.5px] text-muted-foreground">
                    {view === "favorites"
                      ? "Star a model to keep it here."
                      : q
                        ? `No models match “${query.trim()}”`
                        : "This device reported no models."}
                  </p>
                ) : null}
                {legacyRows.length > 0 ? (
                  <>
                    <button
                      type="button"
                      data-surface-item
                      data-testid="legacy-models"
                      aria-expanded={legacyOpen}
                      onClick={() => setLegacyOpen((v) => !v)}
                      className="flex items-center gap-2 rounded-lg py-2 pr-3 pl-3 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30"
                    >
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="text-[13.5px] text-foreground leading-5">Legacy models</span>
                        <span className="text-[12px] text-muted-foreground leading-4">
                          {legacyRows.length} {legacyRows.length === 1 ? "model" : "models"}
                        </span>
                      </span>
                      <ChevronRight
                        className={cn(
                          "size-4 shrink-0 text-muted-foreground transition-transform",
                          legacyOpen && "rotate-90",
                        )}
                      />
                    </button>
                    {legacyOpen ? legacyRows.map(row) : null}
                  </>
                ) : null}
              </>
            )}
          </div>
          {note ? (
            <p
              data-testid="model-note"
              className="border-t px-4 py-2 text-[11.5px] text-muted-foreground leading-snug"
            >
              {note}
            </p>
          ) : null}
        </div>
      </div>
    </ControlSurface>
  );
}
