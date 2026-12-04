import type { WorkPrompt } from "@ocw/contracts";
import type { Item } from "./event-stream";
import type { Turn } from "./turn-summary";

/**
 * 07.13.1.1.6 (D-02, D-04, ADR-0053): the pure model of the Work Zone timeline, so the stream only renders it. A turn
 * reduces to segments split at each joined steer ("Worked for", then "Continued for"); each segment is notes and work
 * groups (consecutive tools, thoughts and resolved approvals) summed up in words; a running turn has one live block.
 * Written for this repo after reading T3 Code's timeline for UX only (no code copied).
 */

export type PromptItem = Extract<Item, { kind: "prompt" }>;
export type ToolItem = Extract<Item, { kind: "tool" }>;
export type ThinkingItem = Extract<Item, { kind: "thinking" }>;

/** Consecutive tools, thoughts and resolved approvals of one segment, behind one summary row. */
export interface WorkGroup {
  kind: "group";
  key: string;
  members: Item[];
  tools: ToolItem[];
  thoughts: ThinkingItem[];
  /** "Read 4 files, ran 3 commands", or "Thought" for a group without tools. */
  summary: string;
  /** The latest tool, shown live: set only on the last entry of the running segment of a running turn. */
  liveTool: ToolItem | null;
  /** The tools before `liveTool`, in words ("" when nothing is live or nothing came before it). */
  earlierSummary: string;
}

/** A segment's row: a lone item (a note, a pending approval, an error…) or a work group. */
export type SegmentEntry = { kind: "item"; key: string; item: Item } | WorkGroup;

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

/** The running turn's live block: "Working for {timer}", its latest thought and its latest tool. */
export interface LiveWork {
  startedAt: string | null;
  thought: ThinkingItem | null;
  tool: ToolItem | null;
}

/** Where a steer stands, each with one fixed sentence (D-02). */
export type SteerMark = "waiting" | "received" | "own_turn" | "failed" | "cancelled";

export interface TurnView {
  turn: Turn;
  segments: Segment[];
  /** The steers that joined this turn, in order (each also sits in its segment's `after`). */
  steers: PromptItem[];
  /** Steers sent into this turn that have not joined yet, by dispatch time: shown at its end, "waiting to be read". */
  waiting: WorkPrompt[];
  live: LiveWork | null;
  /** The turn's own prompt was a steer: run as the next turn, or ended without running. */
  mark: "own_turn" | "failed" | "cancelled" | null;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
/** "read 1 file" / "read 4 files". */
const counted = (verb: string, noun: string) => (n: number) => `${verb} ${n} ${noun}${plural(n, "", "s")}`;
/** "searched the web once" / "searched the web 3 times". */
const times = (phrase: string) => (n: number) => `${phrase} ${plural(n, "once", `${n} times`)}`;
/** "updated the plan" / "updated the plan 2 times". */
const repeated = (phrase: string) => (n: number) => (n === 1 ? phrase : `${phrase} ${n} times`);

/** The kinds of work in summary order. Names match case-insensitively and whole, except the `ocw_` prefixes. */
const CATEGORIES: ReadonlyArray<{ match: RegExp; say: (n: number) => string }> = [
  { match: /^(read|view|notebookread|viewimage)$/i, say: counted("read", "file") },
  { match: /^(write|edit|multiedit|notebookedit|apply_patch|filechange)$/i, say: counted("edited", "file") },
  {
    match: /^(bash|shell|command|exec|commandexecution|bashoutput|killshell|killbash)$/i,
    say: counted("ran", "command"),
  },
  { match: /^(grep|glob|search|ls|find|toolsearch)$/i, say: times("searched the code") },
  { match: /^websearch$/i, say: times("searched the web") },
  { match: /^webfetch$/i, say: counted("fetched", "page") },
  { match: /^ocw_browser_/i, say: times("used the browser") },
  { match: /^todowrite$/i, say: repeated("updated the plan") },
  { match: /^(task|agent)$/i, say: counted("ran", "subagent") },
  { match: /^ocw_session/i, say: repeated("updated the session") },
];

/**
 * D-04: a run of tools in words, kinds in a fixed order: "Read 4 files, ran 3 commands, searched the web 3 times".
 * Tools of no known kind are "used N other tool(s)", or "used N tool(s)" when nothing else ran. "" for no tools.
 */
export function workSummary(names: readonly string[]): string {
  const counts = new Array<number>(CATEGORIES.length).fill(0);
  let other = 0;
  for (const name of names) {
    const i = CATEGORIES.findIndex((c) => c.match.test(name));
    if (i === -1) other++;
    else counts[i] = (counts[i] ?? 0) + 1;
  }
  const parts = CATEGORIES.flatMap((c, i) => (counts[i] ? [c.say(counts[i])] : []));
  if (other > 0) parts.push(counted("used", parts.length > 0 ? "other tool" : "tool")(other));
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** An approval nobody decided yet (an unknown one reads as pending, as its line does). */
const isPendingApproval = (i: Item) =>
  i.kind === "approval" && (i.approval?.status ?? "pending") === "pending";

/** Work that folds into a group: tools, thoughts and approvals already decided. */
const isGroupMember = (i: Item) =>
  i.kind === "tool" || i.kind === "thinking" || (i.kind === "approval" && !isPendingApproval(i));

/** The account switch line's test id (event-stream's `ACCOUNT_SWITCH_LINE`, 07.18). */
const ACCOUNT_SWITCH = "account-switch-line";

/** What stays visible below a done segment's fold: errors, pending approvals, account switches (07.18). */
const pinnedWhenDone = (i: Item) =>
  i.kind === "error" || isPendingApproval(i) || (i.kind === "system" && i.testId === ACCOUNT_SWITCH);

const toolsOf = (items: readonly Item[]) => items.filter((i): i is ToolItem => i.kind === "tool");
const thoughtsOf = (items: readonly Item[]) => items.filter((i): i is ThinkingItem => i.kind === "thinking");
const names = (tools: readonly ToolItem[]) => tools.map((t) => t.name);

/** Consecutive group members become one group (when they hold a tool or a thought); anything else is its own entry. */
function groupEntries(items: readonly Item[]): SegmentEntry[] {
  const out: SegmentEntry[] = [];
  let run: Item[] = [];
  const flush = () => {
    const tools = toolsOf(run);
    const thoughts = thoughtsOf(run);
    const [first] = run;
    if (first && tools.length + thoughts.length > 0) {
      out.push({
        kind: "group",
        key: `g-${first.key}`,
        members: run,
        tools,
        thoughts,
        summary: tools.length > 0 ? workSummary(names(tools)) : "Thought",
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
    flush();
    out.push({ kind: "item", key: item.key, item });
  }
  flush();
  return out;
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

/**
 * D-02, D-04: what a turn shows. Its items become segments of notes and work groups; while it runs, the last entry of
 * its last segment shows its latest tool live and the turn has a live block (start, latest thought, latest tool).
 */
export function buildTurnView(turn: Turn, _prompts: readonly WorkPrompt[]): TurnView {
  const current = newSegment(`w-${turn.promptId ?? turn.prompt?.key ?? "loose"}`, "worked", turn.startedAt);
  current.done = turn.done;
  current.endedAt = turn.done ? turn.endedAt : null;
  const segments = [finishSegment(current, turn.items)];

  let live: LiveWork | null = null;
  if (!turn.done) {
    const last = segments.at(-1)?.entries.at(-1);
    if (last?.kind === "group") {
      last.liveTool = last.tools.at(-1) ?? null;
      last.earlierSummary = last.liveTool ? workSummary(names(last.tools.slice(0, -1))) : "";
    }
    live = {
      startedAt: turn.startedAt,
      thought: thoughtsOf(turn.items).at(-1) ?? null,
      tool: toolsOf(turn.items).at(-1) ?? null,
    };
  }
  return { turn, segments, steers: [], waiting: [], live, mark: null };
}
