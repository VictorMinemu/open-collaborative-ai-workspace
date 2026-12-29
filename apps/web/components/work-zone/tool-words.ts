import type { ToolItem } from "./timeline-model";

/**
 * ADR-0175: what a tool row says. The shared timeline carries a tool's kind, its times and its outcome, never what it
 * was asked or what it answered, so a row says that much in plain words and says what is not kept.
 */

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
/** "read 1 file" / "read 4 files". */
const counted = (verb: string, noun: string) => (n: number) => `${verb} ${n} ${noun}${plural(n, "", "s")}`;
/** "searched the web once" / "searched the web 3 times". */
const times = (phrase: string) => (n: number) => `${phrase} ${plural(n, "once", `${n} times`)}`;
/** "updated the plan" / "updated the plan 2 times". */
const repeated = (phrase: string) => (n: number) => (n === 1 ? phrase : `${phrase} ${n} times`);

interface ToolKind {
  /** Names match case-insensitively and whole, except the `ocw_` prefixes. */
  match: RegExp;
  /** Several of them in a group's summary. */
  say: (n: number) => string;
  /** One of them, as a thing: "Command", "File edit". */
  noun: string;
  running: string;
  done: string;
  failed: string;
}

const COMMAND: ToolKind = {
  match: /^(bash|shell|command|exec|commandexecution|bashoutput|killshell|killbash)$/i,
  say: counted("ran", "command"),
  noun: "Command",
  running: "Running a command",
  done: "Ran a command",
  // An exit code other than 0 is often an answer (a search without matches), not a fault.
  failed: "A command returned an error",
};

/** In summary order. */
const KINDS: readonly ToolKind[] = [
  {
    match: /^(read|view|notebookread|viewimage)$/i,
    say: counted("read", "file"),
    noun: "File read",
    running: "Reading a file",
    done: "Read a file",
    failed: "Could not read a file",
  },
  {
    match: /^(write|edit|multiedit|notebookedit|apply_patch|filechange)$/i,
    say: counted("edited", "file"),
    noun: "File edit",
    running: "Editing a file",
    done: "Edited a file",
    failed: "Could not edit a file",
  },
  COMMAND,
  {
    match: /^(grep|glob|search|ls|find|toolsearch)$/i,
    say: times("searched the code"),
    noun: "Code search",
    running: "Searching the code",
    done: "Searched the code",
    failed: "Could not search the code",
  },
  {
    match: /^websearch$/i,
    say: times("searched the web"),
    noun: "Web search",
    running: "Searching the web",
    done: "Searched the web",
    failed: "Could not search the web",
  },
  {
    match: /^webfetch$/i,
    say: counted("fetched", "page"),
    noun: "Page fetch",
    running: "Fetching a page",
    done: "Fetched a page",
    failed: "Could not fetch a page",
  },
  {
    match: /^ocw_browser_/i,
    say: times("used the browser"),
    noun: "Browser step",
    running: "Using the browser",
    done: "Used the browser",
    failed: "Could not use the browser",
  },
  {
    match: /^todowrite$/i,
    say: repeated("updated the plan"),
    noun: "Plan update",
    running: "Updating the plan",
    done: "Updated the plan",
    failed: "Could not update the plan",
  },
  {
    match: /^(task|agent)$/i,
    say: counted("ran", "subagent"),
    noun: "Subagent",
    running: "Running a subagent",
    done: "Ran a subagent",
    failed: "A subagent failed",
  },
  {
    match: /^ocw_session/i,
    say: repeated("updated the session"),
    noun: "Session update",
    running: "Updating the session",
    done: "Updated the session",
    failed: "Could not update the session",
  },
  {
    match: /^(workspace$|mcp__ocw__)/i,
    say: times("used Tandem tools"),
    noun: "Workspace step",
    running: "Using Tandem tools",
    done: "Used Tandem tools",
    failed: "Could not use Tandem tools",
  },
];

/** A kind the shared timeline does not name. */
const OTHER: Omit<ToolKind, "match" | "say"> = {
  noun: "Tool call",
  running: "Using a tool",
  done: "Used a tool",
  failed: "A tool failed",
};

const kindOf = (name: string) => KINDS.find((k) => k.match.test(name)) ?? OTHER;
const lower = (noun: string) => noun.charAt(0).toLowerCase() + noun.slice(1);

/**
 * D-04: a run of tools in words, kinds in a fixed order: "Read 4 files, ran 3 commands, searched the web 3 times".
 * Tools of no known kind are "used N other tool(s)", or "used N tool(s)" when nothing else ran. "" for no tools.
 */
export function workSummary(names: readonly string[]): string {
  const counts = new Array<number>(KINDS.length).fill(0);
  let other = 0;
  for (const name of names) {
    const i = KINDS.findIndex((k) => k.match.test(name));
    if (i === -1) other++;
    else counts[i] = (counts[i] ?? 0) + 1;
  }
  const parts = KINDS.flatMap((k, i) => (counts[i] ? [k.say(counts[i])] : []));
  if (other > 0) parts.push(counted("used", parts.length > 0 ? "other tool" : "tool")(other));
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `workSummary` of these tools and how many failed: "Ran 5 commands · 1 failed". */
export function toolsSummary(tools: readonly ToolItem[]): string {
  const text = workSummary(tools.map((t) => t.name));
  const failed = tools.filter((t) => t.done?.ok === false).length;
  return failed > 0 ? `${text} · ${failed} failed` : text;
}

/** "Command", "File edit", or "Tool call" for a kind the timeline does not name. */
export const toolNoun = (name: string): string => kindOf(name).noun;

export const isCommand = (name: string): boolean => kindOf(name) === COMMAND;

/** Its turn is over and no answer came: it neither runs nor has an outcome. */
export const isCut = (item: ToolItem): boolean => !item.done && item.cut === true;

/** What the tool is doing, did or could not do. */
export function toolLabel(item: Pick<ToolItem, "name" | "done" | "cut">): string {
  const kind = kindOf(item.name);
  if (item.done) return item.done.ok ? kind.done : kind.failed;
  return item.cut ? `A ${lower(kind.noun)} did not finish` : kind.running;
}

/** Under a failed row, without opening it: what is known of the failure, and what is not kept. */
export function failureReason(item: ToolItem): string | null {
  if (item.done?.ok !== false) return null;
  const { exitCode } = item.done;
  if (isCommand(item.name))
    return `${typeof exitCode === "number" ? `Exit code ${exitCode}. ` : ""}Its output is not kept in this timeline.`;
  return kindOf(item.name) === OTHER
    ? "Which tool it was and why it failed are not kept in this timeline."
    : `Why this ${lower(toolNoun(item.name))} failed is not kept in this timeline.`;
}

/** In an opened row. */
export const notKept = (name: string): string =>
  isCommand(name)
    ? "The command and its output are not kept in this timeline."
    : "What it was asked and what it answered are not kept in this timeline.";
