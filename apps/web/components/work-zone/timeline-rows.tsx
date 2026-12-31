"use client";

import type { WorkPrompt, WorkSession } from "@ocw/contracts";
import {
  Check,
  ChevronRight,
  CircleAlert,
  CornerDownRight,
  FilePen,
  FileText,
  Globe,
  History,
  ListTodo,
  Minus,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { timeText } from "@/lib/clock";
import { cn } from "@/lib/utils";
import type { Item } from "./event-stream";
import { RuntimeLogo } from "./meta";
import { isSteering } from "./prompt-state";
import {
  type EarlierRun,
  type LiveWork,
  STEER_MARK_TEXT,
  STEER_WAITING_TOOLTIP,
  type SteerMark as SteerMarkState,
  type ToolItem,
  type WorkGroup,
  workingLabel,
  workspaceOutcome,
} from "./timeline-model";
import { failureReason, isCommand, isCut, notKept, toolLabel } from "./tool-words";
import { formatDuration } from "./turn-summary";

/**
 * 07.13.1.1.6 (D-02, D-04, D-07, ADR-0053): the rows of the compact work log. The model (`timeline-model.ts`) decides
 * what each turn shows; these only draw it. Only `LiveWorkBlock` ticks. Folds hide with `hidden`, never unmount, so live
 * updates and selectors keep working. Text from the device is plain text through React (no Markdown, no HTML).
 */

/** The current time, refreshed every second only while `active` (the live block's timer). */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/**
 * D-07: the scroll correction that keeps an element at the same place in the viewport after it moved (a queued bubble
 * that became a steer): its new top minus its old top. 0 when either is unknown.
 */
export function anchorDelta(beforeTop: number | null, afterTop: number | null): number {
  if (beforeTop === null || afterTop === null) return 0;
  return afterTop - beforeTop;
}

/** Where a queued or steering prompt's bubble sat on the last render, and whether the viewer could see it. */
export interface PromptSpot {
  top: number;
  state: "queued" | "steering";
  visible: boolean;
}

/** A prompt's bubble state for anchoring: in the queue, a steer on its way, or anything else. */
export const promptSpotState = (p: Pick<WorkPrompt, "status" | "steeredInto">): PromptSpot["state"] | null =>
  p.status === "queued" ? "queued" : isSteering(p) ? "steering" : null;

/**
 * Review WR-11 (D-07): the prompt whose bubble moved and should stay put on screen: it changed state (queued → steer
 * waiting, waiting → received, where the turn also folds above it), the viewer saw it before the move, and the viewer
 * is at or near the bottom. A viewer reading earlier turns is never moved. null when nothing qualifies.
 */
export function anchorTarget(
  spots: ReadonlyMap<string, PromptSpot>,
  prompts: readonly WorkPrompt[],
  nearBottom: boolean,
): string | null {
  if (!nearBottom) return null;
  for (const p of prompts) {
    const spot = spots.get(p.id);
    if (spot?.visible && promptSpotState(p) !== spot.state) return p.id;
  }
  return null;
}

const TOOL_ICONS: Array<[RegExp, typeof Wrench]> = [
  [/^(read|view|notebookread)$/i, FileText],
  [/^(write|edit|multiedit|notebookedit|apply_patch|filechange)$/i, FilePen],
  [/^(bash|shell|command|exec|commandexecution)/i, Terminal],
  [/^(grep|glob|search|ls|find)/i, Search],
  [/^(webfetch|websearch)/i, Globe],
  [/^(todowrite|task)/i, ListTodo],
];

const toolIcon = (name: string) => TOOL_ICONS.find(([re]) => re.test(name))?.[1] ?? Wrench;

/** Compact rows show shared metadata only. Terminal output belongs to its authorized live stream. */
export function CompactToolRow({ item, defaultOpen = false }: { item: ToolItem; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return <CompactToolRowView item={item} open={open} onToggle={() => setOpen((v) => !v)} />;
}

export function CompactToolRowView({
  item,
  open,
  onToggle,
}: {
  item: ToolItem;
  open: boolean;
  onToggle: () => void;
}) {
  const workspace = workspaceOutcome(item);
  if (workspace)
    return (
      <div
        data-testid="tool-card"
        className="flex min-h-11 min-w-0 flex-wrap items-center gap-2 px-1.5 text-[13px] lg:min-h-8"
      >
        <Wrench aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">{workspace.label}</span>
        <span aria-live="polite" className="text-muted-foreground">
          {workspace.status}
        </span>
      </div>
    );
  const Icon = toolIcon(item.name);
  const cut = isCut(item);
  const running = !item.done && !cut;
  const reason = failureReason(item);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)]" data-testid="tool-card">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-1.5 lg:min-h-8 text-left text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="grid min-w-0 flex-1">
          <span className={cn("truncate font-medium text-foreground/85", running && "wz-shimmer")}>
            {toolLabel(item)}
          </span>
          {reason ? (
            <span data-testid="tool-reason" className="truncate text-[12px] max-sm:whitespace-normal">
              {reason}
            </span>
          ) : null}
        </span>
        <ToolStatus item={item} />
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <div
          data-testid="tool-details"
          className="mt-1 ml-6 grid gap-1 rounded-lg border bg-muted/30 px-3 py-2 text-muted-foreground text-xs"
        >
          <p className="tabular-nums">{timesOf(item)}</p>
          <p>{notKept(item.name)}</p>
        </div>
      ) : null}
    </div>
  );
}

/** A command that returned an error is calm (often it is an answer); any other failure is marked. */
function ToolStatus({ item }: { item: ToolItem }) {
  const icon = "size-3.5 shrink-0";
  if (isCut(item)) return <Minus aria-hidden className={icon} />;
  if (!item.done) return <Spinner className={icon} />;
  if (item.done.ok) return <Check role="img" aria-label="Done" className={cn(icon, "text-success")} />;
  return isCommand(item.name) ? (
    <CircleAlert role="img" aria-label="Failed" className={icon} />
  ) : (
    <X role="img" aria-label="Failed" className={cn(icon, "text-destructive")} />
  );
}

/** "Started 15:40:12 · took 3s". A row whose start is not loaded only has its end. */
function timesOf(item: ToolItem): string {
  const clock = (iso: string) =>
    timeText(new Date(iso), [], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const ended = item.done?.at;
  if (!item.at) return toolLabel(item);
  if (ended === item.at) return `Ended ${clock(item.at)}`;
  const end = ended
    ? ` · took ${formatDuration(Date.parse(ended) - Date.parse(item.at))}`
    : isCut(item)
      ? " · no outcome was reported"
      : " · still running";
  return `Started ${clock(item.at)}${end}`;
}

/** How a group member reads inside its fold: tools as compact rows, the rest by the stream. */
function GroupMember({
  item,
  renderItem,
}: {
  item: Item;
  renderItem?: ((item: Item) => ReactNode) | undefined;
}) {
  return item.kind === "tool" ? <CompactToolRow item={item} /> : <>{renderItem?.(item) ?? null}</>;
}

/**
 * D-04: a work group. Settled: one collapsed summary row ("Read 4 files, ran 3 commands") over its compact rows. Live
 * (the last entry of a running turn): only the work before the live tool, as one summary row; the live tool is in
 * `LiveWorkBlock`.
 */
export function WorkGroupRows({
  group,
  live = false,
  renderItem,
  defaultOpen = false,
}: {
  group: WorkGroup;
  live?: boolean;
  renderItem?: (item: Item) => ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <WorkGroupView
      group={group}
      live={live}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      renderItem={renderItem}
    />
  );
}

export function WorkGroupView({
  group,
  live = false,
  open,
  onToggle,
  renderItem,
}: {
  group: WorkGroup;
  live?: boolean;
  open: boolean;
  onToggle: () => void;
  renderItem?: ((item: Item) => ReactNode) | undefined;
}) {
  const liveTool = live ? group.liveTool : null;
  const summary = live ? group.earlierSummary : group.summary;
  // A live group with nothing before its live tool has no row of its own.
  if (live && !summary) return null;
  const members = liveTool ? group.members.filter((m) => m !== liveTool) : group.members;
  // A Codex steer can fold a segment while its command still runs (plan 02): the row says it is not finished.
  const busy = members.some((m) => m.kind === "tool" && !m.done && !m.cut);
  return (
    // The 44 px rows of a phone already hold the space between them.
    <div data-testid="tool-group" className="grid grid-cols-[minmax(0,1fr)] gap-1 max-lg:-my-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-11 w-fit max-w-full items-center gap-2 rounded-md py-0.5 text-left text-[13.5px] text-muted-foreground outline-none lg:min-h-0 transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        {busy ? (
          <Spinner className="size-3.5 shrink-0" />
        ) : (
          <Wrench aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0">{summary}</span>
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
      </button>
      <div hidden={!open} className={cn("grid-cols-[minmax(0,1fr)] gap-0.5 pl-3", open ? "grid" : "hidden")}>
        {members.map((item) => (
          <GroupMember key={item.key} item={item} renderItem={renderItem} />
        ))}
      </div>
    </div>
  );
}

/** ADR-0175: the first part of a long run of thoughts and work groups, one row that opens in place. */
export function EarlierSteps({ run, children }: { run: EarlierRun; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="earlier-steps" className="grid grid-cols-[minmax(0,1fr)] gap-3 max-lg:-my-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-fit max-w-full items-center gap-2 rounded-md py-0.5 text-left text-[13.5px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 lg:min-h-0"
      >
        <History aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0">{run.summary}</span>
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? <div className="grid grid-cols-[minmax(0,1fr)] gap-3 pl-3">{children}</div> : null}
    </div>
  );
}

/**
 * D-04: what a running turn does now, at the end of its running segment: "Working for {timer}" (the only ticking
 * component) and the latest tool as a compact row that shimmers while it runs.
 */
export function LiveWorkBlock({
  live,
  runtime,
  showLatest = true,
}: {
  live: LiveWork;
  runtime?: WorkSession["runtime"];
  showLatest?: boolean;
}) {
  const now = useNow(true);
  return (
    <div data-testid="live-work" className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <p className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
        {runtime ? <RuntimeLogo runtime={runtime} className="size-5 rounded-md" /> : null}
        <span data-testid="working" className="tabular-nums">
          {workingLabel(live.startedAt, now)}
        </span>
      </p>
      {showLatest && live.tool ? <CompactToolRow item={live.tool} /> : null}
    </div>
  );
}

const MARK_TONE: Readonly<Record<SteerMarkState, string>> = {
  waiting: "text-muted-foreground",
  // AA on both backgrounds (axe proves it in the e2e).
  received: "text-emerald-700 dark:text-emerald-400",
  own_turn: "text-muted-foreground",
  failed: "text-muted-foreground",
  cancelled: "text-muted-foreground",
  unsent: "text-muted-foreground",
};

function MarkIcon({ mark }: { mark: SteerMarkState }) {
  if (mark === "waiting") return <Spinner className="size-3" />;
  if (mark === "received") return <Check aria-hidden className="size-3.5" />;
  if (mark === "own_turn") return <CornerDownRight aria-hidden className="size-3" />;
  return <CircleAlert aria-hidden className="size-3" />;
}

/**
 * D-02, D-07: where a steer stands, above its bubble: "Steer · waiting to be read" (spinner, tooltip why), then "Steer
 * received" with a check in emerald, "Ran as the next turn" or why it never ran. Review WR-06: a mark is never a live
 * region of its own (it mounts with its text, which screen readers skip); `SteerAnnouncer` says "Steer received". The
 * waiting mark is a tab stop, so its tooltip also opens from the keyboard.
 */
export function SteerMark({ mark }: { mark: SteerMarkState }) {
  const waiting = mark === "waiting";
  const line = (
    <p
      data-testid="steer-mark"
      data-state={mark}
      tabIndex={waiting ? 0 : undefined}
      className={cn(
        "flex items-center gap-1 rounded-sm font-medium text-[11.5px] outline-none",
        waiting && "focus-visible:ring-[3px] focus-visible:ring-ring/40",
        MARK_TONE[mark],
      )}
    >
      <MarkIcon mark={mark} />
      {STEER_MARK_TEXT[mark]}
    </p>
  );
  return waiting ? <Tooltip content={STEER_WAITING_TOOLTIP}>{line}</Tooltip> : line;
}

/**
 * Review WR-06: of the prompts that were steering (`before`), those the device confirmed: joined a turn (`running` or
 * `completed`, `steeredInto` kept). One that ran as its own turn (`steeredInto` cleared) or still travels is not.
 */
export function receivedSteers(before: ReadonlySet<string>, prompts: readonly WorkPrompt[]): string[] {
  return prompts
    .filter(
      (p) => before.has(p.id) && !!p.steeredInto && (p.status === "running" || p.status === "completed"),
    )
    .map((p) => p.id);
}

/**
 * Review WR-06 (D-07): the stream's one persistent, visually hidden polite region. It is mounted empty and says
 * "Steer received" each time a steer moves from waiting to received, so screen readers announce it.
 */
export function SteerAnnouncer({ prompts }: { prompts: readonly WorkPrompt[] }) {
  const steering = useRef<Set<string> | null>(null);
  const [said, setSaid] = useState(0);
  useEffect(() => {
    const before = steering.current;
    steering.current = new Set(prompts.filter(isSteering).map((p) => p.id));
    // The first render only learns what is steering; a reload never announces old steers.
    if (before && receivedSteers(before, prompts).length > 0) setSaid((n) => n + 1);
  }, [prompts]);
  return (
    <p data-testid="steer-announcer" role="status" aria-live="polite" className="sr-only">
      {/* A trailing no-break space on every other one, so the same sentence twice is still a change to announce. */}
      {said > 0 ? `${STEER_MARK_TEXT.received}${said % 2 === 0 ? " " : ""}` : ""}
    </p>
  );
}
