import { ASSIGN_REFUSAL_TEXT, type WorkSession } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { assignMenuState } from "../session-owner/assign-dialog";
import { renameAllowed } from "../session-owner/rename-dialog";
import { menuEntries, rowAssignHint, SETTLE_COPY, sessionMenu } from "./model";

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

  it("idle 30 h and not settled (already in Settled): neither Settle nor Move back to active", () => {
    expect(row(session({ updatedAt: "2026-11-30T06:00:00Z", canRename: true })).settle).toBeNull();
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
