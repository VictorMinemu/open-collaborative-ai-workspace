import type {
  WorkApproval,
  WorkConnectorCallState,
  WorkPrompt,
  WorkSession,
  WorkSessionEventRecord,
} from "@ocw/contracts";
import type { Item } from "./event-stream";
import { isSteering } from "./prompt-state";
import { toolsSummary } from "./tool-words";
import { formatDuration, type Turn, turnDuration } from "./turn-summary";

// Review WR-08: re-exported for the model's callers; they live in the dependency-free `prompt-state.ts`.
export { queuedPrompts, queuePositionLabel } from "./prompt-state";
export { workSummary } from "./tool-words";

/**
 * 07.13.1.1.6 (D-02, D-04, ADR-0053): the pure model of the Work Zone timeline, so the stream only renders it. A turn
 * reduces to segments split at each joined steer ("Worked for", then "Continued for"); each segment is notes, thoughts
 * and work groups (consecutive tools and resolved approvals) summed up in words; a running turn has one live block.
 * Written for this repo after reading T3 Code's timeline for UX only (no code copied).
 */

export type PromptItem = Extract<Item, { kind: "prompt" }>;
export type ToolItem = Extract<Item, { kind: "tool" }>;
export type ThinkingItem = Extract<Item, { kind: "thinking" }>;

/** 07.42-17: a connector call as the events tell it: ids and a state. What it was is each viewer's own read. */
export interface ConnectorCallPlace {
  callId: string;
  /** The prompt that leads its turn. Null when nothing loaded says so: then there is no way to read the call. */
  promptId: string | null;
  state: WorkConnectorCallState;
  approvalId: string | null;
  /** Since when it stands as it does. */
  since: string;
}

/**
 * Every connector call the events name, by its id, as it stands now. The events carry no prompt, so it is the turn's
 * they sit in; when its start is not loaded, the one its end names, else the prompt that runs now.
 */
export function connectorCalls(
  events: readonly WorkSessionEventRecord[],
  prompts: readonly WorkPrompt[],
): Map<string, ConnectorCallPlace> {
  const calls = new Map<string, ConnectorCallPlace>();
  let turn: string | null = null;
  let homeless: ConnectorCallPlace[] = [];
  const settle = (promptId: string | null) => {
    for (const call of homeless) call.promptId = promptId;
    homeless = [];
  };
  for (const { at, event } of events) {
    if (event.type === "prompt.started") {
      settle(null);
      turn = event.promptId;
    } else if (event.type === "prompt.completed") {
      // A message that joined the turn ends on its own, and never leads it.
      if (turn === null) settle(event.promptId);
      if (turn === event.promptId) turn = null;
    } else if (event.type === "connector.call") {
      const known = calls.get(event.callId);
      const call = known ?? {
        callId: event.callId,
        promptId: turn,
        state: event.state,
        approvalId: null,
        since: at,
      };
      if (event.state !== call.state) call.since = at;
      call.state = event.state;
      call.approvalId = event.approvalId ?? call.approvalId;
      if (known) continue;
      calls.set(call.callId, call);
      if (turn === null) homeless.push(call);
    }
  }
  if (homeless.length > 0)
    settle(prompts.findLast((p) => p.status === "running" && !p.steeredInto)?.id ?? null);
  return calls;
}

export interface Waiting {
  approval: WorkApproval | null;
  call: (ConnectorCallPlace & { promptId: string }) | null;
  /** Everything that waits, this one too. */
  count: number;
}

/** What the banner asks: of the runtime's own approvals and the connector calls, the one that waits longest. */
export function oldestWaiting(
  approvals: readonly WorkApproval[],
  calls: ReadonlyMap<string, ConnectorCallPlace>,
): Waiting | null {
  const pending = approvals.filter((a) => a.status === "pending");
  const held = [...calls.values()].filter(
    (c): c is ConnectorCallPlace & { promptId: string } =>
      c.state === "awaiting_approval" && c.approvalId !== null && c.promptId !== null,
  );
  const [approval = null] = pending;
  const [call = null] = held;
  if (!approval && !call) return null;
  const count = pending.length + held.length;
  return call && (!approval || Date.parse(call.since) < Date.parse(approval.createdAt))
    ? { approval: null, call, count }
    : { approval, call: null, count };
}

/** Consecutive tools and resolved approvals of one segment, behind one summary row. */
export interface WorkGroup {
  kind: "group";
  key: string;
  members: Item[];
  tools: ToolItem[];
  /** "Read 4 files, ran 3 commands · 1 failed". */
  summary: string;
  /** The latest tool, shown live: set only on the last entry of the running segment of a running turn. */
  liveTool: ToolItem | null;
  /** The tools before `liveTool`, in words ("" when nothing is live or nothing came before it). */
  earlierSummary: string;
}

/** ADR-0175: consecutive thoughts as one row, where they happened, never inside a work group. */
export interface ThoughtEntry {
  kind: "thought";
  /** The first thought's key. */
  key: string;
  members: ThinkingItem[];
  text: string;
  /** The last thing the running turn did: "Thinking", also without text. */
  live: boolean;
  /** Verbose shows the text at once. */
  open?: boolean;
}

/** ADR-0175: the first part of a long run of thoughts and work groups, behind one row. */
export interface EarlierRun {
  kind: "earlier";
  key: string;
  entries: SegmentEntry[];
  summary: string;
}

/** A segment's row: a lone item (a note, a pending approval, an error…), a thought, a work group or an earlier run. */
export type SegmentEntry = { kind: "item"; key: string; item: Item } | ThoughtEntry | WorkGroup | EarlierRun;

/** A turn's work between steers: "Worked for …" before the first joined steer, "Continued for …" after each one. */
export interface Segment {
  key: string;
  label: "worked" | "continued";
  startedAt: string | null;
  /** The join of the steer that closed it, the turn's end for the last one, null while it runs. */
  endedAt: string | null;
  entries: SegmentEntry[];
  /** Kept visible below a done segment's fold: errors, pending approvals, account switches. */
  pinned: Item[];
  /** Steers that joined right after this segment, rendered between it and the next one (never inside a fold). */
  after: PromptItem[];
  done: boolean;
}

/** The running turn's live block: "Working for {timer}" and its latest tool. */
export interface LiveWork {
  startedAt: string | null;
  tool: ToolItem | null;
}

/** Where a steer stands, each with one fixed sentence (D-02). */
export type SteerMark = "waiting" | "received" | "own_turn" | "failed" | "cancelled" | "unsent";

export interface TurnView {
  turn: Turn;
  segments: Segment[];
  /** The steers that joined this turn, in order (each also sits in `before` or in its segment's `after`). */
  steers: PromptItem[];
  /** Review IN-08: steers that joined before any work, shown right after the turn's prompt (no empty fold). */
  before: PromptItem[];
  /** Steers sent into this turn that have not joined yet, by dispatch time: shown at its end, "waiting to be read". */
  waiting: WorkPrompt[];
  live: LiveWork | null;
  /** The turn's own prompt was a steer (run as the next turn, or ended without running) or was never sent. */
  mark: "own_turn" | "failed" | "cancelled" | "unsent" | null;
}

/** An approval nobody decided yet (an unknown one reads as pending, as its line does). */
const isPendingApproval = (i: Item) =>
  i.kind === "approval" && (i.approval?.status ?? "pending") === "pending";

/** Work that folds into a group: tools and approvals already decided. */
const isGroupMember = (i: Item) => i.kind === "tool" || (i.kind === "approval" && !isPendingApproval(i));

/** The account switch line's test id (event-stream's `ACCOUNT_SWITCH_LINE`, 07.18). */
const ACCOUNT_SWITCH = "account-switch-line";

/**
 * What stays visible below a done segment's fold: errors, pending approvals, account switches (07.18) and, review IN-06
 * (D-04: "assistant text between tool runs stays visible"), the agent's notes. 07.42-17: also a connect card, and a
 * connector call a person was asked about or has to check. Only work folds.
 */
const pinnedWhenDone = (i: Item) =>
  i.kind === "error" ||
  isPendingApproval(i) ||
  (i.kind === "system" && i.testId === ACCOUNT_SWITCH) ||
  i.kind === "connect" ||
  (i.kind === "connector" && (i.approvalId !== null || i.state === "unknown")) ||
  (i.kind === "assistant" && !i.streaming);

const toolsOf = (items: readonly Item[]) => items.filter((i): i is ToolItem => i.kind === "tool");

/** Puts a thought after what is there: joined to the thought before it, else a row of its own. */
function pushThought(out: SegmentEntry[], item: ThinkingItem, open?: boolean) {
  const last = out.at(-1);
  if (last?.kind === "thought") {
    last.members.push(item);
    last.text += `\n\n${item.text}`;
    return;
  }
  const { key, text } = item;
  out.push({ kind: "thought", key, members: [item], text, live: false, ...(open ? { open } : {}) });
}

/**
 * Consecutive tools and decided approvals become one group (when they hold a tool); a thought with text is a row of its
 * own, joined to the one right before it; anything else is its own entry. A thought without text is no row, and never
 * splits the work around it.
 */
function groupEntries(items: readonly Item[]): SegmentEntry[] {
  const out: SegmentEntry[] = [];
  let run: Item[] = [];
  const flush = () => {
    const tools = toolsOf(run);
    const [first] = run;
    if (first && tools.length > 0) {
      out.push({
        kind: "group",
        key: `g-${first.key}`,
        members: run,
        tools,
        summary: toolsSummary(tools),
        liveTool: null,
        earlierSummary: "",
      });
    } else {
      for (const item of run) out.push({ kind: "item", key: item.key, item });
    }
    run = [];
  };
  for (const item of items) {
    if (isGroupMember(item)) {
      run.push(item);
      continue;
    }
    if (item.kind === "thinking") {
      if (!item.text.trim()) continue;
      flush();
      pushThought(out, item);
      continue;
    }
    flush();
    out.push({ kind: "item", key: item.key, item });
  }
  flush();
  return out;
}

/** Every step on its own, in order (Verbose, Summary): only consecutive thoughts are joined, and shown open. */
export function stepEntries(items: readonly Item[]): SegmentEntry[] {
  const out: SegmentEntry[] = [];
  for (const item of items) {
    if (item.kind !== "thinking") out.push({ kind: "item", key: item.key, item });
    else if (item.text.trim()) pushThought(out, item, true);
  }
  return out;
}

/** A run of thoughts and work groups longer than this keeps its last `RUN_KEPT` rows; the rest is one row. */
const RUN_SHOWN = 8;
const RUN_KEPT = 6;

/** ADR-0175: a turn that alternates thoughts and tools stays short: "Earlier: read 17 files, ran 4 commands · 1 failed". */
export function foldEarlier(entries: readonly SegmentEntry[]): SegmentEntry[] {
  const out: SegmentEntry[] = [];
  let run: Array<ThoughtEntry | WorkGroup> = [];
  const flush = () => {
    let cut = run.length > RUN_SHOWN ? run.length - RUN_KEPT : 0;
    // What stays starts with a thought, not with the work that followed a folded one.
    if (cut > 0 && run[cut]?.kind === "group" && run[cut - 1]?.kind === "thought") cut++;
    const earlier = run.slice(0, cut);
    const [first] = earlier;
    if (first) {
      const said = toolsSummary(earlier.flatMap((e) => (e.kind === "group" ? e.tools : [])));
      out.push({
        kind: "earlier",
        key: `r-${first.key}`,
        entries: earlier,
        summary: `Earlier: ${said.charAt(0).toLowerCase()}${said.slice(1)}`,
      });
    }
    out.push(...run.slice(earlier.length));
    run = [];
  };
  for (const entry of entries) {
    if (entry.kind === "thought" || entry.kind === "group") {
      run.push(entry);
      continue;
    }
    flush();
    out.push(entry);
  }
  flush();
  return out;
}

/**
 * Work outside a loaded turn: its prompt scrolled out of the window, or a background helper went on after the turn
 * ended. It folds like a turn's work, so a long session never lists hundreds of tools one by one. Only Verbose does.
 */
export function looseEntries(items: readonly Item[], mode: "normal" | "verbose" | "summary"): SegmentEntry[] {
  return mode === "verbose" ? stepEntries(items) : foldEarlier(groupEntries(items));
}

/** Folds a segment's items: a done one pins what must stay visible, then its work becomes groups. */
function finishSegment(segment: Segment, items: readonly Item[]): Segment {
  segment.pinned = segment.done ? items.filter(pinnedWhenDone) : [];
  segment.entries = groupEntries(segment.done ? items.filter((i) => !pinnedWhenDone(i)) : items);
  return segment;
}

const newSegment = (key: string, label: Segment["label"], startedAt: string | null): Segment => ({
  key,
  label,
  startedAt,
  endedAt: null,
  entries: [],
  pinned: [],
  after: [],
  done: false,
});

const byDispatch = (a: WorkPrompt, b: WorkPrompt) =>
  (a.dispatchedAt ?? a.createdAt).localeCompare(b.dispatchedAt ?? b.createdAt);

/**
 * D-02, D-04: what a turn shows. Each joined steer (`prompt.steered`, at its event position) closes the segment before
 * it ("Worked for", done) and opens a "Continued" one; two steers with nothing between them share one gap, and a done
 * turn drops an empty trailing "Continued". Steers not joined yet wait at the end of the turn (`waiting`). While the
 * turn runs, the last entry of its last segment shows its latest tool or its thought live and the turn has a live block
 * (start, latest tool). A steer that never ran has no segments, only its mark.
 */
export function buildTurnView(
  turn: Turn,
  prompts: readonly WorkPrompt[],
  /**
   * Review WR-03: the session runs this turn now (`liveTurnId`). A turn left without its completion (a device that
   * died without `finish()`) is not: it never ticks and keeps its last tool in its group.
   */
  running: boolean = !turn.done,
): TurnView {
  const own = turn.prompt?.kind === "prompt" ? turn.prompt : null;
  const mark = own?.unsent ? "unsent" : (own?.steerEnded ?? (own?.fromSteer ? "own_turn" : null));
  let waiting = turn.promptId
    ? prompts.filter((p) => isSteering(p) && p.steeredInto === turn.promptId).sort(byDispatch)
    : [];
  if (own?.steerEnded || own?.unsent)
    return { turn, segments: [], steers: [], before: [], waiting, live: null, mark };

  const steers: PromptItem[] = [];
  const before: PromptItem[] = [];
  const closed: Array<{ segment: Segment; items: Item[] }> = [];
  let current = {
    segment: newSegment(`w-${turn.promptId ?? turn.prompt?.key ?? "loose"}`, "worked", turn.startedAt),
    items: [] as Item[],
  };
  for (const item of turn.items) {
    if (!(item.kind === "prompt" && item.steered)) {
      current.items.push(item);
      continue;
    }
    steers.push(item);
    // Review IN-09: a join confirmed after the turn ended (a late receipt) closes its segment at the turn's end.
    const late = turn.done && turn.endedAt && item.at && Date.parse(item.at) > Date.parse(turn.endedAt);
    const at = late ? turn.endedAt : (item.at ?? null);
    const previous = closed.at(-1);
    if (!previous && current.items.length === 0) {
      // Review IN-08: nothing ran yet: no "Worked for 0s" fold; the steer sits before the work, which starts here.
      before.push(item);
      current.segment.startedAt = at;
      continue;
    }
    if (previous && current.segment.label === "continued" && current.items.length === 0) {
      // Back to back with the steer before it: same gap, the next segment starts at this join.
      previous.segment.after.push(item);
      current.segment.startedAt = at;
      continue;
    }
    current.segment.done = true;
    current.segment.endedAt = at;
    current.segment.after.push(item);
    closed.push(current);
    current = { segment: newSegment(`c-${item.key}`, "continued", at), items: [] };
  }
  current.segment.done = turn.done;
  current.segment.endedAt = turn.done ? turn.endedAt : null;
  const emptyTail = turn.done && current.segment.label === "continued" && current.items.length === 0;
  if (!emptyTail) closed.push(current);
  const segments = closed.map(({ segment, items }) => finishSegment(segment, items));

  let live: LiveWork | null = null;
  if (!turn.done && running) {
    const entries = segments.at(-1)?.entries ?? [];
    const ending = current.items.at(-1);
    const thinking = ending?.kind === "thinking";
    // ADR-0175: a thought the turn ends with is what it does now, also one without text.
    if (thinking && !ending.text.trim() && entries.at(-1)?.kind !== "thought")
      entries.push({ kind: "thought", key: ending.key, members: [ending], text: "", live: true });
    const last = entries.at(-1);
    if (last?.kind === "thought") last.live = thinking;
    if (last?.kind === "group") {
      last.liveTool = last.tools.at(-1) ?? null;
      last.earlierSummary = toolsSummary(last.tools.slice(0, -1));
    }
    // Review IN-09: the running segment's latest tool, never folded work from before a join; a command
    // still running from before it (Codex joins at once, mid-command) stays live until it ends.
    // 07.42-17: a connector call is newer than the tools before it, and has a row of its own.
    const now = current.items.slice(
      current.items.findLastIndex((i) => i.kind === "connector" || i.kind === "connect") + 1,
    );
    live = {
      startedAt: turn.startedAt,
      // A finished tool stays above the thought that came after it; only one still running is shown below.
      tool: (thinking ? null : toolsOf(now).at(-1)) ?? toolsOf(turn.items).findLast((t) => !t.done) ?? null,
    };
  }
  // A receipt can arrive before the refreshed queue. It supersedes only its own waiting mark.
  if (waiting.length && steers.length) {
    const received = new Set(steers.map((item) => item.promptId));
    waiting = waiting.filter((p) => !received.has(p.id));
  }
  return { turn, segments, steers, before, waiting, live, mark };
}

/** A turn in flight: running, waiting on an approval, or starting (the session's status). */
const runsTurns = (status: WorkSession["status"]) =>
  status === "running" || status === "waiting_approval" || status === "provisioning";

/**
 * Review WR-03: the one turn that is live: the last turn not done, and only while the session runs turns. An older
 * turn left without its completion, or any turn of an idle or offline session, is never live (no "Working for…").
 */
export function liveTurnId(
  turns: ReadonlyArray<Pick<Turn, "promptId" | "done">>,
  session: Pick<WorkSession, "status">,
): string | null {
  if (!runsTurns(session.status)) return null;
  return turns.findLast((t) => t.promptId !== null && !t.done)?.promptId ?? null;
}

/** D-04: "Worked for 2m 4s" / "Continued for 12s", or "Worked" / "Continued" while it runs or without times. */
export function segmentLabel(segment: Pick<Segment, "label" | "startedAt" | "endedAt">): string {
  const word = segment.label === "worked" ? "Worked" : "Continued";
  const duration = turnDuration(segment);
  return duration ? `${word} for ${duration}` : word;
}

/** D-04: the live header, counted from the turn's start: "Working for 12s", "Working…" when the start is unknown. */
export function workingLabel(startedAt: string | null, now: number): string {
  if (!startedAt) return "Working…";
  return `Working for ${formatDuration(now - new Date(startedAt).getTime())}`;
}

/**
 * Review IN-07 kept: steers travelling into a turn that is not in the loaded events (a paginated or replayed window),
 * by dispatch time, so they are shown loose instead of inside whichever turn is open.
 */
export function looseSteering(prompts: readonly WorkPrompt[], turnIds: Iterable<string>): WorkPrompt[] {
  const loaded = new Set(turnIds);
  return prompts.filter((p) => isSteering(p) && !loaded.has(p.steeredInto ?? "")).sort(byDispatch);
}

/** D-02: one fixed sentence per steer state, the same in every theme and for every viewer. */
export const STEER_MARK_TEXT: Readonly<Record<SteerMark, string>> = {
  waiting: "Steer · waiting to be read",
  received: "Steer received",
  own_turn: "Ran as the next turn",
  failed: "Steer failed · it was not run",
  cancelled: "Steer cancelled · the turn was stopped",
  unsent: "Not sent · stopped before the agent got it",
};

/** D-02: why a steer may wait (Claude reads steers between tool steps; a long command delays it). */
export const STEER_WAITING_TOOLTIP = "The agent reads it after the current step finishes";

/** D-01: the chat shows this many queued prompts, then "Show all N queued". */
export const QUEUED_SHOWN = 3;

/** D-01: "Show all 4 queued". */
export const showAllQueuedLabel = (count: number): string => `Show all ${count} queued`;

const workspaceLabels = new Map([
  ["whoami", "Identify member"],
  ["search", "Search workspace"],
  ["read", "Read conversation"],
  ["post", "Post message"],
  ["ask_agent", "Asked an agent"],
  ["memory", "Memory"],
  ["tasks", "Tasks"],
  ["files", "Read files"],
]);
/** No raw summary, output, reference or SDK diagnostics in an expanded row. */
export function workspaceOutcome(item: ToolItem) {
  if (!item.name.startsWith("mcp__ocw__")) return null;
  const label = workspaceLabels.get(item.name.slice("mcp__ocw__".length)) ?? "Tandem tools";
  const done = item.done;
  if (!done) return { label, status: "Working" };
  switch (done.summary) {
    case "unknown":
      return { label, status: "Outcome unknown" };
    case "denied":
      return { label, status: "Not allowed" };
    case "pending":
      return {
        label,
        status: item.name === "mcp__ocw__memory" ? "Waiting for approval" : "Waiting for a reply",
      };
    case "conflict":
      return { label, status: "The item changed" };
    case "invalid":
      return { label, status: "Request unavailable" };
    default:
      return { label, status: done.ok ? "Completed" : "Unavailable" };
  }
}
