import { ASSIGN_REFUSAL_TEXT, type WorkSession } from "@ocw/contracts";
import { ASSIGN_DIALOG_COPY, type AssignMenuState } from "../session-owner/assign-dialog";
import { RENAME_COPY } from "../session-owner/rename-dialog";
import { isActiveSession } from "../sidebar/model";

/**
 * The shared session actions menu (Phase 07.13.1.1.2, D-05): one pure model decides what the session header's ⋯ menu
 * and every session row's menu (right-click, ⋯, Shift+F10) offer. A UI hint only (T-07.13.1.1.2-04-01): it hides what
 * the viewer may not do, from the API's per-viewer decisions (`viewerCan` and `assign` in the header, `canRename`,
 * `canArchive` and the row's fields on a row); the API decides every action again and a refusal is toasted as worded.
 */

export const SETTLE_COPY = {
  settle: "Settle",
  unsettle: "Move back to active",
  settled: "Session settled",
  unsettled: "Session moved back to active",
} as const;

export const ARCHIVE_COPY = {
  menuItem: "Archive session",
  done: "Session archived",
} as const;

export type SessionAction = "ask" | "rename" | "assign" | "settle" | "unsettle" | "archive";

export interface SessionMenu {
  ask?: boolean;
  rename: boolean;
  /** Assign to me, its one-line reason, or nothing (07.13.1.1, D-04). */
  assign: AssignMenuState;
  /** Settle on an active unsettled session, Move back to active on a settled one, else nothing (D-02, D-04). */
  settle: "settle" | "unsettle" | null;
  archive: boolean;
}

/**
 * Assign to me as a row can tell it (07.13.1.1 `rowActions`, D-04, moved here unchanged): a hint from viewer-neutral
 * fields (the DTO carries no device owner and none is inferred); the dialog shows the API's decision and the API
 * refuses the write anyway (T-07.13.1.1-07-02).
 * - archived: nothing;
 * - the viewer's own session (the session's owner, never the device's): nothing;
 * - bot-started: the sponsor keeps it (the API checks this first);
 * - not on a server (`desktop`, or a host the device never reported): the server sentence;
 * - otherwise the item.
 */
export function rowAssignHint(
  session: Pick<WorkSession, "createdBy" | "deviceHostKind" | "startedByAgent" | "status">,
  viewerId: string | null,
): AssignMenuState {
  if (session.status === "archived") return { kind: "none" };
  if (session.createdBy === viewerId) return { kind: "none" };
  if (session.startedByAgent) return { kind: "reason", text: ASSIGN_REFUSAL_TEXT.bot_session };
  if (session.deviceHostKind !== "service")
    return { kind: "reason", text: ASSIGN_REFUSAL_TEXT.not_on_server };
  return { kind: "item" };
}

/**
 * What the menu offers (D-05), each item only when allowed:
 * - Rename when the viewer may configure and the session is not archived;
 * - Assign to me or its reason, as given (the header from its detail's `assign`, rows from `rowAssignHint`);
 * - Settle when the viewer may configure, the session is not archived, has no `settledAt` and the sidebar shows it
 *   active (an idle session older than 24 h already sits in Settled: settling it would change nothing visible); an idle
 *   child session always, because until it is settled it holds one of its parent's open places (ADR-0204);
 * - Move back to active when the viewer may configure, the session is not archived, has `settledAt` and clearing it
 *   moves the row back to active (never on a failed or completed session, which sits in Settled either way);
 * - Archive when the viewer may archive and the session is not archived.
 * `canConfigure` is the API's `work_session.configure` (the settle routes' and rename's decision).
 */
export function sessionMenu(input: {
  session: WorkSession;
  now: number;
  canConfigure: boolean;
  canArchive: boolean;
  assign: AssignMenuState;
}): SessionMenu {
  const { session, now } = input;
  const archived = session.status === "archived";
  const configure = input.canConfigure && !archived;
  let settle: SessionMenu["settle"] = null;
  if (configure && session.settledAt) {
    // Review WR-02: only where clearing `settledAt` moves the row back (the unsettle bumps `updated_at`, so an idle or
    // host-offline session returns to the active list; a failed or completed one would stay in Settled).
    const back = { ...session, settledAt: null, updatedAt: new Date(now).toISOString() };
    if (isActiveSession(back, now)) settle = "unsettle";
  } else if (
    configure &&
    (isActiveSession(session, now) || (!!session.parentSessionId && session.status === "idle"))
  )
    settle = "settle";
  return {
    rename: configure,
    assign: archived ? { kind: "none" } : input.assign,
    settle,
    archive: input.canArchive && !archived,
  };
}

export type MenuEntry =
  | { kind: "item"; action: SessionAction; label: string; testId: string }
  | { kind: "reason"; text: string; testId: "session-assign-reason" }
  | { kind: "separator" };

/** The items' testids (e2e and unit tests find the items by these). */
export const SESSION_MENU_TEST_IDS: Record<SessionAction, string> = {
  rename: "session-rename",
  ask: "session-ask-my-agent",
  assign: "session-assign",
  settle: "session-settle",
  unsettle: "session-unsettle",
  archive: "session-archive",
};

const item = (action: SessionAction, label: string): MenuEntry => ({
  kind: "item",
  action,
  label,
  testId: SESSION_MENU_TEST_IDS[action],
});

/**
 * The menu's entries in order (Rename…, Assign to me… or its reason, Settle / Move back to active, then Archive
 * session after a separator), pure so the order and the testids are unit-tested. The separator stands only when
 * something precedes Archive: an entry of this menu, or an item the caller draws before it (`leading`: the header's
 * Browser item below 768 px, the people row's Open).
 */
export function menuEntries(menu: SessionMenu, opts: { leading?: boolean } = {}): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (menu.rename) out.push(item("rename", RENAME_COPY.menuItem));
  if (menu.ask) out.push(item("ask", "Ask my agent about this"));
  if (menu.assign.kind === "item") out.push(item("assign", ASSIGN_DIALOG_COPY.menuItem));
  else if (menu.assign.kind === "reason")
    out.push({ kind: "reason", text: menu.assign.text, testId: "session-assign-reason" });
  if (menu.settle) out.push(item(menu.settle, SETTLE_COPY[menu.settle]));
  if (menu.archive) {
    if (out.length > 0 || opts.leading) out.push({ kind: "separator" });
    out.push(item("archive", ARCHIVE_COPY.menuItem));
  }
  return out;
}
