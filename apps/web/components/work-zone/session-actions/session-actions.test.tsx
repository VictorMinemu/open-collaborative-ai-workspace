import { ASSIGN_REFUSAL_TEXT, type WorkSession } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ContextMenuContent } from "@/components/ui/context-menu";
import { assignMenuState } from "../session-owner/assign-dialog";
import { renameAllowed } from "../session-owner/rename-dialog";
import { menuEntries, rowAssignHint, SETTLE_COPY, sessionMenu } from "./model";
import { opensRowMenu, ROW_LINK_RESERVE, ROW_SLOT_STEP_ASIDE, SessionRowActions } from "./row-actions";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/work-zone",
}));

/**
 * The shared session actions menu (07.13.1.1.2-04, D-05): one model decides the items for the session header and every
 * row. A UI hint only: the API decides every action again (T-07.13.1.1.2-04-01).
 */

const NOW = Date.parse("2026-12-01T12:00:00Z");
const OWNER = "01a11635-d6e7-7c87-9f17-0000000000a1";
const VIEWER = "01a11635-d6e7-7c87-9f17-0000000000a2";

let n = 0;
function session(over: Partial<WorkSession> = {}): WorkSession {
  n += 1;
  const id = `01a11635-d6e7-7c87-9f17-c1${String(n).padStart(10, "0")}`;
  return {
    id,
    conversationId: id,
    projectId: "01a11635-d6e7-7c87-9f17-0000000000b1",
    projectName: "web-app",
    deviceId: "01a11635-d6e7-7c87-9f17-0000000000c1",
    deviceName: "Ana's server",
    deviceOnline: true,
    runtime: "claude-code",
    model: null,
    permissionMode: "default",
    worktree: false,
    branch: "main",
    status: "idle",
    title: "A session",
    titleSource: "user",
    createdBy: OWNER,
    createdByName: "Ana",
    queuedCount: 0,
    pendingApprovals: 0,
    lastError: null,
    settings: {} as WorkSession["settings"],
    fullAccess: false,
    runningSince: null,
    diffStat: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T11:00:00Z",
    ...over,
  };
}

/** The header's inputs: its detail's `viewerCan` and `assign`, as `session-view.tsx` passes them. */
function header(
  s: WorkSession,
  viewerCan: string[],
  viewerId = OWNER,
  assign = { allowed: false, reason: null },
) {
  const can = viewerCan as Parameters<typeof renameAllowed>[0];
  return sessionMenu({
    session: s,
    now: NOW,
    canConfigure: renameAllowed(can, s.status),
    canArchive: can.includes("work_session.archive"),
    assign: assignMenuState({ assign, session: s }, viewerId),
  });
}

const OWNER_CAN = ["work_session.read", "work_session.configure", "work_session.archive"];

describe("sessionMenu: the session header (D-05)", () => {
  it("gives the owner Settle on an unsettled running session", () => {
    const menu = header(session({ status: "running" }), OWNER_CAN);
    expect(menu).toEqual({ rename: true, assign: { kind: "none" }, settle: "settle", archive: true });
  });

  it("gives Move back to active once settledAt is set", () => {
    const menu = header(session({ settledAt: "2026-12-01T11:30:00Z" }), OWNER_CAN);
    expect(menu.settle).toBe("unsettle");
  });

  it("gives neither on an archived session, and nothing else either", () => {
    for (const settledAt of [null, "2026-12-01T11:30:00Z"]) {
      expect(header(session({ status: "archived", settledAt }), OWNER_CAN)).toEqual({
        rename: false,
        assign: { kind: "none" },
        settle: null,
        archive: false,
      });
    }
  });

  it("hides Archive from a viewer without work_session.archive (no longer shown disabled)", () => {
    const menu = header(session({ status: "running" }), ["work_session.read", "work_session.configure"]);
    expect(menu.archive).toBe(false);
    expect(menuEntries(menu).some((e) => e.kind === "item" && e.action === "archive")).toBe(false);
  });

  it("passes the detail's assign through: the item, or its one-line reason", () => {
    const allowed = header(session({ status: "running" }), ["work_session.read"], VIEWER, {
      allowed: true,
      reason: null,
    });
    expect(allowed.assign).toEqual({ kind: "item" });
    const reason = header(session(), ["work_session.read"], VIEWER, {
      allowed: false,
      reason: "not_on_server",
    } as never);
    expect(reason.assign).toEqual({ kind: "reason", text: ASSIGN_REFUSAL_TEXT.not_on_server });
  });
});

describe("menuEntries: the ordered entries SessionMenuItems draws", () => {
  it("lists Rename…, Assign to me…, Settle, a separator, Archive session, with their testids", () => {
    const entries = menuEntries({ rename: true, assign: { kind: "item" }, settle: "settle", archive: true });
    expect(entries).toEqual([
      { kind: "item", action: "rename", label: "Rename…", testId: "session-rename" },
      { kind: "item", action: "assign", label: "Assign to me…", testId: "session-assign" },
      { kind: "item", action: "settle", label: "Settle", testId: "session-settle" },
      { kind: "separator" },
      { kind: "item", action: "archive", label: "Archive session", testId: "session-archive" },
    ]);
  });

  it("puts the reason line where Assign to me would be and Move back to active where Settle would be", () => {
    const entries = menuEntries({
      rename: false,
      assign: { kind: "reason", text: ASSIGN_REFUSAL_TEXT.bot_session },
      settle: "unsettle",
      archive: false,
    });
    expect(entries).toEqual([
      { kind: "reason", text: ASSIGN_REFUSAL_TEXT.bot_session, testId: "session-assign-reason" },
      { kind: "item", action: "unsettle", label: "Move back to active", testId: "session-unsettle" },
    ]);
  });

  it("draws no separator when Archive is the only entry, unless something precedes the shared items", () => {
    const only = { rename: false, assign: { kind: "none" } as const, settle: null, archive: true };
    expect(menuEntries(only)).toEqual([
      { kind: "item", action: "archive", label: "Archive session", testId: "session-archive" },
    ]);
    expect(menuEntries(only, { leading: true })[0]).toEqual({ kind: "separator" });
  });

  it("is empty when nothing is allowed", () => {
    expect(menuEntries({ rename: false, assign: { kind: "none" }, settle: null, archive: false })).toEqual(
      [],
    );
  });

  it("names the toasts", () => {
    expect(SETTLE_COPY).toEqual({
      settle: "Settle",
      unsettle: "Move back to active",
      settled: "Session settled",
      unsettled: "Session moved back to active",
    });
  });
});

/** A row's inputs: its per-viewer `canRename` / `canArchive` and the row's assign hint (07.13.1.1.2 D-05). */
function row(s: WorkSession, viewerId = OWNER) {
  return sessionMenu({
    session: s,
    now: NOW,
    canConfigure: s.canRename === true,
    canArchive: s.canArchive === true,
    assign: rowAssignHint(s, viewerId),
  });
}

describe("sessionMenu: a session row (D-02, D-05)", () => {
  const recent = "2026-12-01T11:00:00Z";

  it("owner, idle within 24 h, not settled: Rename and Settle", () => {
    const menu = row(session({ updatedAt: recent, canRename: true }));
    expect(menu).toEqual({ rename: true, assign: { kind: "none" }, settle: "settle", archive: false });
  });

  it("with settledAt: Move back to active", () => {
    expect(row(session({ updatedAt: recent, canRename: true, settledAt: recent })).settle).toBe("unsettle");
  });

  it("a settled session that failed or completed: no Move back to active, since nothing would move (review WR-02)", () => {
    for (const status of ["failed", "completed"] as const) {
      expect(
        row(session({ status, updatedAt: recent, canRename: true, settledAt: recent })).settle,
      ).toBeNull();
      expect(header(session({ status, settledAt: recent }), OWNER_CAN).settle).toBeNull();
    }
  });

  it("a settled session long idle, host offline or with a turn running: Move back to active (it stays active)", () => {
    for (const over of [
      { updatedAt: "2026-11-20T06:00:00Z" },
      { status: "host_offline" as const },
      { status: "running" as const },
    ]) {
      expect(row(session({ ...over, canRename: true, settledAt: recent })).settle).toBe("unsettle");
    }
  });

  it("idle 30 h and not settled (already in Settled): neither Settle nor Move back to active", () => {
    expect(row(session({ updatedAt: "2026-11-30T06:00:00Z", canRename: true })).settle).toBeNull();
  });

  it("a child session idle 30 h still offers Settle: it holds one of its parent's open places (ADR-0204)", () => {
    const parentSessionId = "01a11635-d6e7-7c87-9f17-0000000000d1";
    const old = { updatedAt: "2026-11-30T06:00:00Z", canRename: true, parentSessionId };
    expect(row(session(old)).settle).toBe("settle");
    expect(row(session({ ...old, settledAt: recent })).settle).toBe("unsettle");
    for (const over of [{ status: "failed" as const }, { status: "archived" as const }, { canRename: false }])
      expect(row(session({ ...old, ...over })).settle).toBeNull();
  });

  it("archived: no Rename, Settle, Move back to active or Archive", () => {
    for (const settledAt of [null, recent]) {
      expect(row(session({ status: "archived", canRename: true, canArchive: true, settledAt }))).toEqual({
        rename: false,
        assign: { kind: "none" },
        settle: null,
        archive: false,
      });
    }
  });

  it("canConfigure false: no Rename and no Settle / Move back to active", () => {
    for (const canRename of [false, undefined]) {
      for (const settledAt of [null, recent]) {
        const menu = row(session({ updatedAt: recent, canRename, settledAt, canArchive: true }));
        expect(menu.rename).toBe(false);
        expect(menu.settle).toBeNull();
        expect(menu.archive).toBe(true);
      }
    }
  });

  it("canArchive false or absent: no Archive", () => {
    for (const canArchive of [false, undefined]) {
      expect(row(session({ updatedAt: recent, canRename: true, canArchive })).archive).toBe(false);
    }
  });

  it("passes the assign hint through as item, reason or nothing", () => {
    expect(row(session({ deviceHostKind: "service" }), VIEWER).assign).toEqual({ kind: "item" });
    expect(row(session({ deviceHostKind: "desktop" }), VIEWER).assign).toEqual({
      kind: "reason",
      text: ASSIGN_REFUSAL_TEXT.not_on_server,
    });
    expect(row(session({ deviceHostKind: "service" }), OWNER).assign).toEqual({ kind: "none" });
  });
});

describe("rowAssignHint (07.13.1.1 rowActions' assign part, unchanged)", () => {
  const BOT = { agentId: "01a11635-d6e7-7c87-9f17-0000000000f1", displayName: "Scout", handle: "scout" };

  it("offers Assign to me on someone else's session on a server", () => {
    expect(rowAssignHint(session({ deviceHostKind: "service" }), VIEWER)).toEqual({ kind: "item" });
  });

  it("explains why not on a desktop or an unreported host", () => {
    for (const deviceHostKind of ["desktop", null, undefined] as const) {
      expect(rowAssignHint(session({ deviceHostKind }), VIEWER)).toEqual({
        kind: "reason",
        text: "Only sessions on a server can be assigned.",
      });
    }
  });

  it("explains why not on a bot-started session (the sponsor keeps it)", () => {
    for (const deviceHostKind of ["service", "desktop"] as const) {
      expect(rowAssignHint(session({ deviceHostKind, startedByAgent: BOT }), VIEWER)).toEqual({
        kind: "reason",
        text: "A bot started this session; it stays with the bot's sponsor.",
      });
    }
  });

  it("gives the viewer's own session nothing, bot-started or not, and an archived session nothing", () => {
    expect(rowAssignHint(session({ deviceHostKind: "service" }), OWNER)).toEqual({ kind: "none" });
    expect(rowAssignHint(session({ startedByAgent: BOT }), OWNER)).toEqual({ kind: "none" });
    expect(rowAssignHint(session({ status: "archived", deviceHostKind: "service" }), VIEWER)).toEqual({
      kind: "none",
    });
  });
});

const html = (node: ReactElement) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

describe("SessionRowActions: right-click, ⋯ and keyboard on a row (D-05)", () => {
  const link = (s: WorkSession) => (
    <a href={`/work-zone/${s.id}`} data-testid="session-row">
      {s.title}
    </a>
  );
  const recent = "2026-12-01T11:00:00Z";

  it("puts a named ⋯ beside the link (never inside it), revealed on hover or focus, 44 px on a coarse pointer", () => {
    const s = session({ title: "Fix <b>x</b> login", updatedAt: recent, canRename: true });
    const markup = html(
      <SessionRowActions session={s} viewerId={OWNER} now={NOW}>
        {link(s)}
      </SessionRowActions>,
    );
    const button = markup.match(/<button[^>]*data-row-actions[^>]*>/)?.[0] ?? "";
    expect(button).toContain('aria-label="Session actions for Fix &lt;b&gt;x&lt;/b&gt; login"');
    expect(button).toContain('data-testid="session-row-actions"');
    // Hidden with a fine pointer until the row is hovered or holds keyboard focus; always shown and 44 px on touch.
    for (const cls of [
      "pointer-fine:opacity-0",
      "pointer-fine:group-hover/row:opacity-100",
      "pointer-fine:group-has-[:focus-visible]/row:opacity-100",
      "pointer-coarse:size-11",
      "[@media(hover:none)]:size-11",
    ]) {
      expect(button).toContain(cls);
    }
    // A sibling of the link: the link closes before the button opens.
    const a = markup.match(/<a [^>]*>[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(a).not.toContain("<button");
    expect(markup.indexOf("</a>")).toBeLessThan(markup.indexOf("data-row-actions"));
    // The wrapper is the context-menu trigger and the hover group.
    expect(markup).toMatch(/<div[^>]*class="[^"]*group\/row relative/);
    expect(markup).not.toContain("<b>x</b>");
  });

  it("takes a custom testid", () => {
    const s = session({ updatedAt: recent, canArchive: true });
    const markup = html(
      <SessionRowActions session={s} viewerId={OWNER} now={NOW} testId="settled-row-actions">
        {link(s)}
      </SessionRowActions>,
    );
    expect(markup).toContain('data-testid="settled-row-actions"');
  });

  it("a session with nothing to offer stays a plain link: no ⋯, no context-menu wrapper", () => {
    const archived = session({ status: "archived", canRename: true, canArchive: true });
    const markup = html(
      <SessionRowActions session={archived} viewerId={OWNER} now={NOW}>
        {link(archived)}
      </SessionRowActions>,
    );
    expect(markup).not.toContain("data-row-actions");
    expect(markup).not.toContain("group/row");
    expect(markup.startsWith("<a ")).toBe(true);
  });

  it("Shift+F10 and the menu key open the row's menu only from inside the row's DOM, never from a portaled popup or dialog (review WR-04)", () => {
    const link = { id: "row link" };
    const dots = { id: "⋯" };
    const renameInput = { id: "the Rename dialog's field (portaled)" };
    const contextItem = { id: "a context-menu item (portaled)" };
    const row = { contains: (n: unknown) => n === link || n === dots };
    const key = (target: unknown, over: { key?: string; shiftKey?: boolean } = {}) => ({
      key: "F10",
      shiftKey: true,
      target,
      ...over,
    });
    expect(opensRowMenu(key(link), row)).toBe(true);
    expect(opensRowMenu(key(link, { key: "ContextMenu", shiftKey: false }), row)).toBe(true);
    expect(opensRowMenu(key(dots), row)).toBe(true);
    // Keys that bubble through React portals: the Rename field keeps its own context menu, no second menu opens.
    expect(opensRowMenu(key(renameInput), row)).toBe(false);
    expect(opensRowMenu(key(contextItem, { key: "ContextMenu", shiftKey: false }), row)).toBe(false);
    // Other keys, and F10 without Shift, never do.
    expect(opensRowMenu(key(link, { shiftKey: false }), row)).toBe(false);
    expect(opensRowMenu(key(link, { key: "Enter" }), row)).toBe(false);
    expect(opensRowMenu(key(link), null)).toBe(false);
  });

  it("exports the step-aside class a row puts on its right slot", () => {
    expect(ROW_SLOT_STEP_ASIDE).toContain("pointer-fine:group-hover/row:invisible");
    expect(ROW_SLOT_STEP_ASIDE).toContain("pointer-fine:group-has-[:focus-visible]/row:invisible");
  });

  it("exports the link's reserve for touch, where the 44 px ⋯ is always shown", () => {
    expect(ROW_LINK_RESERVE).toContain("pointer-coarse:pr-12");
    expect(ROW_LINK_RESERVE).toContain("[@media(hover:none)]:pr-12");
  });
});

describe("ContextMenuContent (Base UI ContextMenu, the dropdown's look)", () => {
  it("renders the dropdown's popup classes with its own data-slot", () => {
    // Portal > Positioner > Popup: the popup element is two levels down.
    const portal = ContextMenuContent({ className: "extra" }) as ReactElement<{ children: ReactElement }>;
    const positioner = portal.props.children as ReactElement<{ children: ReactElement }>;
    const popup = positioner.props.children as ReactElement<Record<string, string>>;
    expect(popup.props["data-slot"]).toBe("context-menu-content");
    expect(popup.props.className).toContain("rounded-lg border bg-popover");
    expect(popup.props.className).toContain("extra");
  });
});

it("places the optional Ask action after Rename and ahead of session mutations", () => {
  const menu = { rename: true, assign: { kind: "none" as const }, settle: null, archive: true };
  expect(menuEntries({ ...menu, ask: true }).map((e) => (e.kind === "item" ? e.action : e.kind))).toEqual([
    "rename",
    "ask",
    "separator",
    "archive",
  ]);
  expect(menuEntries(menu).map((e) => (e.kind === "item" ? e.action : e.kind))).toEqual([
    "rename",
    "separator",
    "archive",
  ]);
});
