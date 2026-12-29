import {
  AgentChannelMemoryList,
  AgentChannelMemoryListResponse,
  AgentChannelMemoryPropose,
  AgentChannelMemoryProposeResponse,
  AgentChannelMemoryRead,
  AgentChannelMemoryReadResponse,
  AgentChannelMemoryWrite,
  AgentChannelMemoryWriteResponse,
  BUILTIN_TOOLS,
  FLAT_KINDS,
  isDirectKind,
  isPrivateBotChat,
  MAX_TOOL_CALLS_PER_TURN,
  MEMORY_ROOT_FILE,
  type MemoryFileMeta,
  type MemoryScope,
  type MemoryToolRefusal,
  MemoryToolScope,
  memoryPathKey,
  PROFILE_FILE_NAME,
  parseMemoryPath,
} from "@ocw/contracts";
import { agentTurns, conversationMembers, conversations, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { consentScope } from "../approval";
import { currentTurnTools } from "../bot-capabilities";
import { createConversationAccess } from "../chat";
import {
  type CreateMemoryProposalInput,
  type MemoryActor,
  type MemoryAudience,
  type MemoryService,
  type ToolScope,
  withPersonalOwner,
} from "../memory";
import { AuthzDeniedError, type PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import { noTrigger } from "./cards";
import { taintReturnTurns } from "./claim";
import { chargeParent, lockToolTask, overSharedBudget } from "./private-budget";

/**
 * The Agent Channel memory routes (07.2-11; MEM-04, MEM-07, D-02, D-08, C-01, ADR-0023): `POST
 * /agent-channel/v1/memory/{list,read,write,propose}`, the API behind the plugin's `ocw_memory_list|read|write|propose`
 * (07.2-07). The body names the delivered turn (`eventId`) and the agent; the human the agent acts for is ALWAYS the
 * stored turn's (`agent_turns.user_id`), never a field (the bodies are strict: an extra `userId` is a 400).
 *
 * Every call, in one transaction:
 *   1. the turn: this agent's delivery (RLS keeps it to the cell's organization) whose human still reads the turn's
 *      conversation; otherwise 403 `no_trigger` (the rule of every agent post, PR #25), audited and committed first.
 *      A turn a person stopped (07.23 D-09) is no longer live: the same 403, audited `turn_stopped`, and every
 *      statement that counts the call re-checks it, so a Stop racing the call is never missed;
 *   2. the tool on that turn (`not_in_turn`) and still offered now (`memory_off`); `list` and `read` then count one
 *      call against the turn's cap (`cap_reached`): the route is the authority, whether or not the cell asked
 *      `/tool-calls` first (that gate only checks the cap for these tools, WINDOWS 148). `write` and `propose` count
 *      their call further on (after their own checks);
 *   3. the decision as the agent for that human (agent ∩ human, the resolver) and the audience rule: every reader of the
 *      conversation may read what the agent reads (`audience_too_wide`). Personal-like memory (the person's private
 *      scope with this bot, a personal bot's notebook) is used only in the owner's one-person DM (ADR-0023 decision 4).
 *      What the human may not read reads as `not_found` (never revealed). Aliases are decided before their scope is
 *      created, so a refused call never creates one.
 * Refusals answer 200 `{refused}` (the model reads the reason) and are audited `memory.agent_refused` with ids only.
 * Writes go only to the agent's own scopes, never after untrusted content (`tainted`), within the turn's tool cap; every
 * other change is a proposal a person approves (07.2-09). Audit rows never carry a path or content.
 *
 * 07.26 (D-17, D-56): reading a file that holds outside content (an assistant import) taints the turn in the same
 * transaction and says so (`outsideContent`); no write or proposal ever targets the root `PROFILE.md`, which only the
 * profile card the person confirms writes (`profile_card_only`, before any scope work).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const cellRoute = { config: { authz: "cell" as const } };

type Route = "list" | "read" | "write" | "propose";

const TOOL: Record<Route, string> = {
  list: BUILTIN_TOOLS.memoryList,
  read: BUILTIN_TOOLS.memoryRead,
  write: BUILTIN_TOOLS.memoryWrite,
  propose: BUILTIN_TOOLS.memoryPropose,
};

/** The turn columns these routes act on. */
interface MemoryTurn {
  eventId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  conversationKind: string;
}

type Refused = { refused: MemoryToolRefusal };
const NO_TRIGGER = Symbol("no_trigger");

/** Whether a person stopped the turn (07.23 D-09), from a fresh read after a counting statement matched nothing. */
async function stoppedNow(tx: Tx, eventId: string): Promise<boolean> {
  const [row] = await tx
    .select({ stoppedAt: agentTurns.stoppedAt })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId));
  return row?.stoppedAt != null;
}

/**
 * The conversations a memory call's turn is read in (a thread through its channel): channels and every flat kind
 * (`FLAT_KINDS`: DMs, group DMs, AI chats and, 07.23 D-02, agent chats).
 */
const MEMORY_TURN_KINDS = ["channel", ...FLAT_KINDS] as const;

/**
 * `ocw_memory_write` names a scope id too: the plugin refuses ids locally, but a model that names a shared scope must
 * hear `own_scope_only` (the fake API's answer), not a 400. Otherwise the contract's strict body.
 */
const MemoryWriteBody = AgentChannelMemoryWrite.extend({ scope: MemoryToolScope });

const PROFILE_KEY = memoryPathKey(PROFILE_FILE_NAME);
/** 07.26 (D-56): the root `PROFILE.md` (any casing); `notes/PROFILE.md` is an ordinary file. */
function isProfileRoot(path: string): boolean {
  const parsed = parseMemoryPath(path);
  return parsed.ok && memoryPathKey(parsed.path) === PROFILE_KEY;
}

// ---------------------------------------------------------------- who reads the turn's conversation

/** The human members of a conversation. */
async function humansOf(tx: Tx, conversationId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.memberKind, "user")),
    );
  return rows.map((r) => r.id).sort();
}

/** The conversation a turn's readers are judged by: a thread conversation is its parent channel's. */
async function judgedConversation(tx: Tx, conversationId: string) {
  const [conv] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      visibility: conversations.visibility,
      parentConversationId: conversations.parentConversationId,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (conv?.kind !== "thread" || !conv.parentConversationId) return conv ?? null;
  const [parent] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      visibility: conversations.visibility,
      parentConversationId: conversations.parentConversationId,
    })
    .from(conversations)
    .where(eq(conversations.id, conv.parentConversationId))
    .limit(1);
  return parent ?? null;
}

/**
 * Who reads what an agent says in a turn's conversation (the audience rule, D-08, Pitfall 5): a direct conversation
 * (`isDirectKind`: a DM, a group DM or, 07.23 D-02, an agent chat) or a private channel → its human members; a public
 * channel → anyone (unbounded); an AI chat → its readers, unbounded once a unit or the organization holds a grant
 * (`audienceOf`, 06-10); a thread → its channel; anything else → unbounded (fail closed: only organization-wide memory
 * nobody is denied).
 */
export async function conversationAudience(
  tx: Tx,
  turn: { conversationId: string },
): Promise<{ userIds: string[]; unbounded: boolean }> {
  const conv = await judgedConversation(tx, turn.conversationId);
  if (!conv) return { userIds: [], unbounded: true };
  if (conv.kind === "ai_chat") return audienceOf(tx, conv.id);
  if (isDirectKind(conv.kind)) return { userIds: await humansOf(tx, conv.id), unbounded: false };
  if (conv.kind === "channel") {
    return conv.visibility === "private"
      ? { userIds: await humansOf(tx, conv.id), unbounded: false }
      : { userIds: [], unbounded: true };
  }
  return { userIds: [], unbounded: true };
}

/**
 * A private bot chat (`isPrivateBotChat`: a `dm` or, 07.23 D-02, an agent chat, so the agent's personal memory is shared
 * by all its owner's chats) whose one and only human member is `userId`: the only place personal-like memory is used by
 * an agent. A group DM, a channel or an AI chat never is.
 */
export async function isOneHumanDm(tx: Tx, conversationId: string, userId: string): Promise<boolean> {
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conv || !isPrivateBotChat(conv.kind)) return false;
  const humans = await humansOf(tx, conversationId);
  return humans.length === 1 && humans[0] === userId;
}

// ---------------------------------------------------------------- domain errors → refusals

/** A memory service error as the refusal the model reads; null = not a domain error (it propagates). */
function refusalOf(err: unknown): MemoryToolRefusal | null {
  // The resolver's precondition refuses an agent writing anything but its own personal-like scope.
  if (err instanceof AuthzDeniedError) {
    return err.denial.reason === "agent_shared_write" ? "own_scope_only" : "denied";
  }
  if (!(err instanceof HttpError)) return null;
  switch (err.code) {
    case "memory_version_conflict":
    case "memory_path_exists":
      return "version_conflict";
    case "memory_index_changed":
    case "memory_not_found":
      return "not_found";
    case "memory_path_invalid":
    case "memory_root_file":
      return "path_invalid";
    case "memory_scope_full":
      return "scope_full";
    case "memory_file_too_large":
      return "too_large";
    case "secret_detected":
      return "secret_detected";
    // 07.26 (D-56): the service's backstop for a write that reaches the root PROFILE.md.
    case "profile_card_only":
      return "profile_card_only";
    default:
      return null;
  }
}

// ---------------------------------------------------------------- routes

export function registerMemoryFileRoutes(
  app: App,
  ctx: { core: Core; perms: PermissionService; memory: MemoryService },
): void {
  const { core, perms, memory } = ctx;
  const access = createConversationAccess(core);

  async function auditRefusal(
    tx: Tx,
    cell: CellPrincipal,
    p: { route: Route; reason: string; eventId: string; turn: MemoryTurn | null },
  ): Promise<void> {
    const { turn } = p;
    await core.audit.record(tx, {
      action: "memory.agent_refused",
      resourceType: "agent",
      resourceId: turn?.agentId ?? null,
      result: "denied",
      actorKind: turn ? "agent" : "system",
      actorId: turn?.agentId ?? null,
      agentId: turn?.agentId ?? null,
      userId: turn?.userId ?? null,
      clientKind: "agent",
      sessionId: `cell:${cell.credentialId}`,
      metadata: {
        route: p.route,
        reason: p.reason,
        eventId: p.eventId,
        conversationId: turn?.conversationId ?? null,
      },
    });
  }

  /** The human of the turn still reads its conversation (a thread is read through its channel). */
  async function humanReads(tx: Tx, turn: MemoryTurn): Promise<boolean> {
    const conv = await judgedConversation(tx, turn.conversationId);
    if (!conv) return false;
    return access.isReadable(tx, turn.userId, conv.id, { kinds: MEMORY_TURN_KINDS });
  }

  /** Steps 1 and 2 of every call (see the module comment). */
  async function gate(
    tx: Tx,
    cell: CellPrincipal,
    route: Route,
    body: { eventId: string; agentId: string },
  ): Promise<{ turn: MemoryTurn } | Refused | typeof NO_TRIGGER> {
    await lockToolTask(tx, body.eventId);
    const [row] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, body.eventId));
    const turn: MemoryTurn | null =
      row && row.agentId === body.agentId
        ? {
            eventId: row.eventId,
            agentId: row.agentId,
            userId: row.userId,
            conversationId: row.conversationId,
            conversationKind: row.conversationKind,
          }
        : null;
    if (!turn || !row || !(await humanReads(tx, turn))) {
      await auditRefusal(tx, cell, { route, reason: "no_trigger", eventId: body.eventId, turn });
      return NO_TRIGGER;
    }
    if (row.stoppedAt) return stoppedTurn(tx, cell, route, body.eventId, turn);
    const refuse = async (reason: MemoryToolRefusal): Promise<Refused> => {
      await auditRefusal(tx, cell, { route, reason, eventId: body.eventId, turn });
      return { refused: reason };
    };
    const parent = row.privateKind ? await core.guardPrivateTurn?.(tx, row, TOOL[route]) : null;
    if (row.privateKind && (!parent || cell.privateTurn?.eventId !== turn.eventId)) return NO_TRIGGER;
    if (!row.tools.includes(TOOL[route])) return refuse("not_in_turn");
    const now = await currentTurnTools(
      tx,
      perms,
      { agentId: turn.agentId, humanUserId: turn.userId, conversationKind: turn.conversationKind },
      core.env,
    );
    if (!now.tools.includes(TOOL[route])) return refuse("memory_off");
    if (route === "list" || route === "read") {
      // One call against the turn's cap, in one conditional statement (race-free like the gate's).
      if (parent && overSharedBudget(parent, { ordinary: true })) return refuse("cap_reached");
      const counted = await tx
        .update(agentTurns)
        .set({ toolCalls: sql`${agentTurns.toolCalls} + 1` })
        .where(
          and(
            eq(agentTurns.eventId, turn.eventId),
            isNull(agentTurns.stoppedAt),
            lt(agentTurns.toolCalls, MAX_TOOL_CALLS_PER_TURN),
          ),
        )
        .returning({ eventId: agentTurns.eventId });
      if (counted.length === 0) {
        if (await stoppedNow(tx, turn.eventId)) return stoppedTurn(tx, cell, route, body.eventId, turn);
        return refuse("cap_reached");
      }
      if (parent) await chargeParent(tx, parent, { ordinary: true });
    }
    return { turn };
  }

  /** 07.23 (D-09): a stopped turn answers like an unknown one (403 `no_trigger`), audited `turn_stopped`. */
  async function stoppedTurn(
    tx: Tx,
    cell: CellPrincipal,
    route: Route,
    eventId: string,
    turn: MemoryTurn,
  ): Promise<typeof NO_TRIGGER> {
    await auditRefusal(tx, cell, { route, reason: "turn_stopped", eventId, turn });
    return NO_TRIGGER;
  }

  /** Runs the gate, then `act` for the turn, in one transaction; `no_trigger` is thrown once that commits. */
  async function onTurn<T>(
    cell: CellPrincipal,
    route: Route,
    body: { eventId: string; agentId: string },
    act: (
      tx: Tx,
      turn: MemoryTurn,
      refuse: (r: MemoryToolRefusal) => Promise<Refused>,
      stopped: () => Promise<typeof NO_TRIGGER>,
    ) => Promise<T | Refused | typeof NO_TRIGGER>,
    userId: string | null = cell.privateTurn?.userId ?? null,
  ): Promise<T | Refused> {
    const out = await core.db.withTenant({ organizationId: cell.organizationId, userId }, async (tx) => {
      const g = await gate(tx, cell, route, body);
      if (g === NO_TRIGGER || "refused" in g) return g;
      const refuse = async (reason: MemoryToolRefusal): Promise<Refused> => {
        await auditRefusal(tx, cell, { route, reason, eventId: body.eventId, turn: g.turn });
        return { refused: reason };
      };
      return act(tx, g.turn, refuse, () => stoppedTurn(tx, cell, route, body.eventId, g.turn));
    });
    if (out === NO_TRIGGER) throw noTrigger();
    return out;
  }

  /** What one turn decides with: the actor, the one-person-DM flag and the (lazily computed) audience. */
  function lensOf(tx: Tx, turn: MemoryTurn) {
    const actor: MemoryActor = { kind: "agent", agentId: turn.agentId, onBehalfOfUserId: turn.userId };
    let dm: Promise<boolean> | null = null;
    let audience: Promise<MemoryAudience> | null = null;
    const oneHumanDm = () => {
      dm ??= isOneHumanDm(tx, turn.conversationId, turn.userId);
      return dm;
    };
    const readers = () => {
      audience ??= oneHumanDm().then((only) =>
        only ? { userIds: [turn.userId], unbounded: false } : conversationAudience(tx, turn),
      );
      return audience;
    };
    /**
     * May the agent read (scope, path) for this turn? `not_found` for anything the human may not read (never
     * revealed), `audience_too_wide` when a reader may not, or personal-like memory outside the one-person DM.
     */
    const readable = async (scope: ToolScope, path?: string): Promise<MemoryToolRefusal | null> => {
      const v = await memory.decideAgentRead(tx, {
        agentId: turn.agentId,
        onBehalfOfUserId: turn.userId,
        audience: await readers(),
        scope,
        ...(path === undefined ? {} : { path }),
      });
      if (!v.allowed) return v.reason === "denied" ? "not_found" : "audience_too_wide";
      if (scope.personalLike && !(await oneHumanDm())) return "audience_too_wide";
      return null;
    };
    const resolve = (scope: string) =>
      memory.resolveToolScope(tx, { agentId: turn.agentId, onBehalfOfUserId: turn.userId, scope });
    const ensure = (scope: ToolScope) => memory.ensureToolScope(tx, turn.userId, scope);
    return { actor, oneHumanDm, readers, readable, resolve, ensure };
  }

  const auditOk = (
    tx: Tx,
    cell: CellPrincipal,
    turn: MemoryTurn,
    action: string,
    metadata: Record<string, unknown>,
  ) =>
    core.audit.record(tx, {
      action,
      resourceType: "agent",
      resourceId: turn.agentId,
      actorKind: "agent",
      actorId: turn.agentId,
      agentId: turn.agentId,
      userId: turn.userId,
      clientKind: "agent",
      sessionId: `cell:${cell.credentialId}`,
      metadata: { ...metadata, eventId: turn.eventId, conversationId: turn.conversationId },
    });

  // ---- list: no scope = the scopes the agent may use here; a scope = the files every reader may read
  app.post(
    "/memory/list",
    {
      ...cellRoute,
      schema: {
        tags,
        security: bearer,
        body: AgentChannelMemoryList,
        response: { 200: AgentChannelMemoryListResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const body = req.body;
      return onTurn(cell, "list", body, async (tx, turn, refuse) => {
        const lens = lensOf(tx, turn);
        if (body.scope === undefined) {
          // The private scope exists from the first one-person DM (decided before it is created).
          if (await lens.oneHumanDm()) {
            const own = await lens.resolve("personal");
            if (own && !own.id && (await lens.readable(own)) === null) await lens.ensure(own);
          }
          const candidates = await withPersonalOwner(tx, turn.userId, () =>
            memory.listScopes(tx, turn.userId),
          );
          const scopes: MemoryScope[] = [];
          for (const c of candidates) {
            const ref = await lens.resolve(c.id);
            if (!ref?.id || (await lens.readable(ref)) !== null) continue;
            scopes.push(await memory.scopeView(tx, lens.actor, ref.id));
          }
          await auditOk(tx, cell, turn, "memory.agent_listed", { scopeId: null, count: scopes.length });
          return { scopes };
        }
        const ref = await lens.resolve(body.scope);
        if (!ref) return refuse("not_found");
        const no = await lens.readable(ref);
        if (no) return refuse(no);
        const scopeId = await lens.ensure(ref);
        const all = await memory.listReadableFiles(tx, lens.actor, scopeId, body.folder);
        const files: MemoryFileMeta[] = [];
        for (const f of all) {
          if ((await lens.readable({ ...ref, id: scopeId }, f.path)) === null) files.push(f);
        }
        await auditOk(tx, cell, turn, "memory.agent_listed", { scopeId, count: files.length });
        return { files };
      });
    },
  );

  // ---- read one file
  app.post(
    "/memory/read",
    {
      ...cellRoute,
      schema: {
        tags,
        security: bearer,
        body: AgentChannelMemoryRead,
        response: { 200: AgentChannelMemoryReadResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const body = req.body;
      return onTurn(cell, "read", body, async (tx, turn, refuse) => {
        const lens = lensOf(tx, turn);
        const ref = await lens.resolve(body.scope);
        if (!ref) return refuse("not_found");
        const indexPath = /(?:^|\/)index\.md$/iu.test(body.path);
        const no = await lens.readable(ref, body.path);
        if (no) return refuse(indexPath ? "not_found" : no);
        const scopeId = await lens.ensure(ref);
        const taint = async () => {
          await tx.update(agentTurns).set({ tainted: true }).where(eq(agentTurns.eventId, turn.eventId));
          await taintReturnTurns(tx, turn.eventId);
        };
        try {
          // A physical file wins. Only a missing index or an explicit index request generates a page.
          const file =
            body.view === "index"
              ? null
              : await memory.readFile(tx, lens.actor, { scopeId, path: body.path }).catch((err: unknown) => {
                  if (indexPath && refusalOf(err) === "not_found") return null;
                  throw err;
                });
          if (!file) {
            const folder = body.path.slice(0, body.path.lastIndexOf("/") + 1);
            const { index, outsideContent } = await memory.projectMemoryIndex(
              tx,
              lens.actor,
              scopeId,
              { folder, cursor: body.cursor },
              await lens.readers(),
            );
            if (outsideContent) await taint();
            await auditOk(tx, cell, turn, "memory.agent_listed", {
              scopeId,
              count: index.entries.length,
              outsideContent,
            });
            return { index, ...(outsideContent ? { outsideContent: true as const } : {}) };
          }
          const outsideContent = file.outsideContent === true;
          if (outsideContent) await taint();
          const references =
            memoryPathKey(file.path) === memoryPathKey(MEMORY_ROOT_FILE)
              ? await memory.rootReferences(tx, lens.actor, scopeId, file.id, await lens.readers())
              : [];
          await auditOk(tx, cell, turn, "memory.agent_read", {
            scopeId,
            scopeKind: ref.kind,
            fileId: file.id,
            version: file.version,
            outsideContent,
          });
          return {
            file: {
              path: file.path,
              version: file.version,
              content: file.content,
              outsideContent,
              ...(references.length ? { references } : {}),
              ...(file.overflow ? { overflow: true } : {}),
            },
          };
        } catch (err) {
          const reason = refusalOf(err);
          if (reason) return refuse(reason === "denied" ? "not_found" : reason);
          throw err;
        }
      });
    },
  );

  // ---- write: the agent's own scopes only (the person's private memory here, a personal bot's notebook)
  app.post(
    "/memory/write",
    {
      ...cellRoute,
      schema: {
        tags,
        security: bearer,
        body: MemoryWriteBody,
        response: { 200: AgentChannelMemoryWriteResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const body = req.body;
      return onTurn(cell, "write", body, async (tx, turn, refuse, stopped) => {
        // D-56: before any scope is resolved or created, and before the call counts.
        if (isProfileRoot(body.path)) return refuse("profile_card_only");
        const lens = lensOf(tx, turn);
        const ref = await lens.resolve(body.scope);
        const agent = ref?.facts.agent?.id ?? null;
        if (!ref) return refuse("own_scope_only");
        const own =
          ref.personalLike &&
          agent === turn.agentId &&
          (ref.kind === "agent" || (ref.kind === "personal" && ref.facts.ownerUserId === turn.userId));
        if (!own) return refuse("own_scope_only");
        if (!(await lens.oneHumanDm())) return refuse("dm_only");

        // Count the call and check the taint in one statement (the `saveMemory` rule): a web call authorised
        // concurrently on the same turn lands either before (refused) or after this write.
        const counted = await tx
          .update(agentTurns)
          .set({ toolCalls: sql`${agentTurns.toolCalls} + 1` })
          .where(
            and(
              eq(agentTurns.eventId, turn.eventId),
              // 07.23 (D-09): a Stop that committed since the gate's read is seen here.
              isNull(agentTurns.stoppedAt),
              eq(agentTurns.tainted, false),
              // 07.16 D-20 (PD-15): after a Work Zone session read the turn writes no memory (the claim's rule).
              eq(agentTurns.sessionOutputRead, false),
              lt(agentTurns.toolCalls, MAX_TOOL_CALLS_PER_TURN),
            ),
          )
          .returning({ eventId: agentTurns.eventId });
        if (counted.length === 0) {
          const [after] = await tx
            .select({
              tainted: agentTurns.tainted,
              sessionOutputRead: agentTurns.sessionOutputRead,
              stoppedAt: agentTurns.stoppedAt,
            })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId));
          if (after?.stoppedAt) return stopped();
          return refuse(after?.tainted || after?.sessionOutputRead ? "tainted" : "cap_reached");
        }

        const scopeId = await lens.ensure(ref);
        try {
          // A savepoint: a refused write leaves the counted call and the refusal's audit row in place.
          return await withSavepoint(
            tx,
            async (sp): Promise<{ fileId: string; version: number } | Refused> => {
              if (body.mode === "append") {
                return memory.appendToFile(sp, lens.actor, { scopeId, path: body.path, text: body.content });
              }
              let current: { id: string; version: number } | null = null;
              try {
                current = await memory.readFile(sp, lens.actor, { scopeId, path: body.path });
              } catch (err) {
                if (!(err instanceof HttpError && err.code === "memory_not_found")) throw err;
              }
              if (!current) {
                // The version it read is gone: read again. Without a version, a new file.
                if (body.expectedVersion !== undefined) return { refused: "not_found" };
                const created = await memory.writeFile(sp, lens.actor, {
                  op: "create",
                  scopeId,
                  path: body.path,
                  content: body.content,
                });
                if (!created) throw new Error("memory create returned nothing");
                return { fileId: created.id, version: created.version };
              }
              if (body.expectedVersion === undefined) return { refused: "version_conflict" };
              const updated = await memory.writeFile(sp, lens.actor, {
                op: "update",
                fileId: current.id,
                content: body.content,
                expectedVersion: body.expectedVersion,
              });
              if (!updated) throw new Error("memory update returned nothing");
              return { fileId: updated.id, version: updated.version };
            },
            () => true,
          ).then(async (r) => ("refused" in r ? refuse(r.refused) : r));
        } catch (err) {
          const reason = refusalOf(err);
          if (reason) return refuse(reason);
          throw err;
        }
      });
    },
  );

  // ---- propose: a change a person approves and the server applies (07.2-09 decides, counts and audits it)
  app.post(
    "/memory/propose",
    {
      ...cellRoute,
      schema: {
        tags,
        security: bearer,
        body: AgentChannelMemoryPropose,
        response: { 200: AgentChannelMemoryProposeResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const body = req.body;
      const input: CreateMemoryProposalInput = {
        origin: { kind: "agent_turn", eventId: body.eventId, agentId: body.agentId },
        scope: body.scope,
        path: body.path,
        op: body.op,
        content: body.content,
        ...(body.baseVersion === undefined ? {} : { baseVersion: body.baseVersion }),
        ...(body.reason === undefined ? {} : { reason: body.reason }),
      };
      // D-56: the root PROFILE.md is never proposed (refused on the turn, with no scan, proposal or approval).
      if (isProfileRoot(body.path)) {
        return onTurn(cell, "propose", body, (_tx, _turn, refuse) => refuse("profile_card_only"));
      }
      // The detectors (Presidio up to its timeout) run first, with no transaction open (WINDOWS 145); the turn's
      // transaction then checks that what was scanned is still what it reads.
      const prescan = await memory.prescan(cell.organizationId, input);
      // ADR-0150: only a transaction opened as the person can hold a decision of theirs.
      const person = consentScope()
        ? await core.db.withTenant(
            { organizationId: cell.organizationId, userId: null },
            async (tx) =>
              (
                await tx
                  .select({ id: agentTurns.userId })
                  .from(agentTurns)
                  .where(eq(agentTurns.eventId, body.eventId))
              )[0]?.id,
          )
        : undefined;
      return onTurn(cell, "propose", body, (tx) => memory.propose(tx, input, prescan), person);
    },
  );
}
