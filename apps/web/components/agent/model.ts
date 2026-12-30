import { Id } from "@ocw/contracts";
import { ApiRequestError } from "@/lib/api";
import { clockFormat } from "@/lib/clock";
import { type FileRouteRoot, isFileRouteRoot } from "@/lib/file-refs";

/**
 * Pure helpers of the Agent section (07.23, D-01, UI-SPEC § Routes). The route segments come from the URL, so they are
 * untrusted (T-07.23-18-02): only well-formed ids resolve, anything else is `unknown` and the section shows its
 * "isn't available" state. The API stays the authority on whether an id is the viewer's.
 */

/** What `/agent/[[...slug]]` names. */
export type AgentRoute =
  | { kind: "home" }
  | { kind: "quick" }
  | { kind: "agent"; botId: string }
  | { kind: "chat"; botId: string; chatId: string }
  | { kind: "new"; botId: string }
  | { kind: "chatById"; chatId: string }
  | { kind: "approvals" }
  | { kind: "notices" }
  | { kind: "public-replies" }
  | { kind: "meetings"; occurrenceId: string | null }
  | { kind: "usage" }
  | { kind: "scheduled"; botId: string }
  | { kind: "whatsapp"; botId: string }
  | { kind: "pulse"; botId: string }
  | { kind: "welcome"; botId: string }
  | { kind: "follow-ups" | "missions"; botId: string; id: string | null }
  | { kind: "import"; botId: string }
  | { kind: "files"; botId: string; root: FileRouteRoot | null; ref: string[] }
  | { kind: "unknown" };

/** A route segment as an id, or null (Next hands segments percent-encoded; a malformed escape is not an id). */
function idOf(segment: string | undefined): string | null {
  if (segment === undefined) return null;
  let value: string;
  try {
    value = decodeURIComponent(segment);
  } catch {
    return null;
  }
  return Id.safeParse(value).success ? value : null;
}

/**
 * `/agent` → home, `/agent/<botId>`, `/agent/<botId>/c/<chatId>`, `/agent/<botId>/new`, `/agent/c/<chatId>` (the chat's
 * agent comes from the API), and 07.24's fixed pages (D-01, D-20): `/agent/approvals`, `/agent/notices` (viewer-wide)
 * and `/agent/<botId>/scheduled`; 07.25's Files page (D-01, D-24): `/agent/<botId>/files[/<root>[/<ref…>]]`, with the
 * root one of `memory`, `sandbox`, `uploads`, `saved` and the ref segments decoded (whether they name a readable file is
 * the page's job, through `decodeFileRoute`); 07.26's Import page (D-18, CD-1): `/agent/<botId>/import`, its source and
 * import id carried as `?source=` / `?id=` URL state; Phase 35's onboarding stage (D-01): `/agent/<botId>/welcome`. The literal segments are matched before a segment is read as an id.
 * Everything else, a malformed escape, and every non-uuid id, is `unknown`.
 */
export function resolveAgentRoute(
  slug: readonly string[] | undefined,
  agentParam?: string | null,
): AgentRoute {
  const parts = slug ?? [];
  if (parts.length === 0) return { kind: "home" };
  if (parts.length === 1 && parts[0] === "quick") return { kind: "quick" };
  if (parts.length === 2 && parts[0] === "c" && parts[1] === "new") {
    const botId = idOf(agentParam ?? undefined);
    return botId ? { kind: "new", botId } : { kind: "unknown" };
  }
  if (parts[0] === "meetings") {
    if (parts.length === 1) return { kind: "meetings", occurrenceId: null };
    const occurrenceId = parts.length === 2 ? idOf(parts[1]) : null;
    return occurrenceId ? { kind: "meetings", occurrenceId } : { kind: "unknown" };
  }
  if (parts.length === 1 && parts[0] === "usage") return { kind: "usage" };
  if (parts.length === 1 && parts[0] === "approvals") return { kind: "approvals" };
  if (parts.length === 1 && parts[0] === "public-replies") return { kind: "public-replies" };
  if (parts.length === 1 && parts[0] === "notices") return { kind: "notices" };
  if (parts[0] === "c") {
    const chatId = parts.length === 2 ? idOf(parts[1]) : null;
    return chatId ? { kind: "chatById", chatId } : { kind: "unknown" };
  }
  const botId = idOf(parts[0]);
  if (!botId) return { kind: "unknown" };
  if (parts.length === 1) return { kind: "agent", botId };
  if (parts.length === 2 && parts[1] === "new") return { kind: "new", botId };
  if (parts.length === 2 && parts[1] === "scheduled") return { kind: "scheduled", botId };
  if (parts.length === 2 && parts[1] === "pulse") return { kind: "pulse", botId };
  if (parts.length === 2 && parts[1] === "whatsapp") return { kind: "whatsapp", botId };
  if (parts.length === 2 && parts[1] === "welcome") return { kind: "welcome", botId };
  if (parts[1] === "follow-ups" || parts[1] === "missions") {
    const id = idOf(parts[2]);
    if (parts.length === 2 || (parts.length === 3 && id)) return { kind: parts[1], botId, id };
    return { kind: "unknown" };
  }
  if (parts.length === 2 && parts[1] === "import") return { kind: "import", botId };
  if (parts[1] === "files") return filesRoute(botId, parts.slice(2));
  if (parts.length === 3 && parts[1] === "c") {
    const chatId = idOf(parts[2]);
    return chatId ? { kind: "chat", botId, chatId } : { kind: "unknown" };
  }
  return { kind: "unknown" };
}

/** `[root?, ...ref]` after `/agent/<botId>/files`: the root literal, every ref segment decoded once. */
function filesRoute(botId: string, rest: readonly string[]): AgentRoute {
  const [root, ...segments] = rest;
  if (root === undefined) return { kind: "files", botId, root: null, ref: [] };
  if (!isFileRouteRoot(root)) return { kind: "unknown" };
  const ref: string[] = [];
  for (const segment of segments) {
    try {
      ref.push(decodeURIComponent(segment));
    } catch {
      return { kind: "unknown" };
    }
  }
  return { kind: "files", botId, root, ref };
}

export const agentPath = (botId: string) => `/agent/${encodeURIComponent(botId)}`;
export const agentChatPath = (botId: string, chatId: string) =>
  `${agentPath(botId)}/c/${encodeURIComponent(chatId)}`;
export const newAgentChatPath = (botId: string) => `${agentPath(botId)}/new`;
export const approvalsPath = "/agent/approvals";
export const publicRepliesPath = "/agent/public-replies";
export const meetingsPath = (occurrenceId?: string) =>
  occurrenceId ? `/agent/meetings/${Id.parse(occurrenceId)}` : "/agent/meetings";
export const usagePath = "/agent/usage";
export const noticesPath = "/agent/notices";
const detailSuffix = (id?: string | null) => (id ? `/${encodeURIComponent(id)}` : "");
export const followUpsPath = (botId: string, id?: string | null) =>
  `${agentPath(botId)}/follow-ups${detailSuffix(id)}`;
export const missionsPath = (botId: string, id?: string | null) =>
  `${agentPath(botId)}/missions${detailSuffix(id)}`;
export const scheduledPath = (botId: string) => `${agentPath(botId)}/scheduled`;
/** ADR-0198: the person's own page of Pulse, beside this agent's list. */
export const pulsePath = (botId: string) => `${agentPath(botId)}/pulse`;
/** Phase 34 (D-02, UI-SPEC § 4): the member's own WhatsApp page beside this agent's list. */
export const whatsappPath = (botId: string) => `${agentPath(botId)}/whatsapp`;
/** Phase 35 (D-01, UI-SPEC § 1): the agent's onboarding stage, full width, over the fog. */
export const welcomePath = (botId: string) => `${agentPath(botId)}/welcome`;

/**
 * Whether the Agent section and Settings → Connections offer the WhatsApp page (UI-SPEC § 4.1): the switch is on and
 * the member may use it, or a personal link still exists (the withdrawal view, so Disconnect stays reachable). A link
 * that never paired or was disconnected holds nothing, so it does not count.
 */
export function whatsappEntryVisible(
  status: { enabled: boolean; allowed: boolean; link: { status: string } | null } | undefined,
): boolean {
  if (!status) return false;
  if (status.enabled && status.allowed) return true;
  return !!status.link && status.link.status !== "disconnected" && status.link.status !== "setup";
}

/**
 * The agent's Import page (07.26 D-18, UI-SPEC R1, CD-1): `/agent/<botId>/import`, then `?source=` (the picked source)
 * and/or `?id=` (an import, its status read from the API), each URL-encoded. The page treats both as untrusted.
 */
export const importPath = (botId: string, q: { source?: string; id?: string } = {}): string => {
  const params = new URLSearchParams();
  if (q.source) params.set("source", q.source);
  if (q.id) params.set("id", q.id);
  const query = params.toString();
  return `${agentPath(botId)}/import${query ? `?${query}` : ""}`;
};

const byName = <T extends { id: string; name: string }>(a: T, b: T) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);

/** The agent `/agent` opens: the last used one while it is still the person's, else the first by name, else null. */
export function pickAgent<T extends { id: string; name: string }>(
  bots: readonly T[],
  last: string | null,
): T | null {
  const remembered = last ? bots.find((b) => b.id === last) : undefined;
  if (remembered) return remembered;
  return [...bots].sort(byName)[0] ?? null;
}

/** The chat `/agent/<botId>` opens on a wide screen: the most recent activity, pinned or not. */
export function newestChat<T extends { id: string; lastActivityAt: string }>(
  pinned: readonly T[],
  chats: readonly T[],
): T | null {
  let best: T | null = null;
  for (const c of [...pinned, ...chats]) {
    if (!best || c.lastActivityAt > best.lastActivityAt) best = c;
  }
  return best;
}

/**
 * Whether a chat still shows a placeholder instead of its stored title (UI-SPEC § 5.5): a person-started chat waiting
 * for its automatic title. The agent's DM (its first chat) keeps reading "First chat" while it waits for the person's
 * first post there.
 */
export function awaitsTitle(chat: { titleSource: string; isFirstChat?: boolean }): boolean {
  return chat.titleSource === "pending" && chat.isFirstChat !== true;
}

/** The title a chat shows (UI-SPEC § 5.5): "New chat" while it awaits its automatic title, then its title. */
export function chatTitle(chat: { title: string; titleSource: string; isFirstChat?: boolean }): string {
  return awaitsTitle(chat) ? "New chat" : chat.title;
}

/**
 * The rows of the list in this plan's order: every chat, pinned or not, newest activity first (ties by id, the API's
 * keyset order). The Pinned and date groups split this later (plan 21).
 */
export function newestFirst<T extends { id: string; lastActivityAt: string }>(
  pinned: readonly T[],
  chats: readonly T[],
): T[] {
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const c of [...pinned, ...chats]) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    rows.push(c);
  }
  return rows.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.id.localeCompare(a.id));
}

/**
 * The list's Pinned group (UI-SPEC § 4.1): the pinned rows, newest pin first (ties by id, so the order is stable), out
 * of the rest, which keeps its order (the list hands it newest activity first). A row counts as pinned by its own
 * `pinnedAt`, so an optimistic pin or unpin moves it before the refetch lands.
 */
export function splitPinned<T extends { id: string; pinnedAt: string | null }>(
  rows: readonly T[],
): { pinned: T[]; rest: T[] } {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const r of rows) (r.pinnedAt ? pinned : rest).push(r);
  pinned.sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "") || b.id.localeCompare(a.id));
  return { pinned, rest };
}

/**
 * A row link's accessible name (UI-SPEC § 4.3, N5): "{title}{, unread | , working}{, pinned}{, archived}, {full
 * time}". Like the row's one dot, working wins over unread; the title is the one the row shows ("New chat" while it
 * waits for its automatic title); "archived" only where an archived chat shows (search, the Archived group).
 */
export function rowAccessibleName(
  row: {
    title: string;
    titleSource: string;
    unread: boolean;
    running: boolean;
    pinnedAt: string | null;
    archived?: boolean;
  },
  full: string,
): string {
  const parts = [chatTitle(row)];
  if (row.running) parts.push("working");
  else if (row.unread) parts.push("unread");
  if (row.pinnedAt) parts.push("pinned");
  if (row.archived) parts.push("archived");
  parts.push(full);
  return parts.join(", ");
}

const timeFmt = clockFormat("en", { hour: "numeric", minute: "2-digit" });
const weekdayFmt = new Intl.DateTimeFormat("en", { weekday: "short" });
const dayMonthFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const dayMonthYearFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const fullFmt = clockFormat("en", { dateStyle: "full", timeStyle: "short" });

/**
 * A row's time (UI-SPEC § 4.3), in the viewer's local time with the list's group boundaries: under a named day show the
 * clock time ("8:00 AM", the message list's format), the seven days before it the short weekday ("Mon"), older dates
 * "12 Nov", another year "12 Nov 2025". `full` is the tooltip and the accessible text.
 */
export function rowTime(iso: string, now: number, dayHeading = false): { short: string; full: string } {
  const at = new Date(iso);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(week.getDate() - 7);
  const full = fullFmt.format(at);
  if (dayHeading || at.getTime() >= today.getTime()) return { short: timeFmt.format(at), full };
  if (at.getTime() >= week.getTime()) return { short: weekdayFmt.format(at), full };
  if (at.getFullYear() === today.getFullYear()) return { short: dayMonthFmt.format(at), full };
  return { short: dayMonthYearFmt.format(at), full };
}

/**
 * An agent colour as a CSS value (UI-SPEC § 3.3): the solid for dots, the soft mix for the emoji tile. The palette's
 * variables land with the switcher (plan 22); until then the neutral tokens stand in, so nothing renders unstyled.
 */
export function agentColorVar(color: string, tone: "solid" | "soft" = "solid"): string {
  return tone === "soft"
    ? `var(--agent-${color}-soft, var(--muted))`
    : `var(--agent-${color}, var(--muted-foreground))`;
}

/** A running bot turn as the web knows it from `agent.typing` / `turn.activity` (07.23 R7). */
export interface StoppableTurn {
  /** The turn's delivery event id; absent from an older plugin's typing (then there is no Stop). */
  eventId?: string | null;
  /** The person whose message started the turn (absent when no person did). */
  requesterUserId?: string | null;
}

/** Who is looking at a running turn. */
export interface StopViewer {
  /** The signed-in person ("" while unknown: no Stop). */
  meId: string;
  /** The viewer owns the agent chat the turn runs in (always true in the Agent section, the dock and the window). */
  ownsChat?: boolean;
  /** The channel's `viewerCan` has `message.delete_any`. */
  canModerate?: boolean;
}

/**
 * Whether Stop shows for a running turn (D-09, UI-SPEC § 5.3): to the person who started it, the agent chat's owner, or
 * a channel moderator. Presentation only (T-07.23-32-01): `POST /agent-turns/:eventId/stop` decides every press again.
 */
export function canStopTurn(turn: StoppableTurn, viewer: StopViewer): boolean {
  if (!turn.eventId || !viewer.meId) return false;
  if (viewer.ownsChat || viewer.canModerate) return true;
  return !!turn.requesterUserId && turn.requesterUserId === viewer.meId;
}

/** The icon of an origin chip (lucide names; the component maps them). */
export type OriginChipIcon =
  | "CalendarClock"
  | "Workflow"
  | "Target"
  | "SquareTerminal"
  | "Waypoints"
  | "UserRound"
  | "Import";

/** What an origin chip says (UI-SPEC § 5.6). */
export interface OriginChipModel {
  /** The visible sentence, which is also the accessible name. */
  text: string;
  /** The sentence before the name ("From scheduled task"), and the name in guillemets when readable. */
  prefix: string;
  name: string | null;
  /** Readable chips link to their source when the web knows where it is; kind-only chips never link. */
  href: string | null;
  icon: OriginChipIcon;
  readable: boolean;
}

/** A source's name in a chip: at most 60 characters, cut with "…" (§ 5.6). */
export const ORIGIN_NAME_MAX = 60;
const chipName = (name: string) =>
  name.length > ORIGIN_NAME_MAX ? `${name.slice(0, ORIGIN_NAME_MAX - 1)}…` : name;

/**
 * The origin chip of a bot message (D-07, UI-SPEC § 5.6): where a message nobody in the thread asked for came from,
 * e.g. "From scheduled task «Morning summary»" for a reader of the automation, "From a scheduled task" for anyone else.
 * Null when a person asked for it (`mention`, `reply_mode`) or for the reserved `chat_open`. The name shows only when the
 * per-viewer read (REST or `GET /origins`) gave one; otherwise the chip says the kind only and never links
 * (T-07.23-32-02: a name is never guessed from an id). A task's chip links to its card when the list knows the card's
 * permalink (`taskHref`).
 *
 * 07.26 (D-37, UI-SPEC § 1.4): the interview's first message reads the fixed "Interview" (no link: the conversation is
 * the interview), whatever the origin carries. The import chat's first message reads "Import «{source}»" for the reader
 * the API named the source for (the owner), linking to the import on the agent's Import page when the caller knows the
 * agent (`botId`, the message's author) and the origin carries the import id; everyone else reads "Import", no link.
 */
export function originChipModel(
  origin: {
    kind: string;
    refId: string | null;
    trigger?: string | undefined;
    name?: string | null | undefined;
  },
  opts: { taskHref?: string | null; botId?: string | null } = {},
): OriginChipModel | null {
  const name = typeof origin.name === "string" && origin.name.trim() !== "" ? chipName(origin.name) : null;
  const ref = origin.refId ? encodeURIComponent(origin.refId) : null;
  const chip = (
    icon: OriginChipIcon,
    named: string,
    unnamed: string,
    href: string | null,
  ): OriginChipModel =>
    name
      ? { text: `${named} «${name}»`, prefix: named, name, href, icon, readable: true }
      : { text: unnamed, prefix: unnamed, name: null, href: null, icon, readable: false };
  switch (origin.kind) {
    case "automation":
    case "automation_item": {
      const href = ref ? `/bots/automations?edit=${ref}` : null;
      return origin.trigger === "schedule"
        ? chip("CalendarClock", "From scheduled task", "From a scheduled task", href)
        : chip("Workflow", "From automation", "From an automation", href);
    }
    case "task":
      return chip("Target", "From task", "From a task", opts.taskHref ?? null);
    case "workspace_mcp":
      return {
        text: "Via Tandem MCP",
        prefix: "Via Tandem MCP",
        name: null,
        href: null,
        icon: "Workflow",
        readable: false,
      };
    case "work_session":
      return chip(
        "SquareTerminal",
        "From Work Zone session",
        "From a Work Zone session",
        ref ? `/work-zone/${ref}` : null,
      );
    case "onboarding":
      return {
        text: "Interview",
        prefix: "Interview",
        name: null,
        href: null,
        icon: "UserRound",
        readable: false,
      };
    case "import":
      return chip(
        "Import",
        "Import",
        "Import",
        opts.botId && origin.refId ? importPath(opts.botId, { id: origin.refId }) : null,
      );
    case "consult":
      return {
        text: "Asked by another agent",
        prefix: "Asked by another agent",
        name: null,
        href: null,
        icon: "Waypoints",
        readable: false,
      };
    default:
      return null;
  }
}

/** The section's state with no personal agent (UI-SPEC § 2.1). */
export type AgentEmptyCase = "create" | "cap" | "denied" | "off";

/** Why the API refused to create an agent, as the empty state needs it. */
export type CreateRefusal = "cap" | "denied";

/**
 * Which "no agent" state shows (UI-SPEC § 2.1): `off` when the organization allows none (only a typed URL gets here, the
 * nav entry is hidden); `denied` when `bot.create_personal` is denied for the person (the resolver's answer, or the
 * API's 403 on create); `cap` when the create call answered the personal-agent limit; else `create`. The web only
 * chooses the words: the API decides every create again.
 */
export function agentEmptyCase(input: {
  max: number;
  permitted: boolean;
  refused: CreateRefusal | null;
}): AgentEmptyCase {
  if (input.max === 0) return "off";
  if (!input.permitted || input.refused === "denied") return "denied";
  if (input.refused === "cap") return "cap";
  return "create";
}

/** The create call's refusal: the cap (`personal_bot_limit`) or a permission denial (403); anything else is retryable. */
export function createRefusal(err: unknown): CreateRefusal | null {
  if (!(err instanceof ApiRequestError)) return null;
  if (err.code === "personal_bot_limit") return "cap";
  if (err.status === 403) return "denied";
  return null;
}

/** The agent the section opened last in this browser (UI-SPEC § Routes). */
export const LAST_AGENT_KEY = "ocw.agent.last";

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

const browserStorage = (): KeyValueStore | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
};

/** The remembered agent id, or null (no storage, blocked storage, or a value that is not an id). */
export function readLastAgent(storage: KeyValueStore | undefined = browserStorage()): string | null {
  try {
    const value = storage?.getItem(LAST_AGENT_KEY) ?? null;
    return value && Id.safeParse(value).success ? value : null;
  } catch {
    return null;
  }
}

/** Remembers the agent the person opened; a full or blocked storage is ignored. */
export function writeLastAgent(botId: string, storage: KeyValueStore | undefined = browserStorage()): void {
  try {
    storage?.setItem(LAST_AGENT_KEY, botId);
  } catch {
    // Private mode or a full quota: the section still opens the first agent next time.
  }
}
