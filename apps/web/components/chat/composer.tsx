"use client";

import {
  type Attachment,
  extractMentionHandles,
  hasChatSecret,
  type LearningInput,
  MENTION_ALL_WARN_AT,
  mentionAllOf,
  removeChatSecrets,
  TEAM_MENTION_LIMITS,
} from "@ocw/contracts";
import { ArrowUp, AtSign, Building2, ListPlus, Megaphone, Paperclip, Users } from "lucide-react";
import {
  type ClipboardEvent,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { DictationBar, DictationButton } from "@/components/dictation/dictation-controls";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { takeHandoff, useHandoffCount } from "@/lib/composer-handoff";
import { takePrefill, useComposerPrefill, withPrefill } from "@/lib/composer-prefill";
import { discardRevision, useEmailRevision } from "@/lib/email-revision";
import type { FeedbackChoice } from "@/lib/growth-input";
import {
  type SlashContext,
  type SlashMatch,
  type SlashSkillOption,
  slashAction,
  slashCommands,
  slashMenuKey,
} from "@/lib/slash-commands";
import { type Dictation, useDictation } from "@/lib/use-dictation";
import { useGrowthInput } from "@/lib/use-growth-input";
import { cn } from "@/lib/utils";
import { AttachmentTray, useAttachmentQueue } from "./attachments/attachment-tray";
import { attachRefusal, formatBytes } from "./attachments/files";
import { ChatSecretWarning } from "./chat-secret-warning";
import { dispatchOnce } from "./composer-viewport";
import { FeedbackSelector } from "./feedback-selector";
import { BotBadge, PrincipalAvatar } from "./principal-avatar";
import { type QuoteDraft, QuotePreview } from "./quote-preview";
import { SlashCommandMenu } from "./slash-command-menu";
import type { DirEntry, UnitMentionCandidate } from "./use-chat-directory";

export interface MentionCandidate extends DirEntry {
  inChannel: boolean;
}

/** `@channel` / `@here`, offered only where the caller may use them (`channel.mention_all`, CHAT-08). */
export interface SpecialMention {
  handle: "channel" | "here";
  label: string;
  description: string;
}

export type Suggestion =
  | { type: "special"; s: SpecialMention }
  | { type: "member"; c: MentionCandidate }
  | { type: "unit"; u: UnitMentionCandidate };
const keyOf = (x: Suggestion) =>
  x.type === "special"
    ? `special:${x.s.handle}`
    : x.type === "unit"
      ? `unit:${x.u.id}`
      : `${x.c.kind}:${x.c.id}`;
const handleOf = (x: Suggestion) =>
  x.type === "special" ? x.s.handle : x.type === "unit" ? x.u.handle : x.c.handle;

export interface ComposerApi {
  /** Focus and start a mention (`@`) at the caret, opening the suggestions. */
  insertMention(): void;
  /** Queue files for upload (a drop on the conversation pane); ignored when attachments are off. */
  addFiles(files: File[]): void;
  /**
   * Put a file the server already holds for this conversation (a Send to a chat copy, 07.25-12) in the tray, ready to
   * go with the next message; ignored when attachments are off. Nothing is posted until the person presses Send.
   */
  addServerAttachment(attachment: Attachment): void;
  /** Focus the field (after an act above the composer, such as the interview strips' Start or Skip). */
  focus(): void;
  /** Restore a refused send without discarding newer typing. */
  restoreDraft?(text: string): void;
}

/**
 * Phase 35-25 (D-19; UI-SPEC § 1.5): an answer area that leads with voice. Only the onboarding stage passes it. The
 * lead shows in the field's place while `active`, dictation is on by the composer's one rule (`useDictation`: available
 * and not disabled, ADR-0052), the draft is empty, no file is queued and dictation is idle. The field stays mounted
 * (hidden) so its draft and the transcript's insertion point stay. `placeholder` replaces the field's own whenever
 * dictation is on.
 */
export interface ComposerVoiceLead {
  active: boolean;
  placeholder: string;
  render: (dictation: Dictation) => ReactNode;
}

/**
 * Whether the voice lead takes the field's place (35-25): the one rule, shared with the stage's tests. `editing` is set
 * by the person's own typing and cleared by a send, so a field they emptied to rewrite never vanishes under the caret.
 */
export function voiceLeadShown({
  active,
  dictation,
  draft,
  files,
  editing,
}: {
  active: boolean;
  dictation: Pick<Dictation, "available" | "disabled" | "phase">;
  draft: string;
  files: number;
  editing: boolean;
}): boolean {
  return (
    active &&
    !editing &&
    dictation.available &&
    !dictation.disabled &&
    dictation.phase === "idle" &&
    draft.trim().length === 0 &&
    files === 0
  );
}

/** `ComposerApi.focus()`: the lead's first control while the lead shows, else the field. */
export function focusComposerTarget(
  lead: Pick<HTMLElement, "querySelector"> | null,
  field: Pick<HTMLElement, "focus"> | null,
): void {
  const first = lead?.querySelector<HTMLElement>("button, a[href], [tabindex]:not([tabindex='-1'])");
  if (first) first.focus({ preventScroll: true });
  else field?.focus({ preventScroll: true });
}

type ComposerMode = "send" | "queue";
type SteerKey = "steer" | "run_next" | null;
export function composerKeyAction(
  e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing?: boolean },
  { steer }: { steer: boolean },
) {
  if (e.key !== "Enter" || e.isComposing) return null;
  if (e.metaKey || e.ctrlKey) return steer ? "steer" : "submit";
  return e.shiftKey ? "newline" : "submit";
}
export function composerHint(mode: ComposerMode, steerKey: SteerKey, apple: boolean) {
  const action = steerKey === "steer" ? "steer into the current answer" : "run it next";
  const shortcut = mode === "queue" && steerKey ? ` · ${apple ? "⌘Enter" : "Ctrl+Enter"} to ${action}` : "";
  return `Enter to ${mode}${shortcut} · Shift + Enter for a new line`;
}

/** The Commands listbox's id, named by the field's `aria-controls` while it is open (UI-SPEC § 3). */
const SLASH_MENU_ID = "slash-menu";

/**
 * The field's attributes for the slash menu (UI-SPEC § 3): while it is open (`active` = the active row's command), the
 * textarea names the listbox and its active row. Never `aria-expanded`: a textarea's role is textbox, which does not
 * support it (axe `aria-allowed-attr`, critical), and a textarea may not take the combobox role (07.26-35). Closed: none.
 */
export function slashFieldAria(active: string | null): {
  "aria-controls"?: string;
  "aria-activedescendant"?: string;
} {
  if (active === null) return {};
  return { "aria-controls": SLASH_MENU_ID, "aria-activedescendant": `${SLASH_MENU_ID}-${active}` };
}

/**
 * The slash menu's inputs (07.26 D-11, D-35; 07.27 D-31, D-32). `{ onImport }` alone is the 07.26 owner's menu
 * (`personalOwner` defaults to true). Agent chats and bot DMs add `botChat` (`/compact`), the conversation's `skills`
 * as the server listed them, `turnRunning` (the bot is answering: `/compact` disabled), `onMenuOpen` (called while the
 * draft is a slash word, so the host asks for the skills once) and `onCompact`. Without it nothing changes.
 */
export interface ComposerCommands {
  onImport?: () => void;
  personalOwner?: boolean;
  botChat?: boolean;
  turnRunning?: boolean;
  skills?: readonly SlashSkillOption[];
  onMenuOpen?: () => void;
  onCompact?: () => void;
}

/**
 * The active row's key as `SlashCommandMenu` ids it (`slash-menu-{key}`): the command, or `skill-{name}` for a skill
 * row, so the field's `aria-activedescendant` names a row that exists.
 */
export function slashRowKey(match: SlashMatch | undefined): string {
  if (!match) return "";
  return match.command === "skill" ? `skill-${match.skill?.name ?? match.name.slice(1)}` : match.command;
}

/** The `slashCommands` context of a composer's commands. */
export function composerSlashContext(commands: ComposerCommands): SlashContext {
  return {
    personalOwner: commands.personalOwner ?? true,
    ...(commands.botChat ? { botChat: true } : {}),
    ...(commands.turnRunning ? { turnRunning: true } : {}),
    ...(commands.skills ? { skills: commands.skills } : {}),
  };
}

/** The menu's rows for the draft: none without commands (channels, threads, AI chats, the Work Zone). */
export function composerSlashMatches(draft: string, commands: ComposerCommands | undefined): SlashMatch[] {
  return commands ? slashCommands(draft, composerSlashContext(commands)) : [];
}

/** The draft is one slash word (trimmed, starts with `/`, no space): the menu may open, so its skills are wanted. */
export function opensSlashMenu(draft: string): boolean {
  const typed = draft.trim();
  return typed.startsWith("/") && !/\s/u.test(typed);
}

/**
 * What a key does to the slash menu (07.26 D-11, D-35, U-13; 07.27 D-31, D-32): nothing, a move, a close, a send, a
 * navigation, an insertion (a skill), a compaction or a disabled row's nothing.
 */
export type SlashKeyResult =
  | { handled: false }
  | { handled: true; active: number }
  | { handled: true; dismiss: true }
  | { handled: true; send: string }
  | { handled: true; navigate: "import" }
  | { handled: true; insert: string }
  | { handled: true; compact: true }
  | { handled: true; noop: true };

/** The slash menu's state: the active row and dismissal, both for the draft they were set on. */
export type SlashState = { draft: string; active: number; dismissed: boolean };

const idleSlash: SlashState = { draft: "", active: 0, dismissed: false };

/** Once the text changes, retyping the old word starts a fresh selection. */
export function slashStateForDraft(state: SlashState, draft: string): SlashState {
  return state.draft === draft ? state : idleSlash;
}

export function useSlashState(draft: string) {
  const [previous, setSlash] = useState(idleSlash);
  const current = slashStateForDraft(previous, draft);
  if (previous !== current) setSlash(current);
  return [current, setSlash] as const;
}

/**
 * The menu state a handled key or click leaves: a move keeps the menu open on the draft, Escape closes it on the draft,
 * and a skill's insertion closes it on the inserted draft (the row is chosen; `/name ` is still a slash word, so the
 * menu would otherwise stay open on that one row and swallow the Enter that sends it). Null = the state is unchanged.
 */
export function slashStateAfter(result: SlashKeyResult, draft: string): SlashState | null {
  if (!result.handled) return null;
  if ("active" in result) return { draft, active: result.active, dismissed: false };
  if ("dismiss" in result) return { draft, active: 0, dismissed: true };
  if ("insert" in result) return { draft: result.insert, active: 0, dismissed: true };
  return null;
}

/**
 * The menu state a blur leaves once its short delay ran: closed on the draft the field holds then, unless the field has
 * focus again (the person clicked back and is typing: closing then would shut the menu they are opening). Null = keep.
 */
export function slashStateOnBlur(field: { value: string }, focused: boolean): SlashState | null {
  return focused ? null : { draft: field.value, active: 0, dismissed: true };
}

/** A row's action as the composer runs it. */
function slashResultOf(match: SlashMatch): SlashKeyResult {
  const action = slashAction(match);
  switch (action.kind) {
    case "send":
      return { handled: true, send: action.text };
    case "navigate":
      return { handled: true, navigate: "import" };
    case "insert":
      return { handled: true, insert: action.text };
    case "compact":
      return { handled: true, compact: true };
    case "none":
      return { handled: true, noop: true };
  }
}

/**
 * The composer asks this first on every key while it offers commands. The menu is open while the draft matches a
 * command (`slashCommands`) and the person has not dismissed it (Escape, blur) since the draft last changed; then ↑/↓
 * move, Enter and Tab run the active row and Escape dismisses it keeping the draft (`slashMenuKey`). Running the profile
 * command sends the word typed as the person's message; running the import command navigates and sends nothing
 * (`slashAction`); a skill inserts `/name `; `/compact` compacts, or does nothing while a turn runs. An active row past
 * a list that got shorter runs the first row. `ctx` defaults to the 07.26 owner's menu.
 */
export function slashKeyResult({
  key,
  draft,
  active,
  dismissed = false,
  ctx = { personalOwner: true },
}: {
  key: string;
  draft: string;
  active: number;
  dismissed?: boolean;
  ctx?: SlashContext;
}): SlashKeyResult {
  if (dismissed) return { handled: false };
  const matches = slashCommands(draft, ctx);
  const current = active >= 0 && active < matches.length ? active : 0;
  const k = slashMenuKey(key, { active: current, count: matches.length });
  if (!k) return { handled: false };
  if (k.type === "move") return { handled: true, active: k.active };
  if (k.type === "close") return { handled: true, dismiss: true };
  const match = matches[current];
  if (!match) return { handled: false };
  return slashResultOf(match);
}

/** "Up to 10 files, 25 MB each": the limits line under the drop overlay. */
export function attachmentLimitsHint(config: { maxBytes: number; maxPerMessage: number } | undefined) {
  return config ? `Up to ${config.maxPerMessage} files, ${formatBytes(config.maxBytes)} each` : undefined;
}

const TOKEN_BEFORE_CARET = /(^|[\s([{,;:!?"'])@([a-zA-Z0-9._-]{0,40})$/;
const MAX_SUGGESTIONS = 8;
/** The paperclip's look (a 44 px target on phones whose extra height overlaps the padding), shared with the microphone. */
const ICON_BUTTON =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-50 max-lg:-my-1.5 max-lg:size-11 motion-reduce:transition-none";

/** The Phase 4 mention ranking (handle, then name, then any word; members first, agents just after); also the AI composer's (06-11). */
/** True when `el` is inside an open dialog (a modal, sheet or the search palette), whose keyboard must not be taken. */
export function focusInDialog(el: Pick<Element, "closest"> | null | undefined): boolean {
  return !!el?.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
}

/** A newly opened chat may finish loading while the member is already using Agent list controls. */
export function keepComposerFocus(el: Pick<Element, "closest"> | null | undefined) {
  return focusInDialog(el) || !!el?.closest('[data-agent-list-column],[data-testid="right-dock"]');
}

export function rankMention(c: MentionCandidate, q: string): number {
  const handle = c.handle.toLowerCase();
  const name = c.displayName.toLowerCase();
  let score = 0;
  if (!q) score = 1;
  else if (handle.startsWith(q)) score = 4;
  else if (name.startsWith(q)) score = 3;
  else if (name.split(/\s+/).some((w) => w.startsWith(q))) score = 2;
  else if (handle.includes(q) || name.includes(q)) score = 1;
  if (score === 0) return 0;
  return score * 10 + (c.inChannel ? 2 : 0) + (c.kind === "agent" ? 1 : 0);
}

/** Unit ranking (07.17 PD-19): handle prefix, then name prefix, then any word, then anywhere; 0 = no match. */
export function rankUnitMention(u: UnitMentionCandidate, q: string): number {
  const handle = u.handle.toLowerCase();
  const name = u.name.toLowerCase();
  if (!q) return 10;
  if (handle.startsWith(q)) return 40;
  if (name.startsWith(q)) return 30;
  if (name.split(/\s+/).some((w) => w.startsWith(q))) return 20;
  return handle.includes(q) || name.includes(q) ? 10 : 0;
}

/** At most this many teams in the list, so people stay in reach; more only when fewer people match. */
const MAX_UNIT_SUGGESTIONS = 3;

/**
 * The autocomplete rows for `@q`: people and bots by `rankMention`, `@channel` / `@here` where allowed (first when
 * typed, last on a bare `@`), then the "Teams" group (07.17 PD-19) when `unitMentions` is given (channels and their
 * threads only). At most MAX_SUGGESTIONS rows.
 */
export function buildMentionSuggestions(
  q: string,
  candidates: readonly MentionCandidate[],
  specialMentions?: readonly SpecialMention[],
  unitMentions?: readonly UnitMentionCandidate[],
): Suggestion[] {
  const specials = (specialMentions ?? []).filter((s) => s.handle.startsWith(q));
  const units = (unitMentions ?? [])
    .map((u) => ({ u, s: rankUnitMention(u, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.u.name.localeCompare(b.u.name));
  const rankedPeople = candidates
    .map((c) => ({ c, s: rankMention(c, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.c.displayName.localeCompare(b.c.displayName));
  const free = MAX_SUGGESTIONS - specials.length;
  const people = rankedPeople
    .slice(0, free - Math.min(units.length, MAX_UNIT_SUGGESTIONS))
    .map((x): Suggestion => ({ type: "member", c: x.c }));
  const teams = units.slice(0, free - people.length).map((x): Suggestion => ({ type: "unit", u: x.u }));
  const special = specials.map((s): Suggestion => ({ type: "special", s }));
  // Typed "@c…" / "@h…": the broadcast first; a bare "@": people first, the broadcasts after them; teams last.
  return q ? [...special, ...people, ...teams] : [...people, ...special, ...teams];
}

/**
 * How many people the units `body` names can reach at most (handles as the API parses them, 07.17 D-18; code review
 * WR-09): the sum of their reaches, a unit inside another named unit counted once, capped at what one message
 * notifies (`TEAM_MENTION_LIMITS.recipientsPerMessage`). An upper bound: the server notifies only readers of the
 * conversation, each person once. 0 when none.
 */
export function teamReachOf(body: string, unitMentions: readonly UnitMentionCandidate[] | undefined): number {
  return Math.min(
    TEAM_MENTION_LIMITS.recipientsPerMessage,
    namedTeams(body, unitMentions).reduce((n, u) => n + u.reach, 0),
  );
}

/** The units `body` names, in mention order, without those inside another named unit. */
function namedTeams(
  body: string,
  unitMentions: readonly UnitMentionCandidate[] | undefined,
): UnitMentionCandidate[] {
  if (!unitMentions?.length) return [];
  const byHandle = new Map(unitMentions.map((u) => [u.handle, u]));
  const named: UnitMentionCandidate[] = [];
  for (const h of extractMentionHandles(body)) {
    const u = byHandle.get(h);
    if (u && !named.includes(u)) named.push(u);
  }
  const ids = new Set(named.map((u) => u.id));
  return named.filter((u) => !(u.path ?? []).some((id) => id !== u.id && ids.has(id)));
}

/** `@a`, `@a and @b`, `@a, @b and @c`. */
const handleList = (units: readonly UnitMentionCandidate[]): string => {
  const hs = units.map((u) => `@${u.handle}`);
  return hs.length <= 1 ? (hs[0] ?? "") : `${hs.slice(0, -1).join(", ")} and ${hs.at(-1)}`;
};

export interface MentionConfirmation {
  kind: "all" | "team";
  title: string;
  description: string;
}

/**
 * What to ask before sending `body`, or null to send at once: `@channel` / `@here` where allowed above
 * MENTION_ALL_WARN_AT members (unchanged), else a team whose reach is above TEAM_MENTION_LIMITS.confirmAbove
 * (07.17 D-18). One dialog when both apply: the broadcast's, as it reaches everyone.
 */
export function mentionConfirmation(
  body: string,
  opts: {
    specialMentions?: readonly SpecialMention[] | undefined;
    memberCount?: number | undefined;
    unitMentions?: readonly UnitMentionCandidate[] | undefined;
  },
): MentionConfirmation | null {
  const all = mentionAllOf(body);
  const members = opts.memberCount ?? 0;
  if (opts.specialMentions?.length && members > MENTION_ALL_WARN_AT && all) {
    return {
      kind: "all",
      title: `Notify ${members} people?`,
      description:
        all === "here"
          ? `@here notifies everyone in this channel who is online now, out of ${members} members.`
          : `@channel notifies all ${members} members of this channel, wherever they are.`,
    };
  }
  const teams = namedTeams(body, opts.unitMentions);
  const reach = teamReachOf(body, opts.unitMentions);
  if (teams.length === 0 || reach <= TEAM_MENTION_LIMITS.confirmAbove) return null;
  return {
    kind: "team",
    title: `Notify up to ${reach} people?`,
    description: `${handleList(teams)} ${teams.length === 1 ? "reaches" : "reach"} up to ${reach} people. Only those who can read this channel are notified.`,
  };
}

/** "Team · 6" / "Department · 24": the unit's kind and how many people a mention of it reaches. */
export const unitMentionMeta = (u: UnitMentionCandidate) =>
  `${u.kind === "department" ? "Department" : "Team"} · ${u.reach}`;

/**
 * Message composer: autosizing textarea, Enter to send / Shift+Enter for a newline, `@` autocomplete over
 * channel members and org bots (bots outside the channel are added when mentioned) plus `@channel` / `@here` where
 * allowed, a confirmation before notifying more than MENTION_ALL_WARN_AT members, throttled typing signal.
 * With a `conversationId` and storage enabled (CHAT-12, P-10), files attach through the paperclip (or a drop on the
 * pane, through `apiRef.addFiles`); they upload at once, show progress in the tray, and a message can be sent with
 * text, files or both once every upload finished.
 */
export function Composer({
  quoteDraft,
  placeholder,
  candidates,
  onSend,
  onTyping,
  disabled,
  autoFocus,
  footer,
  apiRef,
  testId = "composer",
  mentions = true,
  privateAgent = false,
  specialMentions,
  memberCount,
  conversationId,
  attachments = true,
  mode,
  steerKey = null,
  onSteerKey,
  controls,
  contextTray,
  quick,
  errorId,
  queueAnchor,
  unitMentions,
  commands,
  feedbackChoices,
  senderId,
  voiceLead,
}: {
  /** The onboarding stage's voice-first answer area (35-25, D-19). No other composer passes it. */
  voiceLead?: ComposerVoiceLead;
  feedbackChoices?: readonly FeedbackChoice[];
  senderId?: string;
  quoteDraft?: QuoteDraft | undefined;
  placeholder: string;
  candidates: MentionCandidate[];
  /** `attachmentIds` are the verified uploads (in tray order); `files` their DTOs, for the optimistic row. */
  onSend: (body: string, attachmentIds: string[], files: Attachment[], learningInput: LearningInput) => void;
  onTyping?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  footer?: ReactNode;
  apiRef?: RefObject<ComposerApi | null>;
  testId?: string;
  /** false hides the @ button (e.g. a direct chat with a bot, where nobody else can be mentioned). */
  mentions?: boolean;
  privateAgent?: boolean;
  /** `@channel` / `@here` in the autocomplete (only when the caller may use them). */
  specialMentions?: SpecialMention[];
  /** Members of the conversation: above MENTION_ALL_WARN_AT, `@channel` / `@here` asks for confirmation. */
  memberCount?: number;
  /** Where files are uploaded; without it the composer is text-only. */
  conversationId?: string;
  /** false hides the paperclip even when storage is on (e.g. a DM with a bot, which reads text only). */
  attachments?: boolean;
  mode?: ComposerMode;
  steerKey?: SteerKey;
  onSteerKey?: (
    body: string,
    attachmentIds: string[],
    files: Attachment[],
    learningInput: LearningInput,
  ) => void;
  controls?: ReactNode;
  contextTray?: ReactNode;
  quick?: "browser" | "desktop";
  errorId?: string | undefined;
  queueAnchor?: RefObject<HTMLButtonElement | null>;
  /**
   * Teams and departments offered in a "Teams" group (07.17 PD-19). Channels and their threads only: DMs, group DMs
   * and AI chats leave it unset. The API resolves and notifies; the composer only suggests and confirms.
   */
  unitMentions?: UnitMentionCandidate[];
  /**
   * The slash commands (07.26 D-11, D-35; 07.27 D-31, D-32): the owner's chats with a personal agent and bot DMs set
   * it. `/profile` is sent as the person's message; `/import` calls `onImport` and sends nothing; a skill inserts
   * `/name `; `/compact` calls `onCompact` and clears the draft. Without it nothing changes.
   */
  commands?: ComposerCommands;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const [value, setValue] = useState("");
  const growth = useGrowthInput(
    `${senderId ?? ""}/${conversationId ?? ""}`,
    quoteDraft ? undefined : feedbackChoices,
  );
  const exclude = growth.exclude;
  const [warned, setWarned] = useState(false);
  const safe = (body: string) => {
    if (!hasChatSecret(body)) return true;
    setWarned(true);
    setQuery(null);
    ref.current?.focus({ preventScroll: true });
    return false;
  };
  const [dispatch] = useState(dispatchOnce);
  // All paths into commit, including Enter, Queue and mention confirmation,
  // share a latch until React has committed the new draft state.
  useLayoutEffect(() => dispatch.reset());
  const [query, setQuery] = useState<{ q: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  const lastTyping = useRef(0);
  /** Caret to restore right after the next value commit (set synchronously, never in a later frame). */
  const pendingCaret = useRef<{ pos: number; detect: boolean } | null>(null);

  const [confirming, setConfirming] = useState<string | null>(null);
  const confirmation = confirming
    ? mentionConfirmation(confirming, { specialMentions, memberCount, unitMentions })
    : null;
  // The dialog keeps its last text while it animates out.
  const lastConfirmation = useRef<MentionConfirmation | null>(null);
  if (confirmation) lastConfirmation.current = confirmation;
  const shownConfirmation = confirmation ?? lastConfirmation.current;
  const team = shownConfirmation?.kind === "team";

  const filesConfig = useAttachmentsConfig();
  const canAttach = !!conversationId && attachments && !disabled && filesConfig.data?.enabled === true;
  const queue = useAttachmentQueue(conversationId ?? "", canAttach ? filesConfig.data : null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pickAttachment = useRef<HTMLButtonElement>(null);

  // The slash menu (07.26): its rows for the draft, and the active row and dismissal of the draft they were set on, so
  // both reset whenever the draft changes (typing, dictation, a send).
  const slashMatches = useMemo(() => composerSlashMatches(value, commands), [commands, value]);
  const slashCtx = useMemo(() => (commands ? composerSlashContext(commands) : null), [commands]);
  // The host asks for the conversation's skills the first time a slash word is typed (07.27 D-31), never before.
  const onMenuOpen = useRef(commands?.onMenuOpen);
  onMenuOpen.current = commands?.onMenuOpen;
  useEffect(() => {
    if (opensSlashMenu(value)) onMenuOpen.current?.();
  }, [value]);
  const [slash, setSlash] = useSlashState(value);
  const slashActive = slash.active < slashMatches.length ? slash.active : 0;
  const slashDismissed = slash.dismissed;
  const slashOpen = slashMatches.length > 0 && !slashDismissed;

  const suggestions = useMemo<Suggestion[]>(
    () =>
      query ? buildMentionSuggestions(query.q.toLowerCase(), candidates, specialMentions, unitMentions) : [],
    [query, candidates, specialMentions, unitMentions],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the highlighted option when the query text changes
  useEffect(() => setActive(0), [query?.q]);

  // Autosize.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the value changes
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
    const caret = pendingCaret.current;
    if (caret) {
      pendingCaret.current = null;
      el.focus();
      el.setSelectionRange(caret.pos, caret.pos);
      if (caret.detect) detect(el.value, caret.pos);
    }
  }, [value]);

  useEffect(() => {
    if (!autoFocus || disabled) return;
    // Never take the keyboard from an open dialog: the search palette opened while the channel was still loading
    // kept losing the rest of the query to the composer behind it.
    if (keepComposerFocus(document.activeElement)) return;
    ref.current?.focus({ preventScroll: true });
  }, [autoFocus, disabled]);

  const detect = useCallback((text: string, caret: number) => {
    const m = TOKEN_BEFORE_CARET.exec(text.slice(0, caret));
    setQuery(m ? { q: m[2] ?? "", start: caret - (m[2]?.length ?? 0) - 1 } : null);
  }, []);

  // 07.13.1.1.5 D-06: dictated text lands at the caret like typed text (a dictated @name opens the same suggestions).
  const dictation = useDictation({
    textareaRef: ref,
    value,
    onValueChange: (next, caret) => {
      exclude();
      setValue(next);
      detect(next, caret);
    },
    disabled: !!disabled,
  });

  // 35-25 (D-19): the voice lead's one rule; without `voiceLead` none of this changes anything.
  const voiceOn = dictation.available && !dictation.disabled;
  const [editing, setEditing] = useState(false);
  const leadShown =
    !!voiceLead &&
    voiceLeadShown({ active: voiceLead.active, dictation, draft: value, files: queue.items.length, editing });
  const fieldPlaceholder = voiceLead && voiceOn ? voiceLead.placeholder : placeholder;
  const leadRef = useRef<HTMLDivElement>(null);

  const pick = (x: Suggestion) => {
    const el = ref.current;
    if (!el || !query) return;
    const caret = el.selectionStart ?? value.length;
    const before = value.slice(0, query.start);
    const after = value.slice(caret);
    const insert = `@${handleOf(x)} `;
    const next = `${before}${insert}${after.startsWith(" ") ? after.slice(1) : after}`;
    pendingCaret.current = { pos: before.length + insert.length, detect: false };
    exclude();
    setValue(next);
    setQuery(null);
  };

  const commit = (body: string, submit = onSend) => {
    if (!safe(body) || !dispatch.claim()) return;
    try {
      setWarned(false);
      submit(
        body,
        queue.readyIds,
        queue.ready,
        growth.chat(queue.readyIds.length > 0 || body.startsWith("/") || !senderId),
      );
      growth.reset();
    } catch (error) {
      dispatch.reset();
      throw error;
    }
    queue.reset();
    setValue("");
    setQuery(null);
    lastTyping.current = 0;
    // A sent answer: the voice lead may lead the next question again (35-25).
    if (voiceLead) setEditing(false);
  };

  const send = () => {
    const body = value.trim();
    if (!canSend || !safe(body)) return;
    // Pitfall 6: notifying a whole channel is confirmed above MENTION_ALL_WARN_AT members (like Slack); a team
    // reaching more than TEAM_MENTION_LIMITS.confirmAbove people is confirmed too (07.17 D-18).
    if (mentionConfirmation(body, { specialMentions, memberCount, unitMentions })) {
      setQuery(null);
      setConfirming(body);
      return;
    }
    commit(body);
  };

  /**
   * Pasted files (a screenshot, an image copied from a page, files copied in the file manager) join the tray. The
   * text of the paste still goes into the message, except a bare file name the system adds next to the file.
   */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0) return;
    if (!canAttach) {
      const refusal = conversationId && attachments && !disabled ? attachRefusal(filesConfig.data) : null;
      if (refusal) toast.error(refusal);
      return;
    }
    const text = e.clipboardData.getData("text/plain").trim();
    if (hasChatSecret(text)) {
      setWarned(true);
      return;
    }
    if (!text || files.some((f) => f.name === text)) e.preventDefault();
    addFiles(files);
  };

  /**
   * Runs a slash row: the profile command is sent like any draft (D-11), the import command navigates (U-13), a skill
   * fills the draft with `/name `, keeps the caret after it and closes the menu (U-21), `/compact` asks for the compaction and clears the
   * draft (D-32), a disabled row does nothing.
   */
  const runSlash = (result: SlashKeyResult) => {
    if (!result.handled) return;
    const next = slashStateAfter(result, value);
    if (next) setSlash(next);
    if ("send" in result) {
      if (disabled || queue.busy || queue.blocked) return;
      commit(result.send);
    } else if ("insert" in result) {
      pendingCaret.current = { pos: result.insert.length, detect: false };
      exclude();
      setValue(result.insert);
      setQuery(null);
    } else if ("compact" in result) {
      commands?.onCompact?.();
      growth.reset();
      setValue("");
      setQuery(null);
    } else if ("navigate" in result) {
      commands?.onImport?.();
      growth.reset();
      setValue("");
      setQuery(null);
    }
  };

  const pickSlash = (index: number) => {
    const match = slashMatches[index];
    if (!match) return;
    runSlash(slashResultOf(match));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (slashOpen) {
      const result = slashKeyResult({
        key: e.key,
        draft: value,
        active: slashActive,
        dismissed: slashDismissed,
        ...(slashCtx ? { ctx: slashCtx } : {}),
      });
      if (result.handled) {
        e.preventDefault();
        runSlash(result);
        return;
      }
    }
    if (query && suggestions.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setActive((i) => (i + d + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const c = suggestions[active];
        if (c) pick(c);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setQuery(null);
        return;
      }
    }
    if (e.key === "Escape" && quoteDraft) {
      e.preventDefault();
      e.stopPropagation();
      quoteDraft.remove();
      return;
    }
    const action = composerKeyAction(e, { steer: !!onSteerKey });
    if (action === "submit" || action === "steer") {
      e.preventDefault();
      if (action === "steer" && onSteerKey && canSend) commit(value.trim(), onSteerKey);
      else send();
    }
  };

  const insertAt = () => {
    const el = ref.current;
    if (!el) return;
    const caret = el.selectionStart ?? value.length;
    const needsSpace = caret > 0 && !/\s$/.test(value.slice(0, caret));
    const next = `${value.slice(0, caret)}${needsSpace ? " " : ""}@${value.slice(caret)}`;
    const pos = caret + (needsSpace ? 2 : 1);
    pendingCaret.current = { pos, detect: true };
    exclude();
    setValue(next);
  };

  const addFiles = (files: File[]) => {
    if (!canAttach || files.length === 0) return;
    if (!safe(value)) return;
    exclude();
    queue.add(files);
    ref.current?.focus({ preventScroll: true });
  };

  const addServerAttachment = (attachment: Attachment) => {
    if (!canAttach) return;
    exclude();
    queue.addReady?.(attachment);
    ref.current?.focus({ preventScroll: true });
  };

  const focus = () =>
    leadShown
      ? focusComposerTarget(leadRef.current, ref.current)
      : ref.current?.focus({ preventScroll: true });

  if (apiRef)
    apiRef.current = {
      insertMention: insertAt,
      addFiles,
      addServerAttachment,
      focus,
      restoreDraft(text) {
        setValue((draft) => (draft ? `${draft}\n${text}` : text));
        // With the voice lead showing, the field is shown by this very draft: focus it once it is.
        if (leadShown) requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
        else focus();
      },
    };

  // Send to a chat (07.25-12, D-22): a copy left for this conversation joins the tray once attachments are on. It runs
  // after the queue's reset on a conversation change, so the copy survives the navigation that brought the person here.
  const revision = useEmailRevision(({ pending }) =>
    pending && pending.viewer === senderId && pending.conversationId === conversationId ? pending : null,
  );
  const handoffs = useHandoffCount(conversationId);
  const addReady = queue.addReady;
  // Phase 34 (W2): text another page left for this viewer's composer here ("Create with Alter"). It goes into the box
  // with the caret at the end and is never sent; the person presses Send.
  const prefill = useComposerPrefill(({ pending }) =>
    pending && senderId && pending.viewer === senderId && pending.conversationId === conversationId
      ? pending
      : null,
  );
  useEffect(() => {
    if (!prefill) return;
    takePrefill(prefill);
    setValue((draft) => withPrefill(draft, prefill.text));
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [prefill]);
  useEffect(() => {
    if (!canAttach || !conversationId || handoffs === 0 || !addReady) return;
    const taken = takeHandoff(conversationId);
    if (taken.length) exclude();
    for (const attachment of taken) addReady(attachment);
    if (taken.length > 0) ref.current?.focus({ preventScroll: true });
  }, [canAttach, conversationId, handoffs, addReady, exclude]);

  // Text, files or both; never while a file is still uploading or one failed (it must be removed or retried).
  const canSend =
    (!quoteDraft || quoteDraft.preview?.state === "available") &&
    (value.trim().length > 0 || queue.readyIds.length > 0) &&
    !disabled &&
    !queue.busy &&
    !queue.blocked;

  return (
    <div className="relative">
      {revision ? (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border bg-background px-3 py-2 text-sm">
          <span className="mr-auto">Revised email ready</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => discardRevision(revision)}>
            Discard
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || !!value || !!quoteDraft || queue.readyIds.length > 0}
            onClick={() => {
              exclude();
              setValue(revision.text);
              discardRevision(revision);
              focus();
            }}
          >
            Insert draft
          </Button>
        </div>
      ) : null}
      {warned && hasChatSecret(value) ? (
        <ChatSecretWarning
          onEdit={() => {
            setWarned(false);
            focus();
          }}
          onRemove={() => {
            setValue(removeChatSecrets(value));
            setWarned(false);
            setQuery(null);
            focus();
          }}
        />
      ) : null}
      {quoteDraft ? (
        quoteDraft.preview ? (
          <QuotePreview quote={quoteDraft.preview} href={quoteDraft.href} onRemove={quoteDraft.remove} />
        ) : (
          <div
            role="status"
            className="flex min-h-11 items-center justify-between gap-2 px-2 text-muted-foreground text-sm"
          >
            Loading original message…
            <button type="button" className="min-h-11 underline" onClick={quoteDraft.remove}>
              Remove quote
            </button>
          </div>
        )
      ) : null}
      {slashOpen ? (
        <SlashCommandMenu
          id={SLASH_MENU_ID}
          matches={slashMatches}
          active={slashActive}
          onHover={(i) => setSlash({ draft: value, active: i, dismissed: false })}
          onPick={pickSlash}
        />
      ) : query && suggestions.length > 0 ? (
        <MentionSuggestions suggestions={suggestions} active={active} onHover={setActive} onPick={pick} />
      ) : null}

      <div
        className={cn(
          "rounded-xl border bg-background p-1.5 pl-3 shadow-xs transition-[border-color,box-shadow] dark:bg-input/20",
          "focus-within:border-ring/60 focus-within:ring-[3px] focus-within:ring-ring/15",
          privateAgent &&
            !quick &&
            "rounded-[22px] border-foreground/12 bg-card p-2 pl-4 shadow-(--shadow-composer) focus-within:border-primary/55 focus-within:ring-primary/10 dark:bg-card motion-reduce:transition-none",
          disabled && "opacity-60",
        )}
      >
        {contextTray}
        {!disabled && !value.trimStart().startsWith("/") ? <FeedbackSelector {...growth.selector} /> : null}
        <DictationBar dictation={dictation} className="px-0 pt-1 pb-1.5" />
        {canAttach ? (
          <AttachmentTray queue={queue} onRemoved={() => pickAttachment.current?.focus()} />
        ) : null}
        {leadShown && voiceLead ? (
          <div ref={leadRef} data-testid="composer-voice-lead">
            {voiceLead.render(dictation)}
          </div>
        ) : null}
        <div
          // Only with a voice lead: every other composer's markup stays exactly as it was.
          data-testid={voiceLead ? "composer-field-row" : undefined}
          hidden={leadShown || undefined}
          className={cn(
            "flex items-end gap-1.5",
            controls && "@container flex-wrap justify-end",
            privateAgent && !quick && "items-center",
          )}
        >
          <textarea
            ref={ref}
            data-testid={testId}
            rows={1}
            value={value}
            disabled={disabled}
            placeholder={fieldPlaceholder}
            aria-label={fieldPlaceholder}
            aria-describedby={errorId ?? (privateAgent && mode && !quick ? hintId : undefined)}
            // The mention pattern (UI-SPEC § 3): the field keeps the focus and names the open menu and its active row.
            {...slashFieldAria(slashOpen ? slashRowKey(slashMatches[slashActive]) : null)}
            {...growth.fields}
            onChange={(e) => {
              if (voiceLead && !editing) setEditing(true);
              growth.change(e.nativeEvent);
              setValue(e.target.value);
              detect(e.target.value, e.target.selectionStart ?? e.target.value.length);
              const now = Date.now();
              if (onTyping && e.target.value && now - lastTyping.current > 3000) {
                lastTyping.current = now;
                onTyping();
              }
            }}
            onSelect={(e) => detect(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
            onBlur={(e) => {
              const field = e.currentTarget;
              setTimeout(() => {
                setQuery(null);
                // Blur closes the slash menu like the mention list; typing opens it again.
                const next = slashStateOnBlur(field, document.activeElement === field);
                if (commands && next) setSlash(next);
              }, 120);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            className={cn(
              controls ? "w-full basis-full" : "flex-1",
              quick ? "max-h-16" : "max-h-[var(--chat-editor,15rem)] max-lg:min-h-11 max-lg:text-base",
              "scrollbar-thin min-h-8 min-w-0 resize-none overflow-x-hidden text-ellipsis bg-transparent py-1.5 text-[14.5px] leading-[1.45] outline-none placeholder:truncate placeholder:text-muted-foreground/70 disabled:cursor-not-allowed",
              privateAgent && !quick && "text-[15px] max-md:text-base placeholder:text-muted-foreground",
            )}
          />
          {controls ? (
            <div
              className={cn(
                "mr-auto flex min-w-0 max-w-full flex-1 flex-wrap items-center gap-1",
                privateAgent ? "@container/controls -ml-1 flex-nowrap" : "max-sm:basis-full",
              )}
              data-testid="chat-controls"
            >
              {controls}
            </div>
          ) : null}
          <DictationButton dictation={dictation} className={ICON_BUTTON} iconClassName="size-4" />
          {canAttach ? (
            <>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                tabIndex={-1}
                data-testid="attach-file"
                onChange={(e) => {
                  addFiles(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                aria-label="Attach files"
                title="Attach files"
                ref={pickAttachment}
                data-testid="attach-button"
                onClick={() => fileInput.current?.click()}
                // Phones: a 44 px target whose extra height overlaps the composer's padding, so the row keeps its height.
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:-my-1.5 max-lg:size-11 motion-reduce:transition-none"
              >
                <Paperclip className="size-4" />
              </button>
            </>
          ) : null}
          {mentions ? (
            <button
              type="button"
              aria-label="Mention someone"
              onClick={insertAt}
              disabled={disabled}
              // Phones: a 44 px target, like the paperclip, whose extra height overlaps the composer's padding.
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-50 max-lg:-my-1.5 max-lg:size-11 motion-reduce:transition-none"
            >
              <AtSign className="size-4" />
            </button>
          ) : null}
          {mode === "queue" ? (
            <Button
              type="button"
              ref={queueAnchor}
              aria-label="Add to queue"
              data-testid="composer-queue"
              title="Runs after the current answer · Enter"
              onClick={send}
              disabled={!canSend}
              className={cn(
                "h-8 shrink-0 gap-1.5 rounded-lg px-2.5 disabled:bg-muted disabled:text-muted-foreground max-lg:h-11",
                privateAgent && !quick && "rounded-full @max-[23rem]:size-11 @max-[23rem]:px-0",
              )}
            >
              <ListPlus className="size-4" />
              <span className={privateAgent && !quick ? "@max-[23rem]:sr-only" : undefined}>Queue</span>
            </Button>
          ) : (
            <button
              type="button"
              aria-label="Send message"
              data-testid={`${testId}-send`}
              onClick={send}
              disabled={!canSend}
              // Phones: a 44 px target around the same 32 px filled square, so the square never grows into the padding.
              className="group inline-flex size-8 shrink-0 items-center justify-center rounded-lg outline-none max-lg:-my-1.5 max-lg:size-11 motion-reduce:transition-none"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex size-8 items-center justify-center rounded-lg transition-[background-color,color,opacity] group-focus-visible:ring-[3px] group-focus-visible:ring-ring/40",
                  privateAgent && !quick && "rounded-full",
                  canSend
                    ? "bg-primary text-primary-foreground group-hover:bg-primary/90"
                    : privateAgent && !quick
                      ? "bg-primary/10 text-primary"
                      : "bg-muted text-muted-foreground",
                )}
              >
                <ArrowUp className="size-4" strokeWidth={2.4} />
              </span>
            </button>
          )}
        </div>
      </div>
      {mode ? (
        <p
          id={hintId}
          data-testid="composer-hint"
          data-mode={mode}
          className={cn(
            "mt-1.5 px-1 text-[11px] text-muted-foreground",
            !quick && "hidden md:block",
            privateAgent && !quick && (mode === "send" || !canSend) && "sr-only",
          )}
        >
          {composerHint(
            mode,
            steerKey,
            typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform),
          )}
          {quick === "desktop" && mode === "send" ? " · Esc to hide" : null}
        </p>
      ) : null}
      {footer}

      <Dialog open={confirming !== null} onOpenChange={(o) => !o && setConfirming(null)}>
        <DialogContent data-testid={team ? "team-mention-confirm" : "mention-all-confirm"}>
          <DialogHeader>
            <DialogTitle>{shownConfirmation?.title}</DialogTitle>
            <DialogDescription>{shownConfirmation?.description}</DialogDescription>
          </DialogHeader>
          <blockquote className="line-clamp-4 whitespace-pre-wrap break-words rounded-lg border bg-muted/40 px-3.5 py-2.5 text-[14px] text-foreground/90">
            {confirming}
          </blockquote>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirming(null)}
              data-testid={team ? "team-mention-cancel" : "mention-all-cancel"}
            >
              Cancel
            </Button>
            <Button
              data-testid={team ? "team-mention-send" : "mention-all-send"}
              onClick={() => {
                const body = confirming;
                setConfirming(null);
                if (body && body === value.trim() && canSend) commit(body);
                else if (body) safe(value.trim());
              }}
            >
              {team ? <Users /> : <Megaphone />}
              {team ? "Send" : "Send and notify"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The autocomplete listbox above the composer: people and bots, the broadcasts, then the "Teams" group. */
export function MentionSuggestions({
  suggestions,
  active,
  onHover,
  onPick,
}: {
  suggestions: Suggestion[];
  active: number;
  onHover: (index: number) => void;
  onPick: (x: Suggestion) => void;
}) {
  const firstUnit = suggestions.findIndex((x) => x.type === "unit");
  return (
    <div
      role="listbox"
      aria-label="Mention suggestions"
      data-testid="mention-suggestions"
      className="absolute inset-x-0 bottom-full z-30 mb-2 overflow-hidden rounded-xl border bg-popover p-1 text-popover-foreground shadow-xl shadow-black/5 dark:shadow-black/40"
    >
      {firstUnit !== 0 ? <SuggestionsHeading>Mention someone</SuggestionsHeading> : null}
      {suggestions.map((x, i) =>
        x.type === "special" ? (
          <button
            key={keyOf(x)}
            type="button"
            role="option"
            aria-selected={i === active}
            data-testid="mention-option-special"
            data-handle={x.s.handle}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => onHover(i)}
            onClick={() => onPick(x)}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none max-md:min-h-11",
              i === active ? "bg-accent text-accent-foreground" : "",
            )}
          >
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-amber-400/20 text-amber-700 dark:text-amber-300">
              <Megaphone className="size-3.5" />
            </span>
            <span className="shrink-0 font-medium">@{x.s.handle}</span>
            <span className="min-w-0 truncate text-muted-foreground text-xs">{x.s.description}</span>
          </button>
        ) : x.type === "unit" ? (
          <Fragment key={keyOf(x)}>
            {i === firstUnit ? (
              <SuggestionsHeading className={i > 0 ? "mt-1 border-t pt-2" : undefined}>
                Teams
              </SuggestionsHeading>
            ) : null}
            <UnitOption u={x.u} active={i === active} onHover={() => onHover(i)} onPick={() => onPick(x)} />
          </Fragment>
        ) : (
          <MemberOption
            key={keyOf(x)}
            c={x.c}
            active={i === active}
            onHover={() => onHover(i)}
            onPick={() => onPick(x)}
          />
        ),
      )}
    </div>
  );
}

function SuggestionsHeading({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p
      className={cn(
        "px-2.5 pt-1.5 pb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wider",
        className,
      )}
    >
      {children}
    </p>
  );
}

/** A team or department row (07.17 PD-19): round muted icon, name, muted `@handle`, kind · reach on the right. */
function UnitOption({
  u,
  active,
  onHover,
  onPick,
}: {
  u: UnitMentionCandidate;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  const Icon = u.kind === "department" ? Building2 : Users;
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      data-testid="mention-option-unit"
      data-handle={u.handle}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onHover}
      onClick={onPick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none max-md:min-h-11",
        active ? "bg-accent text-accent-foreground" : "",
      )}
    >
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 truncate font-medium">{u.name}</span>
      <span className="min-w-14 shrink-[3] truncate text-muted-foreground text-xs">@{u.handle}</span>
      <span
        className="ml-auto shrink-0 pl-1 text-[11px] text-muted-foreground tabular-nums"
        title={`Reaches ${u.reach} ${u.reach === 1 ? "person" : "people"}`}
      >
        {unitMentionMeta(u)}
      </span>
    </button>
  );
}

function MemberOption({
  c,
  active,
  onHover,
  onPick,
}: {
  c: MentionCandidate;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      data-testid="mention-option"
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onHover}
      onClick={onPick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none max-md:min-h-11",
        active ? "bg-accent text-accent-foreground" : "",
      )}
    >
      <PrincipalAvatar
        kind={c.kind}
        name={c.displayName}
        avatarUrl={c.avatarUrl}
        seed={c.id}
        className="size-6 text-[10px]"
      />
      <span className="truncate font-medium">{c.displayName}</span>
      {c.kind === "agent" ? <BotBadge /> : null}
      <span className="truncate text-muted-foreground text-xs">@{c.handle}</span>
      {!c.inChannel ? (
        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
          {c.kind === "agent" ? "Joins when mentioned" : "Not in channel"}
        </span>
      ) : null}
    </button>
  );
}

export function ComposerHint() {
  return (
    <p className="mt-1.5 hidden px-1 text-[11px] text-muted-foreground md:block">
      <kbd className="font-sans font-medium">Enter</kbd> to send ·{" "}
      <kbd className="font-sans font-medium">Shift + Enter</kbd> for a new line ·{" "}
      <kbd className="font-sans font-medium">@</kbd> to mention people or bots
    </p>
  );
}
