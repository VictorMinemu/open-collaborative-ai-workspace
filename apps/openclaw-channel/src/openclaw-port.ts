import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { type CellSnapshot, POOL_TOKEN_ENV_PREFIX, type PrivateEvent } from "./agent-channel-protocol.js";
import { type AgentDeleter, createAgentDeleter } from "./agent-delete.js";
import {
  MODEL_PATCH_FAILED_REPLY,
  type OpenClawPort,
  TerminalTurnError,
  TurnRanError,
  type TurnRun,
} from "./bridge.js";
import {
  applyCellAccountPool,
  type CellPoolDriver,
  createOpenClawPoolDriver,
  planCellAccountPool,
} from "./cell-account-pool.js";
import type { LlmComplete } from "./chat-titler.js";
import {
  CHANNEL_ID,
  escapeInlineDirective,
  type MappedMention,
  openClawAgentIdFor,
} from "./mention-mapper.js";
import {
  applyPlanToDraft,
  type MutableConfig,
  planReconcile,
  providerKeyEnvName,
  type ReconcilePlan,
} from "./reconciler.js";
import {
  applyTurnModel,
  createSessionModelPatcher,
  type SessionModel,
  type SessionModelPatcher,
  turnModelRef,
} from "./session-model.js";
import { steerIntoRun } from "./steer.js";
import { privateSessionKey } from "./subagent-lane.js";
import { type TaskTurnOutcome, type ToolGuard, toolGuard } from "./tool-guard.js";
import { withPrivateTurn } from "./turn-auth.js";

/**
 * OpenClaw tracks async work with AsyncLocalStorage scopes. Our account loop inherits the scope it was
 * started in; when OpenClaw drains that scope (e.g. around a config hot reload) every later turn would
 * run inside a CLOSED scope and fail with "Async work scope is closed". Run each turn from OpenClaw's
 * detached root context instead (the context-free root it initialises for exactly this), falling back
 * to a direct call on hosts that do not expose it.
 */
const DETACHED_KEY = Symbol.for("openclaw.detachedAsyncContext");
export function runDetached<T>(run: () => T): T {
  const detached = (globalThis as Record<symbol, unknown>)[DETACHED_KEY] as
    | { runInAsyncScope?: (fn: () => T) => T }
    | undefined;
  return typeof detached?.runInAsyncScope === "function" ? detached.runInAsyncScope(run) : run();
}

/**
 * Structural view of the parts of OpenClaw's `PluginRuntime` (2026.9.7) we use. Typed locally (see
 * openclaw-sdk.d.ts for why there is no `openclaw` devDependency).
 */
export type PluginRuntimeLike = {
  readonly version?: string;
  config: {
    current(): OpenClawConfig;
    mutateConfigFile(params: {
      afterWrite: { mode: "auto" | "none" | "restart"; reason?: string };
      writeOptions?: { allowedAgentRosterRemovals?: readonly string[] };
      mutate: (draft: OpenClawConfig) => void;
    }): Promise<unknown>;
  };
  state?: { resolveStateDir?: (env: NodeJS.ProcessEnv) => string };
  /** Host-owned completions on an agent's own model (ADR-0156). */
  llm?: { complete: LlmComplete };
  /** Read-only auth profile inspection (subscription sign-in status). */
  modelAuth?: {
    ensureAuthProfileStore(
      agentDir?: string,
      opts?: { readOnly?: boolean; allowKeychainPrompt?: boolean },
    ): { profiles?: Record<string, Record<string, unknown>>; order?: Record<string, unknown> } | undefined;
  };
  channel: {
    routing: {
      buildAgentSessionKey(params: {
        agentId: string;
        channel: string;
        accountId?: string | null;
        peer?: { kind: "direct" | "group" | "channel"; id: string } | null;
        dmScope?: string;
      }): string;
    };
    inbound: {
      ingress: { resolveStable(params: Record<string, unknown>): Promise<IngressResult> };
      buildContext(params: Record<string, unknown>): Record<string, unknown>;
      dispatch(params: Record<string, unknown>): Promise<unknown>;
    };
  };
};

type IngressResult = { ingress: { admission: string; reasonCode?: string } } & Record<string, unknown>;

/** Identity descriptor for ingress: our principal ids are opaque stable ids (UUIDs). */
const ingressIdentity = {
  key: "ocw-principal-id",
  normalizeEntry: (value: string) => value.trim().toLowerCase(),
  normalizeSubject: (value: string) => value.trim().toLowerCase(),
  isWildcardEntry: (value: string) => value.trim() === "*",
  entryIdPrefix: "ocw-principal",
};

export type RealPortOptions = {
  runtime: PluginRuntimeLike;
  accountId: string;
  /** Config snapshot of this account start; refreshed from runtime.config.current() per turn. */
  cfg: OpenClawConfig;
  log?: { info?: (m: string) => void; warn?: (m: string) => void };
  /** Call-time tool gate (defaults to the module singleton the plugin's hooks use). */
  guard?: ToolGuard;
  /**
   * D-02 (07.13.1.1.1): removes a bot absent from the snapshot through OpenClaw's own `agents.delete` (default
   * `createAgentDeleter`). The plugin never deletes agent state itself.
   */
  deleter?: AgentDeleter;
  /** Test seam: the `openclaw/plugin-sdk/session-store-runtime` module (quick 261113-id6). */
  sessionStore?: () => Promise<SessionStoreModule>;
  /** Test seam (07.18): the auth store driver the account pool is applied through. */
  poolDriver?: CellPoolDriver;
  /**
   * 07.24-26 (D-15, D-24): how a run's chosen model is applied to its session before the turn. `patcher` defaults to
   * `createSessionModelPatcher` (OpenClaw's `sessions.patch`); `refFor` (OpenClaw ref for the agent and the catalog
   * model, or null) defaults to `turnModelRef` over the snapshot this port last reconciled; `refresh` (the bridge's
   * `refreshCell`) is asked once when the model is not among the agent's refs yet (an automation saved since the last
   * snapshot), so its reconcile declares and allows it first.
   */
  sessionModel?: {
    patcher?: SessionModelPatcher;
    refFor?: (openClawAgentId: string, model: SessionModel) => string | null;
    refresh?: () => Promise<unknown>;
  };
};

/** The part of OpenClaw's public session store runtime the port uses (see openclaw-sdk.d.ts). */
export type SessionStoreModule = {
  deleteSessionEntry(params: {
    sessionKey: string;
    agentId?: string;
    archiveTranscript?: boolean;
  }): Promise<boolean>;
  patchSessionEntry(params: {
    sessionKey: string;
    agentId?: string;
    preserveActivity?: boolean;
    update: (entry: { status?: string; abortedLastRun?: boolean }) => Record<string, unknown> | null;
  }): Promise<unknown>;
};

/** What OpenClaw 2026.9.7 throws before the model runs while a session still belongs to an earlier run. */
const STALE_RUN_ERROR = "restart recovery claim changed before agent adoption";

export function threadSessionKey(base: string, threadRootId: string): string {
  return `${base}:thread:${threadRootId.toLowerCase()}`;
}

/**
 * The OpenClaw session of a delivery: one per (bot, thread) in channels; one per (bot, conversation) in a
 * direct conversation (D-04: the base key is already per conversation, so two humans' DMs with the same bot
 * never share a session — OpenClaw's `dmScope: main` would merge them, Pitfall 2); one per mention in an AI chat
 * (06-10: a shared chat's askers never reuse each other's transcript, tool results included).
 */
export function sessionKeyFor(base: string, m: Pick<MappedMention, "sessionThreadId">): string {
  return m.sessionThreadId ? threadSessionKey(base, m.sessionThreadId) : base;
}

export function createOpenClawPort(opts: RealPortOptions): OpenClawPort {
  const { runtime, accountId } = opts;
  const guard = opts.guard ?? toolGuard;
  const poolDriver = opts.poolDriver ?? createOpenClawPoolDriver({ runtime });
  const deleter = opts.deleter ?? createAgentDeleter({ log: opts.log });
  const modelPatcher = opts.sessionModel?.patcher ?? createSessionModelPatcher({ log: opts.log });
  /** 07.24-26: the snapshot (and signed-in subscriptions) this port last reconciled OpenClaw with. */
  let reconciled: { cell: CellSnapshot; ready: ReadonlySet<string> } | undefined;
  const refFor =
    opts.sessionModel?.refFor ??
    ((agentId: string, model: SessionModel) =>
      turnModelRef(reconciled?.cell, reconciled?.ready ?? new Set(), agentId, model));
  /**
   * One run at a time per OpenClaw session: the tool gate keys the active turn by session key, so two turns of
   * one session must never overlap (the event stream processes events concurrently).
   */
  const lanes = new Map<string, Promise<void>>();
  function inLane<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = lanes.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    lanes.set(key, settled);
    void settled.then(() => {
      if (lanes.get(key) === settled) lanes.delete(key);
    });
    return next;
  }

  // Literal specifier: OpenClaw's plugin loader only aliases `openclaw/plugin-sdk/*` it can see statically.
  const sessionStore =
    opts.sessionStore ??
    (async () => (await import("openclaw/plugin-sdk/session-store-runtime")) as SessionStoreModule);

  /** The OpenClaw session of a turn (see `sessionKeyFor`). */
  function sessionKeyOf(m: MappedMention): string {
    const baseSessionKey = runtime.channel.routing.buildAgentSessionKey({
      agentId: m.openClawAgentId,
      channel: CHANNEL_ID,
      accountId,
      peer: { kind: "channel" as const, id: m.conversationId },
      dmScope: "main",
    });
    return sessionKeyFor(baseSessionKey, m);
  }

  /**
   * A gateway that dies during a turn (out of memory, a killed host) leaves that turn's session marked as running.
   * OpenClaw recovers such sessions at boot, but only for the bots of its boot config, and ours arrive afterwards from
   * the API: every later turn of that chat was refused for good. This runs in the session's lane, so nothing of ours is
   * running there. The dead run is recorded as failed, the transcript stays, and the bridge's retry goes through.
   */
  async function releasingDeadRun<T>(
    m: MappedMention,
    sessionKey: string,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof Error && error.message.includes(STALE_RUN_ERROR))) throw error;
      try {
        let released = false;
        await (await sessionStore()).patchSessionEntry({
          sessionKey,
          agentId: m.openClawAgentId,
          preserveActivity: true,
          update: (entry) => {
            released = entry.status === "running";
            return released ? { status: "failed", abortedLastRun: false, endedAt: Date.now() } : null;
          },
        });
        if (released)
          opts.log?.warn?.(`turn ${m.eventId}: released ${sessionKey} from a run that died with the gateway`);
      } catch (failure) {
        opts.log?.warn?.(
          `turn ${m.eventId}: session ${sessionKey} not released (${failure instanceof Error ? failure.message.slice(0, 120) : "error"})`,
        );
      }
      throw error;
    }
  }

  const running = new Map<string, { m: MappedMention; sessionKey: string; signal: AbortSignal }>();
  const port: OpenClawPort = {
    async reconcile(cell: CellSnapshot, reconcileOpts = {}) {
      const current = runtime.config.current() as MutableConfig;
      const searchProvider = current.tools?.web?.search?.provider;
      const defaults = current.agents?.defaults;
      const compaction =
        defaults && typeof defaults === "object"
          ? (defaults as { compaction?: unknown }).compaction
          : undefined;
      const loadedPlugins = Array.isArray(current.plugins?.allow) ? (current.plugins.allow as unknown[]) : [];
      const plan = planReconcile(
        {
          agents: current.agents?.entries,
          providers: current.models?.providers,
          mcpServers: current.mcp?.servers,
          ...(typeof searchProvider === "string" ? { webSearchProvider: searchProvider } : {}),
          // Quick 261113-id6: the port manages compaction (none rendered reads as null and is written).
          compaction:
            compaction && typeof compaction === "object" ? (compaction as Record<string, unknown>) : null,
        },
        cell,
        {
          ...reconcileOpts,
          // Only a provider whose plugin this cell loaded can be selected (a missing one stays as rendered).
          searchProviders: new Set(loadedPlugins.filter((p): p is string => typeof p === "string")),
          // Read before the plan's values are applied below: a changed MCP credential forces a re-render.
          env: { ...process.env },
        },
      );
      // 07.18 (D-02, PD-13): the pool for bots. Its tokens, like every secret, reach OpenClaw only through the gateway env.
      const anthropicKey = cell.providers.some((p) => p.id === "anthropic" && p.apiKey);
      const pool = planCellAccountPool(cell.accountPool, {
        anthropicKeyEnv: anthropicKey ? providerKeyEnvName("anthropic") : null,
      });
      const referenced = pool.profiles.map((p) => p.envName);
      const referencedBefore = referenced.map((name) => process.env[name]);
      // Secrets reach OpenClaw only through the gateway process env; the config holds ${ENV} refs.
      for (const [name, value] of Object.entries(plan.env)) process.env[name] = value;
      for (const [name, value] of Object.entries(pool.env)) process.env[name] = value;
      let poolEnvChanged = referenced.some((name, i) => process.env[name] !== referencedBefore[i]);
      for (const name of Object.keys(process.env)) {
        if (name.startsWith(POOL_TOKEN_ENV_PREFIX) && !(name in pool.env)) {
          delete process.env[name];
          poolEnvChanged = true;
        }
      }
      // After the config write (or none): never fails the reconcile; a failed step is retried on the next one.
      const applyPool = () =>
        applyCellAccountPool(pool, poolDriver, { envChanged: poolEnvChanged, log: opts.log });
      if (!plan.changed) {
        reconciled = { cell, ready: reconcileOpts.readySubscriptions ?? new Set() };
        await applyPool();
        return { changed: false, results: plan.results };
      }
      // D-02 (07.13.1.1.1): the config write never drops a roster entry. A bot absent from the snapshot is deleted after
      // it, one at a time, through OpenClaw's `agents.delete`, which closes and fences the agent's databases and removes
      // the entry itself; a refused or failed delete is logged by the deleter and asked again on the next reconcile.
      const configPlan: ReconcilePlan = { ...plan, removeAgents: [] };
      const configChanged =
        configPlan.webSearchProvider !== null ||
        configPlan.compaction !== null ||
        Object.keys(configPlan.upsertMcpServers).length > 0 ||
        configPlan.removeMcpServers.length > 0 ||
        Object.keys(configPlan.upsertAgents).length > 0 ||
        Object.keys(configPlan.upsertProviders).length > 0 ||
        configPlan.removeProviders.length > 0;
      if (configChanged) {
        await runtime.config.mutateConfigFile({
          afterWrite: { mode: "auto" },
          mutate(draft) {
            applyPlanToDraft(draft as MutableConfig, configPlan);
          },
        });
      }
      // 07.24-26: a run's model is looked up only in what OpenClaw was just told to allow.
      reconciled = { cell, ready: reconcileOpts.readySubscriptions ?? new Set() };
      let removed = 0;
      for (const id of plan.removeAgents) if (await deleter.delete(id)) removed++;
      // A removed MCP server's credentials leave the gateway env too (`OCW_MCP_<SAFE>_<i>`).
      for (const name of plan.removeMcpServers) {
        const prefix = `OCW_MCP_${name.toUpperCase()}_`;
        for (const key of Object.keys(process.env)) if (key.startsWith(prefix)) delete process.env[key];
      }
      await applyPool();
      opts.log?.info?.(
        `reconciled OpenClaw: agents upsert=${Object.keys(plan.upsertAgents).length} remove=${removed}, providers upsert=${Object.keys(plan.upsertProviders).length} remove=${plan.removeProviders.length}, mcp servers upsert=${Object.keys(plan.upsertMcpServers).length} remove=${plan.removeMcpServers.length}${plan.webSearchProvider ? `, web search=${plan.webSearchProvider}` : ""}${plan.compaction ? ", compaction" : ""}`,
      );
      return { changed: configChanged || removed > 0, results: plan.results };
    },

    async steer(event) {
      // This must bypass inLane: the turn whose injection we request still owns the lane.
      const run = running.get(event.eventId);
      if (!run) return "declined";
      const { m, sessionKey, signal } = run;
      if (
        m.conversationKind !== "dm" ||
        m.ocwAgentId !== event.agentId ||
        m.conversationId !== event.conversationId ||
        m.sender.isBot ||
        m.sender.id !== event.author.id ||
        // ADR-0151: what this run says goes to a colleague. Its owner's words never join it.
        m.turn.personRequest ||
        // ADR-0198: a wake answers nobody in the chat.
        m.turn.pulse ||
        signal.aborted
      )
        return "declined";
      const inbound = await inboundFor(
        {
          ...m,
          body: escapeInlineDirective(event.body),
          messageId: event.messageId,
          inboundMessageId: event.steerEventId,
          chatWindow: [],
          inboundHistory: [],
          contextBlocks: [],
          mentionedUserIds: [],
          timestampMs: Date.now(),
        },
        sessionKey,
      );
      return runDetached(() =>
        steerIntoRun({
          ...inbound,
          runtime,
          accountId,
          agentId: m.openClawAgentId,
          sessionKey,
          eventId: m.eventId,
          activeEventId: () => guard.activeTurn(sessionKey)?.eventId,
          signal,
          tools: m.allowedTools,
        }),
      );
    },

    async inPrivateLane(event, signal, run) {
      const key = privateSessionKey(event);
      await inLane(key, async () => {
        signal.throwIfAborted();
        let used = false;
        await run(async (mention, deliver, deadline) => {
          if (
            used ||
            mention.eventId !== event.eventId ||
            mention.ocwAgentId !== event.agentId ||
            mention.openClawAgentId !== openClawAgentIdFor(event.agentId) ||
            mention.conversationId !== event.laneId ||
            !mention.model
          )
            throw new Error("Private dispatch refused");
          used = true;
          const ran = await releasingDeadRun(mention, key, () =>
            dispatchOne(mention, key, deliver, AbortSignal.any([signal, deadline]), event),
          );
          if (ran.privateReported) return "reported" as const;
        });
      });
    },

    async dispatchMention(m: MappedMention, deliver, signal) {
      // One OpenClaw session per (bot, thread) — per (bot, conversation) for a DM: OpenClaw serialises runs
      // per session lane, which gives "one generation per thread / DM" for free.
      const sessionKey = sessionKeyOf(m);
      return inLane(sessionKey, () =>
        releasingDeadRun(m, sessionKey, () => dispatchOne(m, sessionKey, deliver, signal)),
      );
    },

    /**
     * Quick 261113-id6: a fresh OpenClaw session for the turn's session after a failed summary. Deletes that session's
     * entry (its transcript archived, never removed) in the session's lane, so no run of it overlaps; the next dispatch
     * starts a new session with the turn's chat window. Answers false (logged) when nothing was deleted; never throws.
     */
    async resetSession(m: MappedMention) {
      const sessionKey = sessionKeyOf(m);
      return inLane(sessionKey, async () => {
        try {
          const deleted = await (await sessionStore()).deleteSessionEntry({
            sessionKey,
            agentId: m.openClawAgentId,
            archiveTranscript: true,
          });
          // Ids only (no content).
          if (deleted)
            opts.log?.info?.(`turn ${m.eventId}: fresh session for ${sessionKey} (transcript archived)`);
          else opts.log?.warn?.(`turn ${m.eventId}: no session entry to reset for ${sessionKey}`);
          return deleted;
        } catch (error) {
          opts.log?.warn?.(
            `turn ${m.eventId}: session ${sessionKey} not reset (${error instanceof Error ? error.message.slice(0, 120) : "error"})`,
          );
          return false;
        }
      });
    },
  };

  async function inboundFor(m: MappedMention, sessionKey: string, privateSignal?: AbortSignal) {
    const cfg = runtime.config.current();

    privateSignal?.throwIfAborted();
    const ingress = await runtime.channel.inbound.ingress.resolveStable({
      channelId: CHANNEL_ID,
      accountId,
      identity: ingressIdentity,
      cfg,
      subject: { stableId: m.sender.id },
      conversation: { kind: "group", id: m.conversationId },
      contextBinding: {
        agentId: m.openClawAgentId,
        sessionKey,
        nativeChannelId: m.conversationId,
        messageId: m.inboundMessageId ?? m.messageId,
        inboundEventKind: "user_request",
      },
      // Authorization already happened server-side: the API only delivers mentions from members
      // of conversations the agent belongs to. The cell token is the trust boundary.
      allowFrom: ["*"],
      dmPolicy: "allowlist",
      groupPolicy: "allowlist",
      mentionFacts: { canDetectMention: true, wasMentioned: true, hasAnyMention: true },
      policy: { activation: { requireMention: true, allowTextCommands: false } },
      command: false,
    });
    privateSignal?.throwIfAborted();
    if (ingress.ingress.admission !== "dispatch") {
      throw new Error(
        `OpenClaw ingress refused the turn (${ingress.ingress.reasonCode ?? ingress.ingress.admission})`,
      );
    }

    const structuredContext = [
      ...(m.chatWindow.length > 0
        ? [
            {
              label: m.historyLabel,
              source: CHANNEL_ID,
              type: "chat_window",
              payload: {
                relation: "before_current_message",
                order: "oldest_first",
                messages: m.chatWindow,
              },
            },
          ]
        : []),
      ...m.contextBlocks,
    ];

    const ctxPayload = runtime.channel.inbound.buildContext({
      channelIngress: ingress,
      channel: CHANNEL_ID,
      accountId,
      messageId: m.inboundMessageId ?? m.messageId,
      messageIdFull: m.inboundMessageId ?? m.messageId,
      ...(m.timestampMs !== undefined ? { timestamp: m.timestampMs } : {}),
      from: m.target,
      sender: { id: m.sender.id, name: m.sender.name, isBot: m.sender.isBot },
      conversation: {
        kind: "group",
        id: m.conversationId,
        label: m.conversationLabel,
        ...(m.threadRootId ? { threadId: m.threadRootId } : {}),
        nativeChannelId: m.conversationId,
      },
      route: { agentId: m.openClawAgentId, dmScope: "main", accountId, routeSessionKey: sessionKey },
      reply: {
        to: m.target,
        originatingTo: m.target,
        replyToId: m.messageId,
        ...(m.threadRootId ? { messageThreadId: m.threadRootId, threadParentId: m.threadRootId } : {}),
      },
      message: {
        body: m.body,
        bodyForAgent: m.body,
        rawBody: m.body,
        commandBody: m.body,
        inboundHistory: m.inboundHistory,
      },
      sessionTranscript: { historyLimit: Math.max(1, m.inboundHistory.length), historyKind: "recent" },
      access: {
        commands: { authorized: false },
        mentions: {
          canDetectMention: true,
          wasMentioned: true,
          hasAnyMention: true,
          explicitlyMentionedBot: true,
          mentionedUserIds: m.mentionedUserIds,
        },
      },
      extra: {
        GroupMembers: m.groupMembers,
        GroupChannel: m.conversationLabel,
        GroupSystemPrompt: m.personaPrompt,
        SenderIsBot: m.sender.isBot,
        WasMentioned: true,
        ExplicitlyMentionedBot: true,
        ...(structuredContext.length > 0 ? { ChannelStructuredContext: structuredContext } : {}),
      },
    });

    return { cfg, ctxPayload };
  }

  async function dispatchOne(
    m: MappedMention,
    sessionKey: string,
    deliver: (text: string) => Promise<void>,
    signal: AbortSignal,
    privateEvent?: PrivateEvent,
  ): Promise<TurnRun> {
    if (privateEvent) signal.throwIfAborted();
    // 07.24-26 (D-15, D-24): a run with a chosen model runs on it or not at all. Its session (its own: a new chat per
    // run) is switched before anything is dispatched; a model the snapshot lacks gets one fresh snapshot first.
    if (m.model) {
      const applied = await applyTurnModel({
        model: m.model,
        sessionKey,
        patcher: modelPatcher,
        refFor: async (model) => {
          const known = refFor(m.openClawAgentId, model);
          if (known !== null || !opts.sessionModel?.refresh) return known;
          await opts.sessionModel.refresh().catch(() => undefined);
          return refFor(m.openClawAgentId, model);
        },
      });
      if (!applied.ok) {
        // Ids only: never the model or the session's other parts.
        opts.log?.warn?.(`turn ${m.eventId}: the run's model was not applied for ${m.openClawAgentId}`);
        throw new TerminalTurnError(
          "the run's model could not be applied",
          MODEL_PATCH_FAILED_REPLY,
          "model_patch_failed",
        );
      }
    }
    if (privateEvent) signal.throwIfAborted();
    const { cfg, ctxPayload } = await inboundFor(m, sessionKey, privateEvent ? signal : undefined);
    // D-08 guard 2: the run may only use `turn.tools ∩ the bot's configured tools`; OpenClaw's
    // `toolsAllow` only ever narrows the configured list. Nothing allowed → tools fully disabled.
    const allowed = m.allowedTools;
    // Ids only (no content): lets operators and the smoke test see which session a turn ran in.
    opts.log?.info?.(`turn ${m.eventId} → session ${sessionKey} (tools: ${allowed.join(",") || "none"})`);
    // D-08 guard 3: the before_tool_call hook resolves this turn by session key.
    guard.beginTurn(
      sessionKey,
      {
        ...(privateEvent ? { privateEvent } : {}),
        eventId: m.eventId,
        agentId: m.ocwAgentId,
        ...(privateEvent ? { privateEvent } : {}),
        conversationId: m.conversationId,
        // The reply target, so `ocw_agent_card` can only post where this turn answers (06-14).
        threadRootId: m.threadRootId,
        messageId: m.messageId,
        turn: { ...m.turn, tools: allowed },
        // 07.4: the logical connector tools only `ocw_connector_call` may name (never OpenClaw tools).
        connectorTools: m.connectorTools,
        // 07.5: who asked (sanitized), named in the gate's approval sentences. 07.7: a consult reply's is the chain's
        // human, never the consulted bot whose answer is the message.
        requesterName: m.requesterName ?? m.sender.name,
        // 07.6: a webhook or mail run read outside content before its first call: read-only from the start.
        ...(m.startsTainted ? { tainted: true } : {}),
      },
      signal,
    );
    if (!privateEvent) running.set(m.eventId, { m, sessionKey, signal });
    let privateReported = false;
    let task: TaskTurnOutcome | null = null;
    let ran = false;
    /** Code review WR-01: whether this turn's model made a tool call (read before the turn ends). */
    const modelRan = () => {
      const t = guard.activeTurn(sessionKey);
      return t?.eventId === m.eventId && t.toolCallsSeen > 0;
    };
    try {
      const dispatch = async () => {
        if (privateEvent) signal.throwIfAborted();
        await runtime.channel.inbound.dispatch({
          cfg,
          channel: CHANNEL_ID,
          accountId,
          route: { agentId: m.openClawAgentId, dmScope: "main", sessionKey },
          ctxPayload,
          toolsAllow: allowed,
          replyOptions: {
            disableTools: allowed.length === 0,
            // The runtime needs a separate opt-in to deliver provider summaries. Never
            // request that lane for a shared turn, a helper or a background review.
            reasoningPayloadsEnabled: !privateEvent && m.turn.privateBotChat === true,
            abortSignal: signal,
            ...(m.effort ? { thinkingLevelOverride: m.effort } : {}),
          },
          delivery: {
            deliver: async (payload: { text?: string; isReasoning?: boolean }) => {
              if (payload.isReasoning) {
                if (payload.text) guard.reasoning(sessionKey, payload.text);
                return;
              }
              await guard.flushActivity(sessionKey);
              const text = payload.text ?? "";
              if (text.trim()) await deliver(text);
            },
            onError: (error: unknown) => {
              throw error instanceof Error ? error : new Error(`ocw dispatch failed: ${String(error)}`);
            },
          },
          replyPipeline: {},
          record: {
            onRecordError: (error: unknown) => {
              throw error instanceof Error ? error : new Error(`ocw session record failed: ${String(error)}`);
            },
          },
        });
      };
      // OpenClaw clears ambient context at dispatch. Restore only this
      // lane's local request binding inside that boundary.
      await runDetached(() => (privateEvent ? withPrivateTurn(privateEvent, dispatch) : dispatch()));
    } catch (error) {
      // Code review WR-01: a failure after the model already ran is never retried by the bridge.
      if (modelRan()) {
        const t = guard.activeTurn(sessionKey);
        throw new TurnRanError(error, t ? { ...t.task } : null);
      }
      throw error;
    } finally {
      // 07.17.1.1.2 (PD-17): what the turn's task calls achieved, read before the turn ends (only this turn's, never a
      // later one of the same session).
      const ended = guard.activeTurn(sessionKey);
      task = ended?.eventId === m.eventId ? { ...ended.task } : null;
      ran = modelRan();
      privateReported = !!privateEvent && ended?.eventId === m.eventId && ended.privateReported === true;
      if (!privateEvent) running.delete(m.eventId);
      guard.endTurn(sessionKey, m.eventId);
    }
    return { task, ran, ...(privateReported ? { privateReported } : {}) };
  }

  return port;
}
