import {
  AgentChatEmojiKey,
  normalizeSessionTitle,
  ORIGIN_DEFAULT_EMOJI,
  SessionTitle,
  TITLE_TIMEOUT_MS,
} from "@ocw/contracts";
import { agentChats, messages, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { announceAgentChat, convTopic } from "../chat";
import {
  type ModelGateway,
  ModelUnavailableError,
  PlanTokenUnavailableError,
  type ResolvedModel,
} from "../model-gateway";
import type { BuildInput, PersistedTurn } from "./build-model-messages";
import { runOneShot } from "./one-shot";
import { summaryModelFor } from "./titles";

/**
 * Automatic titles and emoji of a person's chats with their personal agent (Phase 07.23, D-04, AGS-03; research Q5). A
 * chat a person starts has the first message's heuristic title and `title_source = 'pending'`; the agent's DM (its first
 * chat) is "First chat" and `pending` too. When the owner posts in a chat that is still pending (chat calls
 * `chatEvents.agentChatTitlePending` in the post's transaction), one job runs after the commit, outside any transaction
 * and without waiting for the agent's answer:
 *
 * - the model is the OWNER's (`summaryModelFor`: their default model moved to its small model, on their own
 *   credential; never another person's, never a string id — only model-gateway builds models); when the owner has no
 *   usable model at all (no organization key, no connected and usable ChatGPT plan), the organization's subscription
 *   account pool's small model (`gateway.resolvePoolUtility`, ADR-0114: chosen by the pool's strategy, at most one
 *   failover, recorded as `pool_chatgpt` with the owner as the actor);
 * - the prompt is built by `buildModelMessages({purpose: "agent_chat_title"})` from this chat's first person message
 *   only (cut to the title limit; never the agent's words, which may carry outside content) and sent through ai-chat's
 *   one-shot door (`runOneShot`): no tools, no retries, under `OCW_AI_TITLE_TIMEOUT_MS`;
 * - the answer `<emoji-key> <title>` is parsed against the closed emoji list and normalized/validated as an ADR-0014
 *   title (`normalizeSessionTitle`, `SessionTitle`); an unknown key gets the origin's default emoji;
 * - every call that answered is billed to the owner as one `agent_chat_title` usage record (subject = the chat's
 *   conversation; the table's unique (subject_id, kind) keeps it one per chat whatever races);
 * - the store is ONE conditional update (`… where title_source = 'pending'`), so the owner's rename (`user`) or an
 *   agent's title (`agent`) always wins, and an emoji the owner already picked is kept;
 * - the owner's other tabs and devices hear `agent_chat.updated` (ids only) on `user:<owner>`.
 *
 * No usable model (and no pool account), a failed or timed-out call, or an answer that is no title: the chat keeps its heuristic title and
 * its emoji and becomes `auto` (never stuck in `pending`), and only a code and ids are logged (P-10: provider errors
 * carry the prompt). This is not the AI chat titler (`titles.ts`), which is bound to an `ai_generations` row.
 */

export type AgentChatTitleOutcome = "titled" | "fallback" | "skipped";

const EMOJI_KEYS: ReadonlySet<string> = new Set(AgentChatEmojiKey.options);
/** Pictographs, flags, keycaps and their joiners: a glyph the model wrote is never stored, only keys are. */
const GLYPH_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u{FE0F}|\u{200D}|\u{20E3}/gu;
/** Quotes, stars and a trailing colon or dot around a key (`"rocket"`, `**rocket**`, `Money:`). */
const KEY_WRAP_LEAD_RE = /^[`"'*]+/u;
const KEY_WRAP_TRAIL_RE = /[`"'*:：.,]+$/u;
/** A first word longer than any key is no key (and bounds the trimming above). */
const KEY_MAX_CHARS = 24;

/**
 * The model's one line → `{ emoji, title }`: the first non-empty line, an emoji KEY of the closed list as its first word
 * (any case, quotes or a trailing colon tolerated; a glyph or a label such as `Title:` is no key → `emoji: null`), then
 * the title in the ADR-0014 shape (`normalizeSessionTitle`: 2-5 words, at most 32 characters; `SessionTitle`: no host
 * path or secret). Null when no valid title remains.
 */
export function parseAgentChatTitle(text: string): { emoji: AgentChatEmojiKey | null; title: string } | null {
  const line = text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  const space = line.search(/\s/u);
  const head = space < 0 ? line : line.slice(0, space);
  const key =
    head.length <= KEY_MAX_CHARS
      ? head.replace(KEY_WRAP_LEAD_RE, "").replace(KEY_WRAP_TRAIL_RE, "").toLowerCase()
      : "";
  const emoji = EMOJI_KEYS.has(key) ? (key as AgentChatEmojiKey) : null;
  const rest = emoji ? (space < 0 ? "" : line.slice(space + 1)) : line;
  const title = normalizeSessionTitle(rest.replace(GLYPH_RE, " "));
  if (title === null || !SessionTitle.safeParse(title).success) return null;
  return { emoji, title };
}

/** `{code}` of an error for the log line: never its message or body (they may carry the prompt). */
function codeOf(gateway: ModelGateway, err: unknown): string {
  if (err instanceof ModelUnavailableError) return `model_unavailable:${err.reason}`;
  if (err instanceof PlanTokenUnavailableError) return "usage_unavailable";
  if (err instanceof DOMException) return err.name === "TimeoutError" ? "model_timeout" : "model_aborted";
  try {
    return String(gateway.classify(err).code ?? "model_error");
  } catch {
    return "model_error";
  }
}

type TitleBuild = BuildInput & { purpose: "agent_chat_title" };

/**
 * Why a run fell back before any model call (the log code), or what it needs to call the model: the owner's own
 * (`call`), or the organization's pool (`pool`, ADR-0114) when the owner has none, with why (`code`).
 */
type Prepared =
  | { kind: "skip" }
  | { kind: "fallback"; code: string }
  | { kind: "call"; resolved: ResolvedModel; build: TitleBuild; defaultEmoji: AgentChatEmojiKey }
  | { kind: "pool"; code: string; build: TitleBuild; defaultEmoji: AgentChatEmojiKey };

/** The owner has no usable model of their own: no plan or key to resolve (not a failure of one they have). */
const ownerHasNoModel = (err: unknown) =>
  err instanceof ModelUnavailableError || err instanceof PlanTokenUnavailableError;

const turn = (id: string, role: PersistedTurn["role"], body: string): PersistedTurn => ({
  id,
  role,
  body,
  status: "sent",
  generationStatus: null,
  deleted: false,
});

/** Phase 1 (the owner's tenant transaction): still pending, the owner's first message, the owner's model. */
async function prepare(
  tx: Tx,
  gateway: ModelGateway,
  chat: { conversationId: string; ownerUserId: string },
): Promise<Prepared> {
  const [row] = await tx
    .select({ titleSource: agentChats.titleSource, originKind: agentChats.originKind })
    .from(agentChats)
    .where(eq(agentChats.conversationId, chat.conversationId))
    .limit(1);
  if (row?.titleSource !== "pending") return { kind: "skip" };
  // Only this chat's first top-level message by its owner (T-07.23-17-01): what the person wrote, nothing else.
  const [first] = await tx
    .select({ id: messages.id, body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, chat.conversationId),
        isNull(messages.threadId),
        isNull(messages.deletedAt),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, chat.ownerUserId),
      ),
    )
    .orderBy(asc(messages.seq))
    .limit(1);
  // Nothing the person wrote yet (the agent spoke first): stay pending for their first post.
  if (!first) return { kind: "skip" };
  const build: TitleBuild = {
    purpose: "agent_chat_title",
    rows: [turn(first.id, "user", first.body)],
    viewer: { displayName: "", orgName: "", now: new Date() },
    chat: { instructions: "", usePersonalInstructions: false, humanMembers: 1 },
    personalInstructions: "",
    attachments: new Map(),
    maxContextTokens: 0,
  };
  const defaultEmoji = ORIGIN_DEFAULT_EMOJI[row.originKind] ?? "chat";
  const model = await summaryModelFor(tx, gateway, chat.ownerUserId);
  // ADR-0114: no model of the owner's own → the organization's subscription pool (resolved after this transaction).
  if (!model) return { kind: "pool", code: "no_model", build, defaultEmoji };
  let resolved: ResolvedModel;
  try {
    resolved = await gateway.resolve(tx, model.ref, chat.ownerUserId);
  } catch (err) {
    if (ownerHasNoModel(err)) return { kind: "pool", code: codeOf(gateway, err), build, defaultEmoji };
    return { kind: "fallback", code: codeOf(gateway, err) };
  }
  return { kind: "call", resolved, build, defaultEmoji };
}

/**
 * Takes the locks a person's post takes, in its order (the conversation's stream, then the owner's `user:` stream;
 * realtime `lockStreams`), before the chat row: the owner's next post updates the same row and appends to the same
 * streams in the same transaction, so any other order deadlocks with it.
 */
async function lockLikeAPost(core: Core, tx: Tx, conversationId: string, ownerUserId: string): Promise<void> {
  await core.realtime.lockStreams(tx, [convTopic(conversationId), `user:${ownerUserId}`]);
}

/** The fallback store: still pending → `auto`, heuristic title and emoji kept; announced when it changed the row. */
async function settleWithoutTitle(
  core: Core,
  tx: Tx,
  conversationId: string,
  ownerUserId: string,
): Promise<boolean> {
  await lockLikeAPost(core, tx, conversationId, ownerUserId);
  const [done] = await tx
    .update(agentChats)
    .set({ titleSource: "auto" })
    .where(and(eq(agentChats.conversationId, conversationId), eq(agentChats.titleSource, "pending")))
    .returning({ conversationId: agentChats.conversationId });
  if (!done) return false;
  await announceAgentChat(tx, { realtime: core.realtime }, conversationId);
  return true;
}

/**
 * Titles one person-started agent chat (D-04). Runs outside any transaction (a slow provider never holds a pooled
 * connection or a row lock) and never throws: the answer says what happened (`titled`, `fallback`, or `skipped` when
 * the chat was no longer pending, someone else's write won, or it has no chat row).
 */
export async function titleAgentChat(
  core: Core,
  gateway: ModelGateway,
  ids: { organizationId: string; conversationId: string },
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AgentChatTitleOutcome> {
  const { organizationId, conversationId } = ids;
  let ownerUserId: string | null = null;
  let agentId: string | null = null;
  const fallback = async (code: string, pool?: string): Promise<AgentChatTitleOutcome> => {
    core.log.warn({ conversationId, agentId, code, ...(pool ? { pool } : {}) }, "agent chat title fallback");
    const owner = ownerUserId;
    if (!owner) return "skipped";
    try {
      const changed = await core.db.withTenant({ organizationId, userId: owner }, (tx) =>
        settleWithoutTitle(core, tx, conversationId, owner),
      );
      return changed ? "fallback" : "skipped";
    } catch (err) {
      core.log.warn(
        { conversationId, agentId, code: codeOf(gateway, err) },
        "agent chat title fallback failed",
      );
      return "skipped";
    }
  };

  try {
    // Whose chat: a user-less read (RLS still scopes it to the organization; the owner backstop admits it).
    const head = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const [row] = await tx
        .select({
          ownerUserId: agentChats.ownerUserId,
          agentId: agentChats.agentId,
          titleSource: agentChats.titleSource,
        })
        .from(agentChats)
        .where(eq(agentChats.conversationId, conversationId))
        .limit(1);
      return row ?? null;
    });
    if (head?.titleSource !== "pending") return "skipped";
    ownerUserId = head.ownerUserId;
    agentId = head.agentId;
    const owner = head.ownerUserId;
    const ctx = { organizationId, userId: owner };

    const prepared = await core.db.withTenant(ctx, (tx) =>
      prepare(tx, gateway, { conversationId, ownerUserId: owner }),
    );
    if (prepared.kind === "skip") return "skipped";
    if (prepared.kind === "fallback") return await fallback(prepared.code);
    let resolved: ResolvedModel;
    if (prepared.kind === "pool") {
      // Outside any transaction: the pool token's refresh takes its own lock and transactions.
      const pooled = await gateway.resolvePoolUtility(
        organizationId,
        opts.signal ? { signal: opts.signal } : {},
      );
      if (!pooled.ok) return await fallback(prepared.code, pooled.code);
      resolved = pooled.resolved;
    } else {
      resolved = prepared.resolved;
    }

    let out: Awaited<ReturnType<typeof runOneShot>>;
    try {
      out = await runOneShot(resolved, prepared.build, {
        billing: { ...ctx, core, producer: "agent_chat_title", executionKey: conversationId },
        timeoutMs: opts.timeoutMs ?? core.env.OCW_AI_TITLE_TIMEOUT_MS ?? TITLE_TIMEOUT_MS,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      // Only the run that claimed this provider attempt may settle the pending title.
      // A competing run must leave it pending until the first response arrives.
      if (err instanceof HttpError && err.code === "already_dispatched") return "skipped";
      return await fallback(codeOf(gateway, err));
    }

    const parsed = parseAgentChatTitle(out.text);
    if (!parsed) return await fallback("title_refused");
    const emoji = parsed.emoji ?? prepared.defaultEmoji;
    return await core.db.withTenant(ctx, async (tx) => {
      await lockLikeAPost(core, tx, conversationId, owner);
      // The one conditional update (D-04): a rename or an agent's title meanwhile is never replaced, and an emoji the
      // owner picked while the title was pending (it still differs from the origin default) is kept.
      const [titled] = await tx
        .update(agentChats)
        .set({
          title: parsed.title,
          titleSource: "auto",
          emoji: sql`case when ${agentChats.emoji} = ${prepared.defaultEmoji} then ${emoji} else ${agentChats.emoji} end`,
        })
        .where(and(eq(agentChats.conversationId, conversationId), eq(agentChats.titleSource, "pending")))
        .returning({ conversationId: agentChats.conversationId });
      if (!titled) return "skipped";
      await announceAgentChat(tx, { realtime: core.realtime }, conversationId);
      return "titled";
    });
  } catch (err) {
    return await fallback(codeOf(gateway, err));
  }
}

export interface AgentChatTitler {
  /** Starts the title job of a pending chat its owner just posted in; one run per chat at a time; never throws. */
  schedule(organizationId: string, conversationId: string): void;
  /** Resolves when every scheduled job finished (tests, shutdown). */
  idle(): Promise<void>;
  /** Aborts running calls and waits for them (module close). */
  close(): Promise<void>;
}

/**
 * The titler of agent chats, registered on `chatEvents.onAgentChatTitlePending`: the hook only schedules, after the
 * owner's post commits (a rolled-back post titles nothing); the job runs in its own transactions.
 */
export function registerAgentChatTitles(
  core: Core,
  deps: { gateway: ModelGateway; timeoutMs?: number },
): AgentChatTitler {
  const running = new Map<string, Promise<void>>();
  const closing = new AbortController();
  const titler: AgentChatTitler = {
    schedule(organizationId, conversationId) {
      if (closing.signal.aborted || running.has(conversationId)) return;
      const job = titleAgentChat(
        core,
        deps.gateway,
        { organizationId, conversationId },
        { ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}), signal: closing.signal },
      )
        .then(() => undefined)
        .finally(() => running.delete(conversationId));
      running.set(conversationId, job);
    },
    async idle() {
      while (running.size > 0) await Promise.allSettled([...running.values()]);
    },
    async close() {
      closing.abort();
      await this.idle();
    },
  };
  core.chatEvents.onAgentChatTitlePending(async (tx, e) => {
    tenantOf(tx).afterCommit(() => titler.schedule(e.organizationId, e.conversationId));
  });
  return titler;
}
