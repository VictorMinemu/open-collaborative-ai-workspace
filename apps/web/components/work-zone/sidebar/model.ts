import {
  type PersonalRepo,
  SIDEBAR_SECTIONS_ORDER,
  type SidebarOrders,
  WORK_SESSION_TURN_WINDOW_MS,
  type WorkProjectIndex,
  type WorkProjectMembership,
  type WorkSession,
} from "@ocw/contracts";
import {
  NOT_SHAREABLE,
  notMineToShareText,
  SHARED_BY_PROJECT,
  sharedByText,
  sharedWithText,
} from "../projects/project-labels";
import { inOrder, type SortableList } from "./order";

/**
 * The Work Zone sidebar model (Phase 07.10, UI-SPEC § 4-§ 7, PD-07): a pure function from what `GET /work-sessions` and
 * `GET /work-projects` returned to the rows the sidebar draws. It groups; it never decides access (C-01): a session or
 * a project the API did not return cannot appear, and a project the viewer may not see named (`teamProjectHidden`) is
 * never named here, because its name never reaches the browser.
 */

/** Active sessions shown under a project or repository before "+N more" (D-04). */
export const SUB_ROW_CAP = 3;
/** Projects a department section shows before "{n} more projects" (D-09, UI-SPEC § 4). */
export const SECTION_PROJECT_CAP = 15;
/** Repositories Personal shows before "{n} more repositories" (UI-SPEC § 7). */
export const PERSONAL_REPO_CAP = 5;
/** Rows Needs you shows before "Show {n} more" (D-05, UI-SPEC § 3). */
export const NEEDS_YOU_CAP = 5;
/** "Your turn" lasts this long after the viewer's turn ended (UI-SPEC § 3); the API reads no older turn. */
export const YOUR_TURN_MS = WORK_SESSION_TURN_WINDOW_MS;
/** Settled rows shown before "Show {n} more" (UI-SPEC § 8, ref-4). */
export const SETTLED_PAGE = 10;
/** Search results per group before "Show all {n}" (UI-SPEC § 11). */
export const SEARCH_CAPS = { projects: 5, sessions: 10, repos: 5 } as const;

// ---------------------------------------------------------------- helpers (moved from session-sidebar.tsx)

/** Idle sessions touched within this window stay active (D-17); older ones settle. */
const ACTIVE_IDLE_MS = 24 * 60 * 60 * 1000;

/** Statuses that mean a turn is under way (or about to be): always active, settled or not. */
const WORKING: ReadonlyArray<WorkSession["status"]> = ["provisioning", "running", "waiting_approval"];

/**
 * A session with nothing to do that only gets its process back after its computer or the app restarted (ADR-0210). It
 * stays where it was: that is no work, and nobody waits for it.
 */
export function isReturning(
  s: Pick<WorkSession, "status" | "resuming" | "queuedCount" | "pendingApprovals">,
): boolean {
  return (
    s.status === "provisioning" &&
    !!s.resuming &&
    !s.resuming.promptId &&
    s.queuedCount === 0 &&
    s.pendingApprovals === 0
  );
}

/** Work in progress: a turn under way, an approval pending or a prompt queued (07.13.1.1.2, D-02). */
export function hasWorkInProgress(s: WorkSession): boolean {
  if (isReturning(s)) return false;
  return WORKING.includes(s.status) || s.pendingApprovals > 0 || s.queuedCount > 0;
}

/**
 * Whether the sidebar shows a session as active (else it sits in Settled):
 * - work in progress always wins (D-02 of 07.13.1.1.2, ADR-0049);
 * - a session someone (or its agent) settled (`settledAt`) is not active, a host-offline one included;
 * - otherwise the 07.10 rule (D-17): host offline, or idle and touched within 24 h.
 */
export function isActiveSession(s: WorkSession, now: number): boolean {
  if (hasWorkInProgress(s)) return true;
  if (s.settledAt) return false;
  if (s.status === "host_offline") return true;
  return (s.status === "idle" || isReturning(s)) && now - new Date(s.updatedAt).getTime() < ACTIVE_IDLE_MS;
}

/** Settled with nothing in progress: it sits in Settled only, the open session included. */
export function isSettledAway(s: WorkSession): boolean {
  return !!s.settledAt && !hasWorkInProgress(s);
}

/** Two-letter project badge (ref-4 "OW", "HE"): first letters of the first two words, or of the only word. */
export function projectInitials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+|(?<=\p{Ll})(?=\p{Lu})/u).filter((w) => /^\p{L}/u.test(w));
  if (words.length === 0) return name.slice(0, 2).toUpperCase() || "?";
  const [a = "", b = ""] = words;
  return (b ? a.charAt(0) + b.charAt(0) : a.slice(0, 2)).toUpperCase();
}

/** "now", "5m", "3h", "2d", "6w" (ref-4 sidebar times). */
export function shortAgo(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  return `${Math.floor(s / (7 * 86_400))}w`;
}

/** Elapsed time of the running turn: "12s", "5m", "1h 5m". */
export function elapsedLabel(sinceIso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - new Date(sinceIso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * The group a row sorts under and the name its label and badge show (07.9 UI-SPEC R10): the team project when the
 * repository is linked to one the viewer may see named, the repository otherwise.
 */
export function rowProject(s: Pick<WorkSession, "projectId" | "projectName" | "teamProject">): {
  key: string;
  name: string;
} {
  return s.teamProject
    ? { key: s.teamProject.id, name: s.teamProject.name }
    : { key: s.projectId, name: s.projectName };
}

/** Active rows: by project group (the group with the latest activity first), then by recency. */
export function orderActiveSessions(live: readonly WorkSession[]): WorkSession[] {
  const recency = (s: WorkSession) => new Date(s.updatedAt).getTime();
  const groupRank = new Map<string, number>();
  for (const s of live) {
    const key = rowProject(s).key;
    groupRank.set(key, Math.max(groupRank.get(key) ?? 0, recency(s)));
  }
  return [...live].sort((a, b) => {
    const ka = rowProject(a).key;
    const kb = rowProject(b).key;
    return (
      (groupRank.get(kb) ?? 0) - (groupRank.get(ka) ?? 0) || ka.localeCompare(kb) || recency(b) - recency(a)
    );
  });
}

// ---------------------------------------------------------------- row facts

export type StatusTone = "primary" | "warning" | "muted";

export function needsApproval(s: Pick<WorkSession, "status" | "pendingApprovals">): boolean {
  return s.status === "waiting_approval" || s.pendingApprovals > 0;
}

/** The right-slot status of a session row: the texts and tones of the old `RowStatus`, without its icon. */
export function rowStatusText(s: WorkSession, now: number): { tone: StatusTone; text: string } {
  if (needsApproval(s)) return { tone: "warning", text: "Needs approval" };
  if (s.status === "running")
    return {
      tone: "primary",
      text: s.runningSince ? `Working ${elapsedLabel(s.runningSince, now)}` : "Working",
    };
  if (s.status === "provisioning")
    return {
      tone: "muted",
      text: !s.resuming ? "Starting" : s.resuming.state === "continuing" ? "Reconnecting" : "Waiting",
    };
  if (s.status === "host_offline") return { tone: "muted", text: "Offline" };
  if (s.queuedCount > 0) return { tone: "muted", text: `${s.queuedCount} queued` };
  return { tone: "muted", text: shortAgo(s.updatedAt, now) };
}

const LIVE_NOW: ReadonlyArray<WorkSession["status"]> = ["provisioning", "running", "waiting_approval"];

/** Sessions live right now (the "● n" count): provisioning, running or waiting for an approval. 0 = no count. */
export function liveCount(sessions: readonly WorkSession[]): number {
  return sessions.filter((s) => LIVE_NOW.includes(s.status) && !isReturning(s)).length;
}

const time = (iso: string) => new Date(iso).getTime();

/** Sub-row order (UI-SPEC § 6): an approval first, then running or starting, then the most recent. */
function bySubRowOrder(a: WorkSession, b: WorkSession): number {
  const rank = (s: WorkSession) =>
    needsApproval(s) ? 0 : s.status === "running" || (s.status === "provisioning" && !isReturning(s)) ? 1 : 2;
  return rank(a) - rank(b) || time(b.updatedAt) - time(a.updatedAt);
}

/** Name order everywhere in the sidebar: accent- and case-blind, numbers by value ("Ops 9" before "Ops 10"). */
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const byName = (a: string, b: string) => collator.compare(a, b);

// ---------------------------------------------------------------- Needs you

/** Why a session waits on the viewer (UI-SPEC § 3): an approval they may decide, or their turn to answer. */
export type NeedsReason = "approval" | "turn";

/**
 * When this browser last opened each session (`ocw.workzone.seen.v1`, `useSeenSessions`): session ids and ISO times
 * only, never a title, never sent anywhere (R10, PD-09).
 */
export type SeenMap = Readonly<Record<string, string>>;

/**
 * Whether a session waits on the viewer (D-05, UI-SPEC § 3), from the per-viewer `attention` the API decided (07.10-02):
 * - `approval`: a pending approval the resolver lets the viewer decide (even while the session is open);
 * - `turn`: the session is idle with an empty queue, its last finished turn ran the viewer's prompt within 24 h, after
 *   the viewer last opened it in this browser, and it is not the open one.
 * No attention (a `ws:` snapshot, an older API) means nothing: the browser never infers it.
 */
export function needsViewer(
  s: WorkSession,
  seen: SeenMap,
  now: number,
  openSessionId: string | null,
): NeedsReason | null {
  const attention = s.attention;
  if (!attention) return null;
  if (attention.approval) return "approval";
  const ended = attention.lastTurnEndedAt;
  if (!ended || s.id === openSessionId || s.status !== "idle" || s.queuedCount > 0) return null;
  const endedAt = time(ended);
  if (!(now - endedAt < YOUR_TURN_MS)) return null;
  const last = seen[s.id];
  return last !== undefined && time(last) >= endedAt ? null : "turn";
}

// ---------------------------------------------------------------- the model

/** Index rows that are sidebar rows: projects the viewer belongs to (D-02). `manager` rows are Browse only. */
const SIDEBAR_MEMBERSHIPS: ReadonlySet<WorkProjectMembership> = new Set(["member", "team", "lead"]);

export interface SidebarInput {
  sessions: readonly WorkSession[];
  /** `GET /work-projects`; null or undefined while it loads (no section yet). */
  index: WorkProjectIndex | null | undefined;
  viewerId: string | null;
  now: number;
  openSessionId: string | null;
  openProjectId: string | null;
  /** The collapsed sections, projects (`project:<id>`) and repositories (`repo:<id>`), defaults applied. */
  collapsed: { has(key: string): boolean };
  /** Inline expansions: `section:<key>` (more projects), `personal` (more repositories), `repo:<projectId>`. */
  expanded: ReadonlySet<string>;
  /** Sessions a collapsed section keeps besides the ones Needs you lists (the model adds those itself). */
  needs?: ReadonlySet<string>;
  /** When this browser last opened each session ("Your turn"); empty means never. */
  seen?: SeenMap;
  /** The person's own order of some lists (ADR-0177); the others follow the automatic one. */
  orders?: SidebarOrders;
}

/** A project's or repository's own fold (ADR-0159): `hidden` counts the sessions it hides while collapsed. */
export interface RowFold {
  collapsed: boolean;
  hidden: number;
}

export interface ProjectRowModel {
  id: string;
  name: string;
  /** The team (or any unit below the department) the project sits under; null directly under the department. */
  pill: string | null;
  /** Live sessions of the project the viewer can see (0 = no count). */
  live: number;
  /** The sub-rows to draw, in order (the open session included even when inactive or beyond the cap). */
  sessions: WorkSession[];
  /** Active sessions not drawn ("+N more", to the project page). */
  more: number;
  /** The project page is open (any tab). */
  active: boolean;
  repoCount: number;
  /** Null when no session of it can be shown (nothing to fold), and on a row a collapsed department keeps. */
  fold: RowFold | null;
}

export interface UnitSectionModel {
  /** The department (top unit) id. */
  key: string;
  title: string;
  viewerIsMember: boolean;
  collapsed: boolean;
  projects: ProjectRowModel[];
  /** Collapsed: projects not shown (the header's count pill). */
  hidden: number;
  /** Over the project cap and not expanded: projects behind "{n} more projects". */
  moreProjects: number;
  /** The cap's inline expansion is open ("Show fewer"). */
  expanded: boolean;
}

export type RepoShare = { kind: "own" } | { kind: "blocked"; reason: string };

export interface RepoRowModel {
  projectId: string;
  name: string;
  /** Linked to a team project the viewer may not see named: the row carries only the fixed hint. */
  hiddenProject: boolean;
  /** ADR-0127: "Shared by Ana Ruiz" or "Shared with 2"; null when only the viewer uses it. */
  sharing: string | null;
  /** Its menu's Share: offered on a folder of the viewer's own computer, elsewhere the reason it is not. */
  share?: RepoShare;
  live: number;
  sessions: WorkSession[];
  more: number;
  /** The inline "+N more" is open. */
  expanded: boolean;
  fold: RowFold | null;
}

export interface PersonalModel {
  key: "personal";
  collapsed: boolean;
  repos: RepoRowModel[];
  hidden: number;
  moreRepos: number;
  expanded: boolean;
}

export interface NeedsYouItem {
  session: WorkSession;
  reason: NeedsReason;
  /** The session's project, or its repository when personal or hidden (never a hidden project's name). */
  place: string;
}

export interface NeedsYouModel {
  key: "needs";
  collapsed: boolean;
  /** The rows to draw: approvals first, then turns, each most recent first; capped unless expanded. */
  rows: NeedsYouItem[];
  /** Rows behind "Show {n} more". */
  more: number;
  /** "Show fewer" is showing. */
  expanded: boolean;
  /** Collapsed: rows not shown (the header's count pill). */
  hidden: number;
}

export interface SettledModel {
  key: "settled";
  /** Collapsed by default (`useSidebarCollapse`): no row is drawn and no count shows (history is not news). */
  collapsed: boolean;
  /** The rows to draw, most recent first: 10 unless expanded. */
  rows: WorkSession[];
  /** Settled sessions in the viewer's scope. */
  total: number;
  /** Rows behind "Show {n} more". */
  more: number;
  expanded: boolean;
}

export interface SidebarModel {
  /** Sessions in the viewer's scope that wait on them (D-05); null when none (the section is absent). */
  needsYou: NeedsYouModel | null;
  /** The settled sessions of the viewer's scope (D-04); null when none. */
  settled: SettledModel | null;
  sections: UnitSectionModel[];
  personal: PersonalModel | null;
  /** The sections from top to bottom: department ids and `personal` (ADR-0177). */
  order: string[];
  /** The lists drawn now whose rows can be moved, by key (ADR-0177). */
  lists: ReadonlyMap<string, SortableList>;
  /** Session ids placed in the tree (PD-07 (a) ∪ (b)): Needs you and Settled draw only from these (07.10-04). */
  scope: ReadonlySet<string>;
}

const folderSharing = (r: PersonalRepo) =>
  r.sharedBy ? sharedByText(r.sharedBy) : sharedWithText(r.sharedWith);

/** The API says whose computer it is (`sharedWith` = the viewer's own) and decides every grant again. */
const folderShare = (r: PersonalRepo): RepoShare =>
  r.sharedBy
    ? { kind: "blocked", reason: notMineToShareText(r.sharedBy) }
    : r.sharedWith !== undefined
      ? { kind: "own" }
      : { kind: "blocked", reason: NOT_SHAREABLE };

/** A repository known only from its sessions: its team project decides, or it is temporary or gone. */
const sessionFolderShare = (sessions: readonly WorkSession[]): RepoShare => ({
  kind: "blocked",
  reason: sessions.some((s) => s.teamProject || s.teamProjectHidden) ? SHARED_BY_PROJECT : NOT_SHAREABLE,
});

interface SubRows {
  sessions: WorkSession[];
  more: number;
  /** The list of the row's sessions, then those of their child sessions. */
  lists: SortableList[];
}

/**
 * The sub-rows of one project or repository: the active sessions capped, plus the open one unless it was settled.
 * ADR-0158: a child session sits right under the one that started it, up to the same cap, and takes no place from the
 * others; once its parent is settled it is a row of its own that still takes none, so settling a parent hides no child.
 * ADR-0177: in the person's order the cap never hides a session at work, one that waits on them or the open one.
 */
function subRows(
  sessions: readonly WorkSession[],
  input: SidebarInput,
  cap: number,
  listKey: string,
): SubRows {
  const active = sessions.filter((s) => isActiveSession(s, input.now)).sort(bySubRowOrder);
  const ids = new Set(active.map((s) => s.id));
  const open = sessions.find((s) => s.id === input.openSessionId && !isSettledAway(s));
  const inactive = open && !ids.has(open.id) ? open : undefined;
  // The open session has a row, active or not, so its children sit under it and nowhere else.
  const parents = new Set(ids);
  if (inactive && !(inactive.parentSessionId && ids.has(inactive.parentSessionId))) parents.add(inactive.id);
  const nested = (s: WorkSession) => !!s.parentSessionId && parents.has(s.parentSessionId);
  const freed = new Set(
    sessions
      .filter(isSettledAway)
      .flatMap((parent) => active.filter((s) => s.parentSessionId === parent.id).slice(0, cap)),
  );
  const childrenOf = (top: WorkSession) => active.filter((s) => s.parentSessionId === top.id);
  const matters = (s: WorkSession) => s === open || hasWorkInProgress(s) || (input.needs?.has(s.id) ?? false);
  const lists: SortableList[] = [];
  /** The rows of one list to draw; `extra` is the open session when it is not an active one of the list. */
  const pick = (key: string, rows: WorkSession[], extra: WorkSession | undefined): WorkSession[] => {
    const saved = input.orders?.[key];
    const all = extra ? [...rows, extra] : rows;
    // The rows that take a place in the cap.
    const counted = rows.filter((s) => !freed.has(s));
    let shown: WorkSession[];
    if (!saved?.length) {
      shown = all.filter((s) => s === open || freed.has(s) || counted.indexOf(s) < cap);
      // The open session beyond the cap goes last, as it did before the person could order.
      if (open && counted.indexOf(open) >= cap) shown = [...shown.filter((s) => s !== open), open];
    } else {
      const placed = inOrder(rows, saved, (s) => s.id, "first");
      const inside = new Set([
        ...capped(
          placed.filter((s) => !freed.has(s)),
          cap,
          (s) => matters(s) || childrenOf(s).some(matters),
        ),
        ...freed,
      ]);
      if (extra) inside.add(extra);
      const ordered = !extra
        ? placed
        : saved.includes(extra.id)
          ? inOrder(all, saved, (s) => s.id, "first")
          : [...placed, extra];
      shown = ordered.filter((s) => inside.has(s));
    }
    lists.push({
      key,
      shown: shown.map((s) => s.id),
      rest: inOrder(rows, saved, (s) => s.id, "first").flatMap((s) => (shown.includes(s) ? [] : [s.id])),
      manual: !!saved?.length,
    });
    return shown;
  };
  const tops = pick(
    listKey,
    active.filter((s) => !nested(s)),
    inactive && !nested(inactive) ? inactive : undefined,
  );
  const shown = tops.flatMap((top) => {
    const children = childrenOf(top);
    const extra = inactive?.parentSessionId === top.id ? inactive : undefined;
    return children.length > 0 || extra ? [top, ...pick(`wz:session:${top.id}`, children, extra)] : [top];
  });
  if (open && !shown.includes(open)) shown.push(open);
  return { sessions: shown, more: active.filter((s) => !shown.includes(s)).length, lists };
}

/**
 * What a collapsed section, project or repository keeps in sight: the open session (unless it was settled) and the ones
 * in `needs`, a child right under its parent when both stay (ADR-0158), each list in the person's order (ADR-0177).
 */
function keptSessions(all: readonly WorkSession[], input: SidebarInput, listKey: string): WorkSession[] {
  const keep = all.filter(
    (s) => (s.id === input.openSessionId && !isSettledAway(s)) || (input.needs?.has(s.id) ?? false),
  );
  const ids = new Set(keep.map((s) => s.id));
  const ordered = (rows: WorkSession[], key: string) =>
    inOrder(rows, input.orders?.[key], (s) => s.id, "first");
  const withChildren = (s: WorkSession): WorkSession[] => [
    s,
    ...ordered(
      keep.filter((c) => c.parentSessionId === s.id),
      `wz:session:${s.id}`,
    ).flatMap(withChildren),
  ];
  return ordered(
    keep.filter((s) => !s.parentSessionId || !ids.has(s.parentSessionId)),
    listKey,
  ).flatMap(withChildren);
}

/** The row with its own fold applied: collapsed, its sessions are only the kept ones. */
function folded<R extends { sessions: WorkSession[]; more: number }>(
  row: R,
  all: readonly WorkSession[],
  input: SidebarInput,
  key: string,
): R & { fold: RowFold | null } {
  const total = row.sessions.length + row.more;
  if (total === 0) return { ...row, fold: null };
  if (!input.collapsed.has(key)) return { ...row, fold: { collapsed: false, hidden: 0 } };
  const keep = keptSessions(all, input, `wz:${key}`);
  return { ...row, sessions: keep, more: 0, fold: { collapsed: true, hidden: total - keep.length } };
}

/**
 * A collapsed section keeps only what concerns the viewer now (UI-SPEC § 4): the open session, the sessions in `needs`
 * (07.10-04), and the open project's row even with no session under it. Returns null when the row is not kept.
 */
function keptWhenCollapsed<R extends { sessions: WorkSession[]; more: number }>(
  row: R,
  all: readonly WorkSession[],
  input: SidebarInput,
  open: boolean,
  listKey: string,
): R | null {
  const keep = keptSessions(all, input, listKey);
  if (keep.length === 0 && !open) return null;
  return { ...row, sessions: keep, more: 0, fold: null };
}

/** Over the cap: every row with an active session, the open one, then name order up to the cap (UI-SPEC § 4). */
function capped<R>(rows: readonly R[], cap: number, required: (row: R) => boolean): R[] {
  if (rows.length <= cap) return [...rows];
  const must = new Set(rows.filter(required));
  let room = cap - must.size;
  return rows.filter((r) => {
    if (must.has(r)) return true;
    if (room <= 0) return false;
    room -= 1;
    return true;
  });
}

export function buildWorkZoneSidebar(given: SidebarInput): SidebarModel {
  let input = given;
  const scope = new Set<string>();
  const members = (input.index?.teamProjects ?? []).filter((p) => SIDEBAR_MEMBERSHIPS.has(p.membership));
  const memberIds = new Set(members.map((p) => p.id));
  const personalRepos = input.index?.personalRepos ?? [];
  const personalIds = new Set(personalRepos.map((r) => r.projectId));

  // PD-07: (a) under its project when the project is one of the viewer's; (b) under its repository in Personal when
  // the project is hidden from the viewer, the repository is personal to them, or they created the session; (c)
  // nowhere otherwise (admin- or manager-only sessions: search, the project page and Browse projects reach them).
  const byProject = new Map<string, WorkSession[]>();
  const byRepo = new Map<string, WorkSession[]>();
  const push = (map: Map<string, WorkSession[]>, key: string, s: WorkSession) => {
    const list = map.get(key) ?? [];
    list.push(s);
    map.set(key, list);
  };
  for (const s of input.sessions) {
    const id = s.teamProject?.id;
    if (id && memberIds.has(id)) {
      scope.add(s.id);
      push(byProject, id, s);
    } else if (
      s.teamProjectHidden === true ||
      (!s.teamProject && personalIds.has(s.projectId)) ||
      (input.viewerId !== null && s.createdBy === input.viewerId)
    ) {
      scope.add(s.id);
      push(byRepo, s.projectId, s);
    }
  }
  // ---- Needs you: only from the viewer's scope (PD-07), so an admin's sidebar never fills with the organisation's
  // approvals; a collapsed section keeps every session listed here (D-01).
  const reasonRank: Record<NeedsReason, number> = { approval: 0, turn: 1 };
  const waiting = input.sessions
    .filter((s) => scope.has(s.id))
    // A settled session never asks for the viewer's turn (07.13.1.1.2, D-02); an approval waiting on them is work in
    // progress, so it still shows.
    .filter((s) => !s.settledAt || hasWorkInProgress(s) || s.attention?.approval === true)
    .flatMap((s) => {
      const reason = needsViewer(s, input.seen ?? {}, input.now, input.openSessionId);
      return reason ? [{ session: s, reason, place: rowProject(s).name }] : [];
    })
    .sort(
      (a, b) =>
        reasonRank[a.reason] - reasonRank[b.reason] || time(b.session.updatedAt) - time(a.session.updatedAt),
    );
  let needsYou: NeedsYouModel | null = null;
  if (waiting.length > 0) {
    const collapsed = input.collapsed.has("needs");
    const expanded = !collapsed && input.expanded.has("needs") && waiting.length > NEEDS_YOU_CAP;
    const rows = collapsed ? [] : expanded ? waiting : waiting.slice(0, NEEDS_YOU_CAP);
    needsYou = {
      key: "needs",
      collapsed,
      rows,
      more: collapsed ? 0 : waiting.length - rows.length,
      expanded,
      hidden: collapsed ? waiting.length : 0,
    };
  }
  input = { ...input, needs: new Set([...(input.needs ?? []), ...waiting.map((w) => w.session.id)]) };

  const holdsOpen = (sessions: readonly WorkSession[]) => sessions.some((s) => s.id === input.openSessionId);
  const lists = new Map<string, SortableList>();
  const add = (...drawn: SortableList[]) => {
    for (const l of drawn) lists.set(l.key, l);
  };
  const hasActive = (sessions: readonly WorkSession[]) => sessions.some((s) => isActiveSession(s, input.now));

  // ---- department sections
  const groups = new Map<
    string,
    {
      title: string;
      viewerIsMember: boolean;
      rows: Array<{ row: ProjectRowModel; all: WorkSession[]; lists: SortableList[] }>;
    }
  >();
  for (const p of members) {
    const all = byProject.get(p.id) ?? [];
    const rows = subRows(all, input, SUB_ROW_CAP, `wz:project:${p.id}`);
    const row = {
      id: p.id,
      name: p.name,
      pill: p.parent.id !== p.top.id ? p.parent.name : null,
      live: liveCount(all),
      sessions: rows.sessions,
      more: rows.more,
      active: p.id === input.openProjectId,
      repoCount: p.repoCount,
    };
    const group = groups.get(p.top.id) ?? {
      title: p.top.name,
      viewerIsMember: p.top.viewerIsMember,
      rows: [],
    };
    group.rows.push({ row: folded(row, all, input, `project:${p.id}`), all, lists: rows.lists });
    groups.set(p.top.id, group);
  }

  const sections: UnitSectionModel[] = [...groups.entries()].map(([key, g]) => {
    const listKey = `wz:unit:${key}`;
    const rows = inOrder(
      g.rows.sort((a, b) => byName(a.row.name, b.row.name)),
      input.orders?.[listKey],
      ({ row }) => row.id,
      "last",
    );
    const collapsed = input.collapsed.has(key);
    const base = { key, title: g.title, viewerIsMember: g.viewerIsMember, collapsed };
    if (collapsed) {
      const kept = rows.flatMap(
        ({ row, all }) => keptWhenCollapsed(row, all, input, row.active, `wz:project:${row.id}`) ?? [],
      );
      return { ...base, projects: kept, hidden: rows.length - kept.length, moreProjects: 0, expanded: false };
    }
    const expanded = input.expanded.has(`section:${key}`) && rows.length > SECTION_PROJECT_CAP;
    const shown = expanded
      ? rows
      : capped(rows, SECTION_PROJECT_CAP, ({ row, all }) => row.active || hasActive(all) || holdsOpen(all));
    add({
      key: listKey,
      shown: shown.map(({ row }) => row.id),
      rest: rows.flatMap((r) => (shown.includes(r) ? [] : [r.row.id])),
      manual: !!input.orders?.[listKey]?.length,
    });
    for (const r of shown) if (r.row.fold?.collapsed === false) add(...r.lists);
    return {
      ...base,
      projects: shown.map(({ row }) => row),
      hidden: 0,
      moreProjects: rows.length - shown.length,
      expanded,
    };
  });
  sections.sort((a, b) => Number(b.viewerIsMember) - Number(a.viewerIsMember) || byName(a.title, b.title));

  // ---- Personal: the index's personal repositories plus the repositories of the sessions placed by (b)
  const repoNames = new Map<
    string,
    { name: string; hiddenProject: boolean; sharing: string | null; share: RepoShare }
  >();
  for (const r of personalRepos)
    repoNames.set(r.projectId, {
      name: r.name,
      hiddenProject: false,
      sharing: folderSharing(r),
      share: folderShare(r),
    });
  for (const [projectId, sessions] of byRepo) {
    if (repoNames.has(projectId)) continue;
    const first = sessions[0] as WorkSession;
    repoNames.set(projectId, {
      name: first.projectName,
      hiddenProject: sessions.some((s) => s.teamProjectHidden === true),
      sharing: null,
      share: sessionFolderShare(sessions),
    });
  }
  const latestActive = (sessions: readonly WorkSession[]) =>
    Math.max(0, ...sessions.filter((s) => isActiveSession(s, input.now)).map((s) => time(s.updatedAt)));
  const saved = input.orders?.["wz:personal"];
  const auto = [...repoNames.entries()]
    .map(([projectId, meta]) => {
      const all = byRepo.get(projectId) ?? [];
      const overCap = all.filter((s) => isActiveSession(s, input.now)).length > SUB_ROW_CAP;
      const key = `repo:${projectId}`;
      const expanded = input.expanded.has(key) && overCap && !input.collapsed.has(key);
      const rows = subRows(all, input, expanded ? Number.POSITIVE_INFINITY : SUB_ROW_CAP, `wz:${key}`);
      const row = {
        projectId,
        name: meta.name,
        hiddenProject: meta.hiddenProject,
        sharing: meta.sharing,
        share: meta.share,
        live: liveCount(all),
        sessions: rows.sessions,
        more: rows.more,
        expanded,
      };
      return { row: folded(row, all, input, key), all, lists: rows.lists, recent: latestActive(all) };
    })
    .sort((a, b) => b.recent - a.recent || byName(a.row.name, b.row.name));
  const repos = inOrder(auto, saved, ({ row }) => row.projectId, "last");
  const waits = (s: WorkSession) => hasWorkInProgress(s) || (input.needs?.has(s.id) ?? false);

  let personal: PersonalModel | null = null;
  if (repos.length > 0) {
    const collapsed = input.collapsed.has("personal");
    if (collapsed) {
      const kept = repos.flatMap(
        ({ row, all }) => keptWhenCollapsed(row, all, input, false, `wz:repo:${row.projectId}`) ?? [],
      );
      personal = {
        key: "personal",
        collapsed,
        repos: kept,
        hidden: repos.length - kept.length,
        moreRepos: 0,
        expanded: false,
      };
    } else {
      const expanded = input.expanded.has("personal") && repos.length > PERSONAL_REPO_CAP;
      const shown = expanded
        ? repos
        : capped(
            repos,
            PERSONAL_REPO_CAP,
            // The automatic order already starts with the active ones.
            ({ all }) => holdsOpen(all) || (!!saved?.length && all.some(waits)),
          );
      add({
        key: "wz:personal",
        shown: shown.map(({ row }) => row.projectId),
        rest: repos.flatMap((r) => (shown.includes(r) ? [] : [r.row.projectId])),
        manual: !!saved?.length,
      });
      for (const r of shown) if (r.row.fold?.collapsed === false) add(...r.lists);
      personal = {
        key: "personal",
        collapsed,
        repos: shown.map(({ row }) => row),
        hidden: 0,
        moreRepos: repos.length - shown.length,
        expanded,
      };
    }
  }

  // ---- Settled: the viewer's scope only (an admin's history lives on each project page and in search)
  const ended = input.sessions
    .filter((s) => scope.has(s.id) && !isActiveSession(s, input.now))
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
  let settled: SettledModel | null = null;
  if (ended.length > 0) {
    const collapsed = input.collapsed.has("settled");
    const expanded = !collapsed && input.expanded.has("settled") && ended.length > SETTLED_PAGE;
    const rows = collapsed ? [] : expanded ? ended : ended.slice(0, SETTLED_PAGE);
    settled = {
      key: "settled",
      collapsed,
      rows,
      total: ended.length,
      more: collapsed ? 0 : ended.length - rows.length,
      expanded,
    };
  }

  // ---- the sections together, Personal among them
  const placed = input.orders?.[SIDEBAR_SECTIONS_ORDER];
  const order = inOrder(
    [...sections.map((x) => x.key), ...(personal ? ["personal"] : [])],
    placed,
    (key) => key,
    "last",
  );
  add({ key: SIDEBAR_SECTIONS_ORDER, shown: order, rest: [], manual: !!placed?.length });
  sections.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));

  return { needsYou, settled, sections, personal, order, lists, scope };
}

// ---------------------------------------------------------------- search

/** Case- and accent-blind text for matching ("Éclair" → "eclair"). */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export interface SearchGroup<T> {
  /** The rows to draw: capped unless expanded. */
  rows: T[];
  /** Every match ("Show all {n}"). */
  total: number;
  expanded: boolean;
}

export interface SearchModel {
  /** Team projects of the index by name, members' and managed ones (a managed one is `muted`). */
  projects: SearchGroup<{ row: ProjectRowModel; muted: boolean }>;
  /** Every listed session, active or settled, by title, repository or a project the viewer can see named. */
  sessions: SearchGroup<WorkSession>;
  /** Personal repositories by name. */
  repos: SearchGroup<RepoRowModel>;
  /** Matches over every group (the live region's "{n} results"). */
  count: number;
}

export interface SearchInput {
  sessions: readonly WorkSession[];
  index: WorkProjectIndex | null | undefined;
  now: number;
  openProjectId: string | null;
  /** `search:projects`, `search:sessions`, `search:repos`: "Show all {n}" is open. */
  expanded: ReadonlySet<string>;
}

function capGroup<T>(all: T[], cap: number, expanded: boolean): SearchGroup<T> {
  const open = expanded && all.length > cap;
  return { rows: open ? all : all.slice(0, cap), total: all.length, expanded: open };
}

/**
 * The grouped search of the sidebar (D-08, UI-SPEC § 11): a case-insensitive, accent-folded substring over the names
 * the two list responses carry, exact prefixes first, then names in order (projects, repositories) or the most recent
 * (sessions). It only reads what the API sent (C-01): a session whose project the viewer may not see named never
 * matches on a project name (`teamProjectHidden`), and a project outside the index can't match at all.
 */
export function searchSidebar(query: string, input: SearchInput): SearchModel {
  const q = fold(query.trim());
  const starts = (text: string) => fold(text).startsWith(q);
  const has = (text: string) => fold(text).includes(q);
  const prefixFirst = <T>(a: T, b: T, isPrefix: (x: T) => boolean) =>
    Number(isPrefix(b)) - Number(isPrefix(a));

  const live = (match: (s: WorkSession) => boolean) => liveCount(input.sessions.filter(match));
  const projects = (input.index?.teamProjects ?? [])
    .filter((p) => has(p.name))
    .sort((a, b) => prefixFirst(a, b, (p) => starts(p.name)) || byName(a.name, b.name))
    .map((p) => ({
      row: {
        id: p.id,
        name: p.name,
        pill: p.parent.id !== p.top.id ? p.parent.name : null,
        live: live((s) => s.teamProject?.id === p.id),
        sessions: [],
        more: 0,
        active: p.id === input.openProjectId,
        repoCount: p.repoCount,
        fold: null,
      },
      muted: !SIDEBAR_MEMBERSHIPS.has(p.membership),
    }));

  const fields = (s: WorkSession) =>
    s.teamProject && s.teamProjectHidden !== true
      ? [s.title, s.projectName, s.teamProject.name]
      : [s.title, s.projectName];
  const sessions = input.sessions
    .filter((s) => fields(s).some(has))
    .sort(
      (a, b) => prefixFirst(a, b, (s) => fields(s).some(starts)) || time(b.updatedAt) - time(a.updatedAt),
    );

  const repoMeta = new Map<
    string,
    { name: string; hiddenProject: boolean; sharing: string | null; share: RepoShare }
  >();
  for (const r of input.index?.personalRepos ?? [])
    repoMeta.set(r.projectId, {
      name: r.name,
      hiddenProject: false,
      sharing: folderSharing(r),
      share: folderShare(r),
    });
  for (const s of input.sessions) {
    if (s.teamProjectHidden === true && !repoMeta.has(s.projectId))
      repoMeta.set(s.projectId, {
        name: s.projectName,
        hiddenProject: true,
        sharing: null,
        share: sessionFolderShare([s]),
      });
  }
  const repos = [...repoMeta.entries()]
    .filter(([, meta]) => has(meta.name))
    .sort(([, a], [, b]) => prefixFirst(a, b, (m) => starts(m.name)) || byName(a.name, b.name))
    .map(
      ([projectId, meta]): RepoRowModel => ({
        projectId,
        name: meta.name,
        hiddenProject: meta.hiddenProject,
        sharing: meta.sharing,
        share: meta.share,
        live: live((s) => s.projectId === projectId),
        sessions: [],
        more: 0,
        expanded: false,
        fold: null,
      }),
    );

  return {
    projects: capGroup(projects, SEARCH_CAPS.projects, input.expanded.has("search:projects")),
    sessions: capGroup(sessions, SEARCH_CAPS.sessions, input.expanded.has("search:sessions")),
    repos: capGroup(repos, SEARCH_CAPS.repos, input.expanded.has("search:repos")),
    count: projects.length + sessions.length + repos.length,
  };
}
