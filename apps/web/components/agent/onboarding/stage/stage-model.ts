import {
  isOnboardingAnchorText,
  isProfileCommand,
  type Message,
  type OnboardingStatus,
} from "@ocw/contracts";
import { agentChatPath, agentPath } from "../../model";

/**
 * Phase 35 (D-03, D-04 option b, D-05, D-06, UI-SPEC § 1.3, § 1.4, § 1.7, § 2.3): the onboarding stage's pure model.
 * The stage renders what this file decides: which messages form the current step, the one progress number, and where
 * the stage routes. Message text is untrusted (T-35-04-01): the progress reads card kinds and authors only, never a
 * body, so a model writing "step 8 of 9" moves nothing.
 */

/** The message fields the stage reads (a full `Message` fits). */
export type StageMessage = Pick<Message, "id" | "seq" | "authorKind" | "authorId" | "body"> &
  Partial<Pick<Message, "card" | "systemEvent" | "deletedAt">>;

export interface StageContext {
  /** The viewer, who owns the interview. */
  meId: string;
  /** The personal agent being set up. */
  agentId: string;
  status: OnboardingStatus | null | undefined;
}

export interface StageView<M extends StageMessage> {
  /** The agent's and platform's messages after the owner's last message (and the latest anchor), anchor excluded. */
  current: M[];
  /** The latest agent text in `current`; while the owner's answer waits, the question it answers. */
  lead: M | null;
  /** At most two agent texts shown before the lead. */
  earlier: M[];
  /** Older agent texts of the step, reached through the drawer link. */
  hiddenEarlier: number;
  /** Every card message in `current`, in order. */
  cards: M[];
  /** The owner's last message while nothing has answered it yet. */
  echo: M | null;
  /** Every message not in `current`, in order (the drawer's transcript holds them all anyway). */
  history: M[];
  /** No agent text since the interview's anchor: the stage's empty state. */
  waiting: boolean;
  /** The owner's messages since the anchor. */
  ownerAnswers: number;
  progress: number;
}

const EARLIER_SHOWN = 2;

/**
 * The platform anchor card the interview's first turn posts (07.26 D-43): platform-owned, `generic`, titled with the
 * anchor text in the owner's language, English or Spanish (D-21: `isOnboardingAnchorText`; its body starts like it too).
 * Only the platform can post a platform-owned card.
 */
function isAnchor(m: StageMessage): boolean {
  const c = m.card;
  if (c?.platformOwned !== true || c.kind !== "generic") return false;
  return isOnboardingAnchorText(c.title) || isOnboardingAnchorText(m.body);
}

const live = (m: StageMessage) => !m.deletedAt;
/** Posted by the platform or by this agent (platform cards in a personal DM are authored by the agent's id). */
const fromStageSide = (m: StageMessage, agentId: string) =>
  m.authorKind === "system" || (m.authorKind === "agent" && m.authorId === agentId);
const isOwner = (m: StageMessage, meId: string) => m.authorKind === "user" && m.authorId === meId;
const isAgentText = (m: StageMessage, agentId: string) =>
  m.authorKind === "agent" &&
  m.authorId === agentId &&
  !m.card &&
  !m.systemEvent &&
  live(m) &&
  m.body.trim() !== "";

/** The index of the latest anchor card, or -1 (the loaded page then is the interview's window). */
function anchorIndex(messages: readonly StageMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && isAnchor(m)) return i;
  }
  return -1;
}

/**
 * Where the current interview starts: the newest of the latest anchor card and the owner's latest `/perfil` (a re-run
 * posts no new anchor, D-20), or -1. Nothing before it counts: not its answers, its cards or its progress.
 */
function startIndex(messages: readonly StageMessage[], meId?: string): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (isAnchor(m)) return i;
    if (
      m.authorKind === "user" &&
      (meId === undefined || m.authorId === meId) &&
      live(m) &&
      !m.card &&
      isProfileCommand(m.body)
    )
      return i;
  }
  return -1;
}

const bySeq = <M extends StageMessage>(messages: readonly M[]) => [...messages].sort((a, b) => a.seq - b.seq);

export function stageView<M extends StageMessage>(
  messages: readonly M[],
  { meId, agentId, status }: StageContext,
): StageView<M> {
  const all = bySeq(messages);
  const from = startIndex(all, meId) + 1;
  const window = all.slice(from);

  let lastOwner = -1;
  for (let i = all.length - 1; i >= from; i--) {
    const m = all[i];
    if (m && isOwner(m, meId) && live(m)) {
      lastOwner = i;
      break;
    }
  }
  const start = Math.max(from, lastOwner + 1);
  const inCurrent = new Set<M>();
  for (let i = start; i < all.length; i++) {
    const m = all[i];
    if (m && live(m) && fromStageSide(m, agentId) && !isAnchor(m)) inCurrent.add(m);
  }
  const current = all.filter((m) => inCurrent.has(m));
  const history = all.filter((m) => !inCurrent.has(m));

  const ownerMsg = lastOwner >= 0 ? (all[lastOwner] ?? null) : null;
  const echo = ownerMsg && current.length === 0 ? ownerMsg : null;

  const texts = current.filter((m) => isAgentText(m, agentId));
  let lead: M | null = texts.at(-1) ?? null;
  let before = texts.slice(0, -1);
  if (!lead && echo) {
    // The answer has not been replied to yet: the question it answers stays readable (UI-SPEC § 1.4, muted).
    const asked = all.slice(from, lastOwner).filter((m) => isAgentText(m, agentId));
    lead = asked.at(-1) ?? null;
    before = [];
  }
  const earlier = before.slice(-EARLIER_SHOWN);
  const ownerAnswers = window.filter((m) => isOwner(m, meId) && live(m)).length;

  return {
    current,
    lead,
    earlier,
    hiddenEarlier: before.length - earlier.length,
    cards: current.filter((m) => Boolean(m.card)),
    echo,
    history,
    waiting: !window.some((m) => isAgentText(m, agentId)),
    ownerAnswers,
    progress: stageProgress({ status, messages: all, ownerAnswers, agentId, meId }),
  };
}

/** The floors a card kind sets the first time it appears (UI-SPEC § 1.3). */
const FLOORS = [
  { kind: "connect", at: 0.25 },
  { kind: "whatsapp", at: 0.6 },
  { kind: "profile", at: 0.9 },
] as const;
const STEPS = [0, ...FLOORS.map((f) => f.at), 1];
/** The answers' share of a gap never fills it, even where `0.8^n` rounds to zero. */
const MAX_SHARE = 0.98;

/**
 * One number in [0, 1] from structured facts only: the highest floor whose card was posted since the interview's start
 * (the latest anchor, or the owner's later `/perfil`: a re-run counts from zero, not from the last interview's profile
 * card), by the platform or this agent (`agentId`, else the anchor's author), then `floor + (next − floor) ×
 * (1 − 0.8^answers)`. It is 1 only when the row is `done`.
 */
export function stageProgress({
  status,
  messages,
  ownerAnswers,
  agentId,
  meId,
}: {
  status: OnboardingStatus | null | undefined;
  messages: readonly StageMessage[];
  ownerAnswers: number;
  agentId?: string;
  /** The owner, whose `/perfil` restarts the count (any user when absent: a personal chat has only its owner). */
  meId?: string;
}): number {
  if (status === "done") return 1;
  const all = bySeq(messages);
  const at = anchorIndex(all);
  const window = all.slice(startIndex(all, meId) + 1);
  // The interview's agent: the caller's, else the anchor's author (the platform posts it under the agent's id).
  const agent = agentId ?? (at >= 0 ? all[at]?.authorId : null) ?? null;
  const kinds = new Set(
    window
      .filter(
        (m) =>
          live(m) &&
          (m.authorKind === "system" || (m.authorKind === "agent" && agent !== null && m.authorId === agent)),
      )
      .map((m) => m.card?.kind),
  );
  let floor = 0;
  for (const f of FLOORS) if (kinds.has(f.kind)) floor = Math.max(floor, f.at);
  const next = STEPS[STEPS.indexOf(floor) + 1] ?? 1;
  const answers = Math.max(0, Math.floor(ownerAnswers));
  const share = Math.min(1 - 0.8 ** answers, MAX_SHARE);
  return floor + (next - floor) * share;
}

/** The value the line shows: never lower than what it already showed in this visit. */
export const monotonic = (prev: number, next: number) => Math.min(1, Math.max(prev, next, 0));

export type LeadSize = "display" | "body";

const DISPLAY_MAX_CHARS = 200;
const DISPLAY_MAX_PARAGRAPHS = 2;
const BLOCK_SYNTAX = [
  /^\s{0,3}([-*+]|\d{1,9}[.)])\s+\S/m, // list
  /^\s*\|.*\|\s*$/m, // table row
  /^\s{0,3}(```|~~~)/m, // fenced code
  /^\s{0,3}#{1,6}(\s|$)/m, // heading
  /^\s{0,3}>/m, // quote
];

/** The text a reader sees, with Markdown syntax removed (link and image targets dropped). */
function visibleText(body: string): string {
  return body
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Display size only for a short, plain lead (UI-SPEC § 1.4; Pitfall 6). */
export function leadSize(body: string): LeadSize {
  if (BLOCK_SYNTAX.some((re) => re.test(body))) return "body";
  const paragraphs = body.split(/\n\s*\n/).filter((p) => p.trim() !== "");
  if (paragraphs.length > DISPLAY_MAX_PARAGRAPHS) return "body";
  return Array.from(visibleText(body)).length <= DISPLAY_MAX_CHARS ? "display" : "body";
}

/** The marks a question may open or close with, ignored at its edges (UI-SPEC 35, revised: `¿ ¡ ? ! . :`). */
const EDGE_MARKS = /^[\s¿¡?!.:]+|[\s¿¡?!.:]+$/g;

/** A lead or a card title as `repeatsLead` compares them: plain words only, one case, no edge marks. */
function questionKey(text: string): string {
  const plain = visibleText(
    text
      .normalize("NFKC")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,9}[.)]\s+)/gm, "")
      .replace(/\|/g, " "),
  );
  return plain.toLowerCase().replace(EDGE_MARKS, "");
}

/**
 * Whether a card's visible title asks what the lead already asks (35-18, UI-SPEC § 1.4 revised): both sides with
 * Markdown removed (as `leadSize` and the screen-reader text read it), NFKC, whitespace collapsed, trimmed, lower-cased
 * and the edge marks `¿ ¡ ? ! . :` dropped. Plain strings only, never HTML (T-35-18-03); empty text never matches, so
 * only an exact repeat hides a title (T-35-18-02).
 */
export function repeatsLead(leadBody: string, title: string): boolean {
  const lead = questionKey(leadBody);
  return lead !== "" && lead === questionKey(title);
}

export type StageGuard = { kind: "stay" } | { kind: "replace"; href: string };

/**
 * Where the stage goes when it opens (UI-SPEC § 1.7): a running interview stays; a finished or skipped one goes to its
 * chat; no row goes to the agent's first chat (or the agent); a 404 goes to the Agent section. `undefined` is a row not
 * read yet: the stage stays in `loading`.
 */
export function stageGuard({
  status,
  notFound,
  botId,
  conversationId,
  dmId,
}: {
  status: OnboardingStatus | null | undefined;
  notFound: boolean;
  botId: string;
  conversationId: string | null;
  dmId: string | null;
}): StageGuard {
  if (notFound) return { kind: "replace", href: "/agent" };
  if (status === undefined || status === "running") return { kind: "stay" };
  const chat = status === null ? (dmId ?? conversationId) : (conversationId ?? dmId);
  return { kind: "replace", href: chat ? agentChatPath(botId, chat) : agentPath(botId) };
}

export type StageTransition = "complete" | "ended" | null;

/**
 * A change of the row observed while the stage is mounted: running → done is the completion (§ 2.3), and running →
 * skipped is always a system end (`ended`: the turn limit, the idle sweep, another tab), because the stage has no skip
 * of its own (D-16). `before` undefined is the initial load, never a transition.
 */
export function stageTransition({
  before,
  after,
}: {
  before: OnboardingStatus | null | undefined;
  after: OnboardingStatus | null | undefined;
}): StageTransition {
  if (before !== "running" || after === undefined || after === "running") return null;
  return after === "done" ? "complete" : "ended";
}

export type StageState = "loading" | "waiting" | "step" | "typing" | "error" | "completing";

/** The stage's one `data-state`, from the flags it holds (completion first, then errors, then loading). */
export function stageState(flags: {
  loading: boolean;
  error: boolean;
  completing: boolean;
  waiting: boolean;
  typing: boolean;
}): StageState {
  if (flags.completing) return "completing";
  if (flags.error) return "error";
  if (flags.loading) return "loading";
  if (flags.waiting) return "waiting";
  if (flags.typing) return "typing";
  return "step";
}

/** The completion moment's timings (UI-SPEC § 2.3), in milliseconds from the observed `done`. */
export const COMPLETION = { glowMs: 500, leaveAtMs: 300, replaceAtMs: 900 } as const;
