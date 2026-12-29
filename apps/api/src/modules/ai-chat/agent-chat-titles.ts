import {
  AgentChannelChatTitle,
  type AgentChannelChatTitleResult,
  AgentChannelEventTypes,
  AgentChatEmojiKey,
  cellTopic,
  normalizeSessionTitle,
  ORIGIN_DEFAULT_EMOJI,
  SessionTitle,
  TITLE_TIMEOUT_MS,
} from "@ocw/contracts";
import { agentChats, agents, messages, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { cellNamesChats } from "../../lib/cell-caps";
import { derivedId } from "../../lib/derived-id";
import { HttpError } from "../../lib/errors";
import { announceAgentChat, convTopic, FIRST_CHAT_TITLE, heuristicChatTitle } from "../chat";
import {
  type ModelGateway,
  ModelUnavailableError,
  PlanTokenUnavailableError,
  type ResolvedModel,
} from "../model-gateway";
import { type BuildInput, buildModelMessages, type PersistedTurn } from "./build-model-messages";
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
 * ADR-0156 adds two things. When neither the owner nor the pool has a model, the chat's own agent is asked: one plain
 * completion inside OpenClaw on the model and sign-in the bot already answers with (`AgentChannelChatTitle`, no tools,
 * no session); its answer comes back on `POST /agent-channel/v1/chat-titles/:requestId/result`, is parsed here like any
 * other (`applyCellChatTitle`) and metered as the bot's own usage. And a title nobody could be asked for is owed, not
 * given up: `title_retry_at` says when the sweep asks again, `title_attempts` stops at `TITLE_MAX_ATTEMPTS` calls a
 * model was really given.
 *
 * Until a model answers (none usable, a failed or timed-out call, an answer that is no title) the chat has the rule's
 * title from the person's first message, keeps its emoji and is `auto` (never stuck in `pending`), and only a code and
 * ids are logged (P-10: provider errors carry the prompt). This is not the AI chat titler (`titles.ts`), which is bound to an `ai_generations` row.
 */

export type AgentChatTitleOutcome = "titled" | "asked" | "fallback" | "skipped";

/** Calls a model was given for one chat's title, whoever ran them. */
export const TITLE_MAX_ATTEMPTS = 3;
/** Nobody could be asked, or nobody answered yet: ask again after this. */
const TITLE_RETRY_MINUTES = 10;
/** How long a cell's answer is waited for: a pass asks for at most `TITLES_PER_PASS`, and each may take a minute. */
const CELL_ANSWER_MINUTES = 60;
const TITLES_PER_PASS = 10;
const TITLE_NS = "7f0b6a7e-0d5c-4b0b-9a53-2f6b1f8f3c11";

/** Still to be named by a model: a new chat, or one that got the rule's title meanwhile. */
const owed = () =>
  or(
    eq(agentChats.titleSource, "pending"),
    and(eq(agentChats.titleSource, "auto"), isNotNull(agentChats.titleRetryAt)),
  );
const nextTry = sql`now() + make_interval(mins => ${TITLE_RETRY_MINUTES})`;
/** The one open request to a cell for this chat: a stale or invented answer names another id. */
const cellRequestId = (conversationId: string, attempt: number) =>
  derivedId(TITLE_NS, conversationId, `cell:${attempt}`);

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
  | ({ kind: "fallback"; code: string } & Prompted)
  | ({ kind: "call"; resolved: ResolvedModel } & Prompted)
  | ({ kind: "pool"; code: string } & Prompted);

type Prompted = {
  build: TitleBuild;
  defaultEmoji: AgentChatEmojiKey;
  /** The rule's title from the same message: what the chat is called until a model answers. */
  ruleTitle: string;
  attempts: number;
};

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

/** Phase 1 (the owner's tenant transaction): a title still owed, the owner's first message, the owner's model. */
async function prepare(
  tx: Tx,
  gateway: ModelGateway,
  chat: { conversationId: string; ownerUserId: string },
): Promise<Prepared> {
  const [row] = await tx
    .select()
    .from(agentChats)
    .where(and(eq(agentChats.conversationId, chat.conversationId), owed()))
    .limit(1);
  if (!row) return { kind: "skip" };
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
  const ruleTitle = first ? heuristicChatTitle(first.body) : null;
  // Nothing the person wrote yet (the agent spoke first): stay pending for their first post. An `auto` title that is not
  // the rule's was given by a model before titles were owed; and `TITLE_MAX_ATTEMPTS` answers are enough.
  const settled =
    row.titleSource === "auto" &&
    (row.titleAttempts >= TITLE_MAX_ATTEMPTS || (row.title !== ruleTitle && row.title !== FIRST_CHAT_TITLE));
  if (!first || !ruleTitle || settled) {
    if (row.titleRetryAt)
      await tx
        .update(agentChats)
        .set({ titleRetryAt: null })
        .where(eq(agentChats.conversationId, chat.conversationId));
    return { kind: "skip" };
  }
  const build: TitleBuild = {
    purpose: "agent_chat_title",
    rows: [turn(first.id, "user", first.body)],
    viewer: { displayName: "", orgName: "", now: new Date() },
    chat: { instructions: "", usePersonalInstructions: false, humanMembers: 1 },
    personalInstructions: "",
    attachments: new Map(),
    maxContextTokens: 0,
  };
  const prompted: Prompted = {
    build,
    defaultEmoji: ORIGIN_DEFAULT_EMOJI[row.originKind] ?? "chat",
    ruleTitle,
    attempts: row.titleAttempts,
  };
  const model = await summaryModelFor(tx, gateway, chat.ownerUserId);
  // ADR-0114: no model of the owner's own → the organization's subscription pool (resolved after this transaction).
  if (!model) return { kind: "pool", code: "no_model", ...prompted };
  let resolved: ResolvedModel;
  try {
    resolved = await gateway.resolve(tx, model.ref, chat.ownerUserId);
  } catch (err) {
    if (ownerHasNoModel(err)) return { kind: "pool", code: codeOf(gateway, err), ...prompted };
    return { kind: "fallback", code: codeOf(gateway, err), ...prompted };
  }
  return { kind: "call", resolved, ...prompted };
}

/**
 * Takes the locks a person's post takes, in its order (the conversation's stream, then the owner's `user:` stream;
 * realtime `lockStreams`), before the chat row: the owner's next post updates the same row and appends to the same
 * streams in the same transaction, so any other order deadlocks with it.
 */
async function lockLikeAPost(core: Core, tx: Tx, conversationId: string, ownerUserId: string): Promise<void> {
  await core.realtime.lockStreams(tx, [convTopic(conversationId), `user:${ownerUserId}`]);
}

/**
 * The chat goes by the rule's title for now and a model's stays owed. `asked` = a model was given the call: it counts,
 * and after the last one nothing is owed. Null when a title won meanwhile.
 */
async function settleWithoutTitle(
  tx: Tx,
  chat: { conversationId: string; ruleTitle: string | null },
  asked: boolean,
): Promise<{ attempts: number } | null> {
  const [done] = await tx
    .update(agentChats)
    .set({
      titleSource: "auto",
      ...(chat.ruleTitle
        ? {
            title: sql`case when ${agentChats.title} = ${FIRST_CHAT_TITLE} then ${chat.ruleTitle} else ${agentChats.title} end`,
          }
        : {}),
      titleAttempts: sql`${agentChats.titleAttempts} + ${asked ? 1 : 0}::int`,
      titleRetryAt: asked
        ? sql`case when ${agentChats.titleAttempts} + 1 < ${TITLE_MAX_ATTEMPTS} then ${nextTry} end`
        : nextTry,
    })
    .where(and(eq(agentChats.conversationId, chat.conversationId), owed()))
    .returning({ attempts: agentChats.titleAttempts });
  return done ?? null;
}

/**
 * ADR-0156: asks the chat's own agent, when its cell is connected and can. The chat has the rule's title meanwhile; the
 * request is counted as it is sent, so a cell that never answers is asked at most `TITLE_MAX_ATTEMPTS` times.
 */
async function askCell(
  core: Core,
  chat: { organizationId: string; conversationId: string; ownerUserId: string; agentId: string },
  prompted: Prompted,
): Promise<boolean> {
  if (!(await cellNamesChats(core, chat.organizationId))) return false;
  const { instructions, messages: prompt } = buildModelMessages(prompted.build);
  const text = prompt[0]?.content;
  if (typeof text !== "string") return false;
  return core.db.withTenant({ organizationId: chat.organizationId, userId: chat.ownerUserId }, async (tx) => {
    const cell = cellTopic(chat.organizationId);
    await core.realtime.lockStreams(tx, [convTopic(chat.conversationId), `user:${chat.ownerUserId}`, cell]);
    const [bot] = await tx
      .select({ status: agents.status })
      .from(agents)
      .where(and(eq(agents.id, chat.agentId), isNull(agents.deletedAt)));
    if (bot?.status !== "ready") return false;
    const settled = await settleWithoutTitle(tx, { ...chat, ruleTitle: prompted.ruleTitle }, true);
    if (!settled) return false;
    // The cell names one chat at a time: a request behind others still has its time to be answered, the last one too.
    await tx
      .update(agentChats)
      .set({ titleRetryAt: sql`now() + make_interval(mins => ${CELL_ANSWER_MINUTES})` })
      .where(eq(agentChats.conversationId, chat.conversationId));
    await announceAgentChat(tx, { realtime: core.realtime }, chat.conversationId);
    await core.realtime.appendEvent(
      tx,
      cell,
      AgentChannelEventTypes.chatTitle,
      AgentChannelChatTitle.parse({
        requestId: cellRequestId(chat.conversationId, settled.attempts),
        conversationId: chat.conversationId,
        agentId: chat.agentId,
        instructions,
        prompt: text,
      }),
      { actorUserId: chat.ownerUserId },
    );
    return true;
  });
}

/**
 * The cell's answer (the route authenticated it; `organizationId` is the cell's). Null when it is not the open request
 * of that chat and bot. `record` meters what the bot's model used, whatever became of the title.
 */
export async function applyCellChatTitle(
  core: Core,
  organizationId: string,
  requestId: string,
  result: AgentChannelChatTitleResult,
  record: (tx: Tx, chat: { conversationId: string; agentId: string; ownerUserId: string }) => Promise<void>,
): Promise<"titled" | "kept" | null> {
  const { conversationId, agentId } = result;
  return core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [head] = await tx
      .select({ ownerUserId: agentChats.ownerUserId })
      .from(agentChats)
      .where(and(eq(agentChats.conversationId, conversationId), eq(agentChats.agentId, agentId)));
    if (!head) return null;
    await lockLikeAPost(core, tx, conversationId, head.ownerUserId);
    const [row] = await tx
      .select()
      .from(agentChats)
      .where(eq(agentChats.conversationId, conversationId))
      .for("update");
    if (!row || requestId !== cellRequestId(conversationId, row.titleAttempts)) return null;
    await record(tx, { conversationId, agentId, ownerUserId: row.ownerUserId });
    // Answered already, or named by the owner or the agent meanwhile.
    if (row.titleSource !== "auto" || row.titleRetryAt === null) return "kept";
    const parsed = result.text === null ? null : parseAgentChatTitle(result.text);
    if (parsed) {
      const emoji = ORIGIN_DEFAULT_EMOJI[row.originKind] ?? "chat";
      return (await storeTitle(tx, core, conversationId, parsed, emoji)) ? "titled" : "kept";
    }
    await tx
      .update(agentChats)
      .set({ titleRetryAt: row.titleAttempts >= TITLE_MAX_ATTEMPTS ? null : nextTry })
      .where(eq(agentChats.conversationId, conversationId));
    return "kept";
  });
}

/**
 * The one conditional update (D-04): a rename or an agent's title meanwhile is never replaced, and an emoji the owner
 * picked while the title was owed (it still differs from the origin default) is kept.
 */
async function storeTitle(
  tx: Tx,
  core: Core,
  conversationId: string,
  parsed: { emoji: AgentChatEmojiKey | null; title: string },
  defaultEmoji: AgentChatEmojiKey,
): Promise<boolean> {
  const [titled] = await tx
    .update(agentChats)
    .set({
      title: parsed.title,
      titleSource: "auto",
      titleRetryAt: null,
      emoji: sql`case when ${agentChats.emoji} = ${defaultEmoji} then ${parsed.emoji ?? defaultEmoji} else ${agentChats.emoji} end`,
    })
    .where(and(eq(agentChats.conversationId, conversationId), owed()))
    .returning({ conversationId: agentChats.conversationId });
  if (!titled) return false;
  await announceAgentChat(tx, { realtime: core.realtime }, conversationId);
  return true;
}

/**
 * Titles one person-started agent chat (D-04). Runs outside any transaction (a slow provider never holds a pooled
 * connection or a row lock) and never throws: the answer says what happened (`titled`, `asked` when the agent's cell was
 * asked, `fallback`, or `skipped` when nothing is owed, someone else's write won, or it has no chat row). `sweep` = the
 * tick asks again, long after any other run of the same call could still be going.
 */
export async function titleAgentChat(
  core: Core,
  gateway: ModelGateway,
  ids: { organizationId: string; conversationId: string },
  opts: { timeoutMs?: number; signal?: AbortSignal; sweep?: boolean } = {},
): Promise<AgentChatTitleOutcome> {
  const { organizationId, conversationId } = ids;
  let ownerUserId: string | null = null;
  let agentId: string | null = null;
  let ruleTitle: string | null = null;
  const fallback = async (
    code: string,
    { asked, pool }: { asked: boolean; pool?: string },
  ): Promise<AgentChatTitleOutcome> => {
    const line = { conversationId, agentId, code, ...(pool ? { pool } : {}) };
    // Asked again every few minutes until there is a model: worth one warning, not one per pass.
    if (opts.sweep) core.log.debug(line, "agent chat title still owed");
    else core.log.warn(line, "agent chat title fallback");
    const owner = ownerUserId;
    if (!owner) return "skipped";
    try {
      const changed = await core.db.withTenant({ organizationId, userId: owner }, async (tx) => {
        await lockLikeAPost(core, tx, conversationId, owner);
        const settled = await settleWithoutTitle(tx, { conversationId, ruleTitle }, asked);
        if (settled && !opts.sweep) await announceAgentChat(tx, { realtime: core.realtime }, conversationId);
        return settled !== null;
      });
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
        })
        .from(agentChats)
        .where(
          and(
            eq(agentChats.conversationId, conversationId),
            opts.sweep ? owed() : eq(agentChats.titleSource, "pending"),
          ),
        )
        .limit(1);
      return row ?? null;
    });
    if (!head) return "skipped";
    ownerUserId = head.ownerUserId;
    agentId = head.agentId;
    const owner = head.ownerUserId;
    const ctx = { organizationId, userId: owner };

    const prepared = await core.db.withTenant(ctx, (tx) =>
      prepare(tx, gateway, { conversationId, ownerUserId: owner }),
    );
    if (prepared.kind === "skip") return "skipped";
    ruleTitle = prepared.ruleTitle;
    if (prepared.kind === "fallback") return await fallback(prepared.code, { asked: false });
    let resolved: ResolvedModel;
    if (prepared.kind === "pool") {
      // Outside any transaction: the pool token's refresh takes its own lock and transactions.
      const pooled = await gateway.resolvePoolUtility(
        organizationId,
        opts.signal ? { signal: opts.signal } : {},
      );
      if (!pooled.ok) {
        const chat = { organizationId, conversationId, ownerUserId: owner, agentId: head.agentId };
        if (await askCell(core, chat, prepared)) return "asked";
        return await fallback(prepared.code, { asked: false, pool: pooled.code });
      }
      resolved = pooled.resolved;
    } else {
      resolved = prepared.resolved;
    }

    let out: Awaited<ReturnType<typeof runOneShot>>;
    try {
      out = await runOneShot(resolved, prepared.build, {
        billing: {
          ...ctx,
          core,
          producer: "agent_chat_title",
          // Each call given to a model is its own usage record; the first keeps the chat's id.
          executionKey:
            prepared.attempts === 0
              ? conversationId
              : derivedId(TITLE_NS, conversationId, `run:${prepared.attempts}`),
        },
        timeoutMs: opts.timeoutMs ?? core.env.OCW_AI_TITLE_TIMEOUT_MS ?? TITLE_TIMEOUT_MS,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      // Only the run that claimed this provider attempt may settle the pending title.
      // A competing run must leave it pending until the first response arrives.
      if (!opts.sweep && err instanceof HttpError && err.code === "already_dispatched") return "skipped";
      return await fallback(codeOf(gateway, err), { asked: true });
    }

    const parsed = parseAgentChatTitle(out.text);
    if (!parsed) return await fallback("title_refused", { asked: true });
    return await core.db.withTenant(ctx, async (tx) => {
      await lockLikeAPost(core, tx, conversationId, owner);
      if (!(await storeTitle(tx, core, conversationId, parsed, prepared.defaultEmoji))) return "skipped";
      return "titled";
    });
  } catch (err) {
    return await fallback(codeOf(gateway, err), { asked: false });
  }
}

export interface AgentChatTitler {
  /** Starts the title job of a pending chat its owner just posted in; one run per chat at a time; never throws. */
  schedule(organizationId: string, conversationId: string, opts?: { sweep?: boolean }): void;
  /** One pass over the titles still owed (the tick). */
  sweep(): Promise<void>;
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
    async sweep() {
      const due = await core.db.pool.query<{ organization_id: string; conversation_id: string }>(
        "select * from app.owed_agent_chat_titles($1)",
        [TITLES_PER_PASS],
      );
      for (const row of due.rows) {
        titler.schedule(row.organization_id, row.conversation_id, { sweep: true });
        await running.get(row.conversation_id);
      }
    },
    schedule(organizationId, conversationId, { sweep = false } = {}) {
      if (closing.signal.aborted || running.has(conversationId)) return;
      const job = titleAgentChat(
        core,
        deps.gateway,
        { organizationId, conversationId },
        { ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}), signal: closing.signal, sweep },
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
  core.jobs.schedule("agent_chat.title_sweep", "*/5 * * * *");
  core.jobs.work("agent_chat.title_sweep", () => titler.sweep());
  core.chatEvents.onAgentChatTitlePending(async (tx, e) => {
    tenantOf(tx).afterCommit(() => titler.schedule(e.organizationId, e.conversationId));
  });
  return titler;
}
