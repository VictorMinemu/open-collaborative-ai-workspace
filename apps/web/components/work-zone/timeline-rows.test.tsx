import type { WorkPrompt, WorkSession } from "@ocw/contracts";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item } from "./event-stream";
import {
  type SteerMark as Mark,
  STEER_MARK_TEXT,
  STEER_WAITING_TOOLTIP,
  type WorkGroup,
} from "./timeline-model";
import {
  anchorDelta,
  anchorTarget,
  CompactToolRow,
  CompactToolRowView,
  EarlierSteps,
  LiveWorkBlock,
  receivedSteers,
  SteerAnnouncer,
  SteerMark,
  WorkGroupRows,
  WorkGroupView,
} from "./timeline-rows";
import { type Turn, TurnSummary } from "./turn-summary";

/**
 * 07.13.1.1.6 (D-02, D-04, D-07): the compact work log's rows. Static markup in node (no DOM); clicks are proven on the
 * hookless views by calling their handlers.
 */

const NOW = Date.parse("2026-12-04T10:05:00.000Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

type ToolItem = Extract<Item, { kind: "tool" }>;

const tool = (key: string, name: string, done: ToolItem["done"] = null): ToolItem => ({
  kind: "tool",
  key,
  name,
  summary: `${name} ${key}.md`,
  done,
});
const ok = (output?: string): ToolItem["done"] => ({ ok: true, summary: "ok", output });
const group = (members: Item[], over: Partial<WorkGroup> = {}): WorkGroup => {
  const tools = members.filter((m): m is ToolItem => m.kind === "tool");
  return {
    kind: "group",
    key: `g-${members[0]?.key}`,
    members,
    tools,
    summary: "Read 1 file, ran 1 command",
    liveTool: null,
    earlierSummary: "",
    ...over,
  };
};

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** Every opening tag of an element with `data-testid` = `id`. */
const tagsOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`, "g")) ?? [];

/** The markup after the first element with `data-testid` = `id`. */
const from = (html: string, id: string) => {
  const at = html.indexOf(`data-testid="${id}"`);
  return at < 0 ? "" : html.slice(html.indexOf(">", at) + 1);
};

/** Walks an element tree (not rendered: components stay elements) for the first element whose props match. */
function find(node: ReactNode, match: (props: Record<string, unknown>) => boolean): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, match);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (match(props)) return node;
  return find(props.children as ReactNode, match);
}

/** Calls the found element's onClick (fails the test when there is none). */
function clickOn(element: ReactElement | null) {
  const onClick = (element?.props as { onClick?: () => void } | undefined)?.onClick;
  if (!onClick) throw new Error("no clickable element found");
  onClick();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("LiveWorkBlock (D-04)", () => {
  it("reads 'Working for {timer}', and the live tool shimmering while it runs", () => {
    const html = renderToStaticMarkup(
      <LiveWorkBlock
        live={{
          startedAt: ago(75),
          tool: tool("e3", "Read"),
        }}
      />,
    );
    expect(tagsOf(html, "working")).toHaveLength(1);
    expect(text(from(html, "working"))).toMatch(/^Working for 1m 15s/);
    expect(tagsOf(html, "tool-card")).toHaveLength(1);
    expect(text(from(html, "tool-card"))).toContain("Reading a file");
    expect(html).toContain("wz-shimmer");
  });

  it("stops shimmering once the tool is done, and reads 'Working…' without a start", () => {
    const html = renderToStaticMarkup(
      <LiveWorkBlock live={{ startedAt: null, tool: tool("e3", "Read", ok()) }} />,
    );
    expect(text(from(html, "working"))).toMatch(/^Working…/);
    expect(html).not.toContain("wz-shimmer");
  });
});

describe("CompactToolRow (D-04)", () => {
  const failed = (exitCode?: number | null): ToolItem["done"] => ({
    ok: false,
    summary: "private-reason",
    exitCode,
  });
  const row = (item: ToolItem, open = false) =>
    renderToStaticMarkup(<CompactToolRowView item={item} open={open} onToggle={() => {}} />);

  it("is one compact row: what it did in words and its status, its details closed", () => {
    const html = renderToStaticMarkup(<CompactToolRow item={tool("e1", "Bash", ok("hello"))} />);
    expect(tagsOf(html, "tool-card")).toHaveLength(1);
    expect(text(html)).toBe("Ran a command");
    expect(html).toContain('aria-label="Done"');
    expect(tagsOf(html, "tool-details")).toHaveLength(0);
    expect(html).toContain('aria-expanded="false"');
  });

  it.each([
    ["Bash", "Running a command", "Ran a command", "A command returned an error"],
    ["Read", "Reading a file", "Read a file", "Could not read a file"],
    ["Edit", "Editing a file", "Edited a file", "Could not edit a file"],
    ["Grep", "Searching the code", "Searched the code", "Could not search the code"],
    ["WebFetch", "Fetching a page", "Fetched a page", "Could not fetch a page"],
    ["Tool", "Using a tool", "Used a tool", "A tool failed"],
  ])("%s reads by its status: %s, %s, %s", (name, running, done, broken) => {
    expect(text(row(tool("e1", name)))).toContain(running);
    expect(text(row(tool("e1", name, ok())))).toBe(done);
    expect(text(row(tool("e1", name, failed())))).toMatch(new RegExp(`^${broken}`));
  });

  it("a failure says what it knows without opening it: the exit code, or that the reason is not kept", () => {
    const reason = (item: ToolItem) => text(from(row(item), "tool-reason"));
    expect(reason(tool("e1", "Bash", failed(1)))).toBe(
      "Exit code 1. Its output is not kept in this timeline.",
    );
    expect(reason(tool("e1", "Bash", failed(null)))).toBe("Its output is not kept in this timeline.");
    expect(reason(tool("e1", "Edit", failed()))).toBe(
      "Why this file edit failed is not kept in this timeline.",
    );
    expect(reason(tool("e1", "Tool", failed()))).toBe(
      "Which tool it was and why it failed are not kept in this timeline.",
    );
    expect(row(tool("e1", "Edit", failed()), true)).not.toContain("private-");
    expect(tagsOf(row(tool("e1", "Edit", ok())), "tool-reason")).toHaveLength(0);
  });

  it("a command that returned an error is calm; any other failed tool is marked", () => {
    expect(row(tool("e1", "Bash", failed(1)))).not.toContain("text-destructive");
    expect(row(tool("e1", "Edit", failed()))).toContain("text-destructive");
    for (const name of ["Bash", "Edit"])
      expect(row(tool("e1", name, failed()))).toContain('aria-label="Failed"');
  });

  it("a tool cut off by the end of its turn neither spins nor claims an outcome", () => {
    const html = row({ ...tool("e1", "Bash"), cut: true });
    expect(html).not.toContain("wz-shimmer");
    expect(html).not.toContain("animate-spin");
    expect(text(html)).toBe("A command did not finish");
  });

  it.each(["Bash", "Read", "Tool"])("%s opens to its times without replaying raw output", (name) => {
    const item: ToolItem = {
      ...tool("e1", name, { ...ok("old-private-output")!, at: "2026-12-04T10:00:04.000Z" }),
      at: "2026-12-04T10:00:01.000Z",
    };
    const html = row(item, true);
    expect(html).toContain('aria-expanded="true"');
    expect(text(from(html, "tool-details"))).toMatch(/^Started .+ · took 3s/);
    expect(text(from(html, "tool-details"))).toContain("not kept in this timeline");
    expect(html).not.toContain("old-private-output");
    const onToggle = vi.fn();
    const tree = CompactToolRowView({ item, open: false, onToggle });
    clickOn(find(tree, (p) => "aria-expanded" in p));
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

describe("WorkGroupRows (D-04)", () => {
  const settled = group([tool("e1", "Read", ok()), tool("e3", "Bash", ok("x"))]);

  it("a settled group is one collapsed summary row; its compact rows stay in the DOM, hidden", () => {
    const html = renderToStaticMarkup(<WorkGroupRows group={settled} />);
    expect(tagsOf(html, "tool-group")).toHaveLength(1);
    const button = html.match(/<button[^>]*aria-expanded="false"[^>]*>(.*?)<\/button>/)?.[1] ?? "";
    expect(text(button)).toBe("Read 1 file, ran 1 command");
    expect(tagsOf(html, "tool-card")).toHaveLength(2);
    expect(html).toMatch(/<div hidden=""[^>]*>.*data-testid="tool-card"/);
  });

  it("clicking the summary row shows its compact rows", () => {
    const onToggle = vi.fn();
    const tree = WorkGroupView({ group: settled, open: false, onToggle });
    const button = find(tree, (p) => "aria-expanded" in p);
    clickOn(button);
    expect(onToggle).toHaveBeenCalledOnce();
    const open = renderToStaticMarkup(<WorkGroupView group={settled} open onToggle={() => {}} />);
    expect(open).not.toContain('hidden=""');
    expect(open).toContain('aria-expanded="true"');
  });

  it("a live group shows only its earlier tools as one summary row (the live tool is in the live block)", () => {
    const live = tool("e3", "Bash");
    const g = group([tool("e1", "Read", ok()), live], { liveTool: live, earlierSummary: "Read 1 file" });
    const html = renderToStaticMarkup(<WorkGroupRows group={g} live />);
    expect(tagsOf(html, "tool-group")).toHaveLength(1);
    expect(text(html)).toContain("Read 1 file");
    expect(tagsOf(html, "tool-card")).toHaveLength(1);
    expect(text(from(html, "tool-card"))).toContain("Read a file");
  });

  it("the earlier part of a long run is one row that opens in place", () => {
    const run = {
      kind: "earlier" as const,
      key: "x",
      entries: [],
      summary: "Earlier: read 9 files · 1 failed",
    };
    const html = renderToStaticMarkup(<EarlierSteps run={run}>inside</EarlierSteps>);
    expect(text(html)).toBe("Earlier: read 9 files · 1 failed");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("inside");
  });

  it("a live group with nothing before its live tool renders nothing", () => {
    const live = tool("e3", "Bash");
    const html = renderToStaticMarkup(<WorkGroupRows group={group([live], { liveTool: live })} live />);
    expect(html).toBe("");
  });
});

describe("TurnSummary labels (D-04)", () => {
  const turn: Turn = {
    promptId: "p1",
    prompt: null,
    startedAt: ago(12),
    endedAt: ago(0),
    items: [],
    finalMessage: null,
    done: true,
    outcome: null,
  };
  const session = {} as WorkSession;

  it("review WR-10: the fold, group and tool rows are 44 px tall below 1024 px (padding, not visual size)", () => {
    const buttonOf = (html: string) => html.match(/<button[^>]*>/)?.[0] ?? "";
    const fold = buttonOf(renderToStaticMarkup(<TurnSummary turn={turn} session={session} />));
    const groupRow = buttonOf(
      renderToStaticMarkup(<WorkGroupRows group={group([tool("e1", "Read", ok())])} />),
    );
    const toolRow = buttonOf(renderToStaticMarkup(<CompactToolRow item={tool("e1", "Bash", ok())} />));
    for (const button of [fold, groupRow, toolRow]) {
      expect(button).toContain("min-h-11");
      expect(button).toMatch(/lg:min-h-(0|8)/);
    }
  });

  it("'continued' reads 'Continued for 12s' with its own test id", () => {
    const html = renderToStaticMarkup(<TurnSummary turn={turn} session={session} label="continued" />);
    expect(tagsOf(html, "turn-continued")).toHaveLength(1);
    expect(tagsOf(html, "turn-summary")).toHaveLength(0);
    expect(text(from(html, "turn-continued"))).toMatch(/^Continued for 12s/);
  });

  it("the default stays 'Worked for …' (turn-summary); a segment gives its own duration", () => {
    const html = renderToStaticMarkup(<TurnSummary turn={turn} session={session} />);
    expect(text(from(html, "turn-summary"))).toMatch(/^Worked for 12s/);
    const seg = renderToStaticMarkup(
      <TurnSummary turn={turn} session={session} segment={{ startedAt: ago(12), endedAt: ago(9) }} />,
    );
    expect(text(from(seg, "turn-summary"))).toMatch(/^Worked for 3s/);
  });
});

describe("anchorDelta (D-07)", () => {
  it("is the scroll correction that keeps a moved element at the same viewport offset", () => {
    expect(anchorDelta(400, 250)).toBe(-150);
    expect(anchorDelta(120, 480)).toBe(360);
    expect(anchorDelta(300, 300)).toBe(0);
  });

  it("is 0 when either position is unknown", () => {
    expect(anchorDelta(null, 200)).toBe(0);
    expect(anchorDelta(200, null)).toBe(0);
    expect(anchorDelta(null, null)).toBe(0);
  });
});

// Review WR-11 (D-07): only a viewer near the bottom who could see the bubble move is kept in place.
describe("anchorTarget", () => {
  const p = (id: string, status: WorkPrompt["status"], steeredInto: string | null = null) =>
    ({ id, status, steeredInto }) as WorkPrompt;
  const seen = (state: "queued" | "steering", visible = true) => ({ top: 100, state, visible });

  it("a queued bubble that became a steer, and a waiting steer that was received, are anchored when seen", () => {
    expect(anchorTarget(new Map([["a", seen("queued")]]), [p("a", "dispatched", "x")], true)).toBe("a");
    expect(anchorTarget(new Map([["a", seen("steering")]]), [p("a", "running", "x")], true)).toBe("a");
  });

  it("never for a bubble that did not move, was off-screen, or a viewer reading far above the bottom", () => {
    expect(anchorTarget(new Map([["a", seen("queued")]]), [p("a", "queued")], true)).toBeNull();
    expect(anchorTarget(new Map([["a", seen("steering")]]), [p("a", "dispatched", "x")], true)).toBeNull();
    expect(
      anchorTarget(new Map([["a", seen("queued", false)]]), [p("a", "dispatched", "x")], true),
    ).toBeNull();
    expect(anchorTarget(new Map([["a", seen("queued")]]), [p("a", "dispatched", "x")], false)).toBeNull();
  });
});

describe("SteerMark (D-02, D-07)", () => {
  const marks: Mark[] = ["waiting", "received", "own_turn", "failed", "cancelled", "unsent"];

  it.each(marks)("%s: its state and its sentence, never a live region of its own (review WR-06)", (mark) => {
    const html = renderToStaticMarkup(<SteerMark mark={mark} />);
    const [tag] = tagsOf(html, "steer-mark");
    expect(tag).toContain(`data-state="${mark}"`);
    expect(tag).not.toContain("role=");
    expect(tag).not.toContain("aria-live");
    expect(text(from(html, "steer-mark"))).toBe(STEER_MARK_TEXT[mark]);
  });

  it("review WR-06: the waiting mark is keyboard reachable (its tooltip opens on focus); the others are not stops", () => {
    expect(tagsOf(renderToStaticMarkup(<SteerMark mark="waiting" />), "steer-mark")[0]).toContain(
      'tabindex="0"',
    );
    expect(tagsOf(renderToStaticMarkup(<SteerMark mark="received" />), "steer-mark")[0]).not.toContain(
      "tabindex",
    );
  });

  it("review WR-06: one persistent polite region announces each steer that moved from waiting to received", () => {
    const html = renderToStaticMarkup(<SteerAnnouncer prompts={[]} />);
    const [tag] = tagsOf(html, "steer-announcer");
    expect(tag).toContain('role="status"');
    expect(tag).toContain('aria-live="polite"');
    expect(tag).toContain("sr-only");
    const steering = { id: "a", status: "dispatched", steeredInto: "p" } as WorkPrompt;
    const joined = { ...steering, status: "running" } as WorkPrompt;
    const ran = { ...steering, status: "running", steeredInto: null } as WorkPrompt;
    expect(receivedSteers(new Set(["a"]), [joined])).toEqual(["a"]);
    expect(receivedSteers(new Set(["a"]), [{ ...joined, status: "completed" } as WorkPrompt])).toEqual(["a"]);
    expect(receivedSteers(new Set(["a"]), [steering])).toEqual([]);
    expect(receivedSteers(new Set(["a"]), [ran])).toEqual([]);
    expect(receivedSteers(new Set(), [joined])).toEqual([]);
  });

  it("waiting has a spinner and the tooltip; received a check in emerald for both themes", () => {
    const waiting = renderToStaticMarkup(<SteerMark mark="waiting" />);
    expect(waiting).toContain("animate-spin");
    const tree = SteerMark({ mark: "waiting" });
    expect(find(tree, (p) => p.content === STEER_WAITING_TOOLTIP)).not.toBeNull();
    const received = renderToStaticMarkup(<SteerMark mark="received" />);
    expect(received).toContain("lucide-check");
    expect(received).toContain("text-emerald-700");
    expect(received).toContain("dark:text-emerald-400");
    expect(waiting).not.toContain("emerald");
  });
});
