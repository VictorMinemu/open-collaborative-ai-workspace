import path from "node:path";
import { type ChannelGatewayContext, createChatChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { DEFAULT_ACCOUNT_ID, type ResolvedOcwAccount, readSection, resolveOcwAccount } from "./account.js";
import { claimActiveAccount, releaseActiveAccount } from "./active-account.js";
import { createAgentChannelClient } from "./api-client.js";
import { createBridge } from "./bridge.js";
import { createOpenClawPoolDriver, createPoolHealthReporter } from "./cell-account-pool.js";
import { buildOcwAccountSnapshot } from "./channel-status.js";
import { createChatTitler } from "./chat-titler.js";
import { conversationSessionKey, createConversationCompactor } from "./compactor.js";
import { createFileCursorStore } from "./cursor-store.js";
import { runEventStream } from "./event-stream.js";
import { createGatewayHeal } from "./gateway-heal.js";
import { createCellKeepAlive, tokenHostReachable } from "./keepalive.js";
import { CHANNEL_ID, parseTarget } from "./mention-mapper.js";
import { createOpenClawOAuthHealth } from "./oauth-health.js";
import { createOpenClawAuthDriver, storedChatgptCredentials } from "./openclaw-auth.js";
import { createOpenClawPort, type PluginRuntimeLike, runDetached } from "./openclaw-port.js";
import { createPlanModels } from "./plan-models.js";
import { createPluginInstaller, reportPluginViaChild } from "./plugin-installer.js";
import { onCellShutdown } from "./shutdown-drain.js";
import { verifiedPrivateTurns } from "./subagent-lane.js";
import { createSubscriptionAuth } from "./subscription-auth.js";
import { setToolGuardClient, toolGuard } from "./tool-guard.js";
import { createTurnAuth } from "./turn-auth.js";

let pluginRuntime: PluginRuntimeLike | undefined;

/** Called by the entry's `setRuntime` (every registration mode except CLI metadata). */
export function setOcwRuntime(runtime: unknown): void {
  // The host passes its PluginRuntime; we only rely on the structural subset in PluginRuntimeLike.
  pluginRuntime = runtime as PluginRuntimeLike;
}

function requireRuntime(): PluginRuntimeLike {
  if (!pluginRuntime) throw new Error("ocw channel: OpenClaw runtime not initialised");
  return pluginRuntime;
}

/**
 * Latest host runtime, resolved on every access: after a hot reload OpenClaw hands the plugin a new
 * runtime and closes the old one's async work scope, so nothing may keep a reference to a stale one.
 */
const liveRuntime = new Proxy({} as PluginRuntimeLike, {
  get: (_target, prop) => Reflect.get(requireRuntime(), prop),
});

function resolveStateDir(runtime: PluginRuntimeLike): string {
  const fromRuntime = runtime.state?.resolveStateDir?.(process.env);
  return fromRuntime || process.env.OPENCLAW_STATE_DIR || path.join(process.env.HOME ?? "/tmp", ".openclaw");
}

async function startOcwAccount(ctx: ChannelGatewayContext<ResolvedOcwAccount>): Promise<void> {
  const account = ctx.account;
  if (!account.configured || !account.apiUrl) {
    throw new Error(
      "ocw channel is not configured: set OCW_API_URL and OCW_CELL_TOKEN_FILE (or OCW_CELL_TOKEN)",
    );
  }
  const runtime = liveRuntime;
  requireRuntime();
  const active = claimActiveAccount(ctx.abortSignal);
  const signal = active.signal;
  const log = {
    info: (m: string) => ctx.log?.info(`[ocw] ${m}`),
    warn: (m: string) => ctx.log?.warn(`[ocw] ${m}`),
    error: (m: string) => ctx.log?.error(`[ocw] ${m}`),
  };
  // Our own copy of the account (plain strings and a closure in this module): `ctx.account` is a host view that
  // OpenClaw retires with this plugin instance, while a plugin job started here may still have to report after
  // the instance was replaced (installing a plugin replaces the plugin generation).
  const own = resolveOcwAccount(readSection(ctx.cfg));
  const apiUrl = own.apiUrl ?? account.apiUrl;
  const readToken = own.tokenSource === "missing" ? account.readToken : own.readToken;
  const client = createAgentChannelClient({ apiUrl, token: readToken });
  // The tool gate (hooks registered in index.ts) asks the API through this account's client.
  setToolGuardClient(client);
  // 07.18 (D-02): the account pool in OpenClaw's auth store; 07.18-19 R2.2: the same store tells the API which Claude
  // pool tokens the provider refused.
  const poolDriver = createOpenClawPoolDriver({ runtime });
  // Assigned once the bridge exists (below); the port and the plugin installer reach it only after that.
  let bridgeRef: ReturnType<typeof createBridge> | undefined;
  const port = createOpenClawPort({
    runtime,
    accountId: account.accountId,
    cfg: ctx.cfg,
    log,
    poolDriver,
    // 07.24-26 (D-15, D-24): a run whose model the last snapshot lacks (an automation saved since) gets one fresh
    // snapshot, so the reconcile declares and allows that model before its session is switched (patcher: the default).
    sessionModel: {
      refresh: async () => {
        if (!bridgeRef) throw new Error("bridge not ready");
        await bridgeRef.refreshCell();
      },
    },
  });
  const poolHealth = createPoolHealthReporter({
    driver: poolDriver,
    report: (body) => client.reportPoolHealth(body, signal),
    log,
  });
  // 07.13.1.1.1 (D-06): the API's keep-alive command refreshes the ChatGPT pool profiles through OpenClaw's own refresh
  // and reports ids, states and expiries on the same `/pool-health` route.
  const oauthHealth = createOpenClawOAuthHealth({ runtime, log });
  const keepAlive = createCellKeepAlive({
    health: oauthHealth,
    report: (body) => client.reportPoolHealth(body, signal),
    log,
    reachable: () => tokenHostReachable(),
  });
  // 07.13.1.1.1 (D-04, D-05, D-08): a failed or silent turn asks OpenClaw's auth state whether a credential was
  // refused; a refused ChatGPT pool profile gets one forced refresh, refused again after it → reported auth_failed.
  const turnAuth = createTurnAuth({
    failuresSince: (provider, sinceMs) => oauthHealth.authFailuresSince(provider, sinceMs),
    refreshAfterRefusal: (ids) => keepAlive.refreshAfterRefusal(ids),
    reportAuthFailed: (ids) => keepAlive.reportAuthFailed(ids),
  });
  // Subscription sign-in (ChatGPT via Codex device code) runs here, inside OpenClaw (ADR-0006).
  const subscriptions = createSubscriptionAuth({
    client,
    driver: createOpenClawAuthDriver({ runtime, log }),
    signal,
    log,
  });
  // ADR-0187: the plan's models, asked with the sign-ins OpenClaw holds; only ids and what they declare leave.
  const planModels = createPlanModels({
    credentials: () => storedChatgptCredentials(runtime),
    report: (body) => client.reportSubscriptionModels(body, signal),
    log,
  });
  // Marketplace executor (D-14): approved installs only, behind OpenClaw's install gate (infra/openclaw/install-policy.mjs).
  const plugins = createPluginInstaller({
    client,
    snapshot: () => bridgeRef?.snapshot(),
    refresh: () => {
      if (!bridgeRef) throw new Error("bridge not ready");
      return bridgeRef.refreshCell();
    },
    stateDir: resolveStateDir(runtime),
    clawhubOrigin: process.env.OCW_CLAWHUB_URL?.trim() || "https://clawhub.ai",
    // OpenClaw's CLI entry in the image; overridable for a gateway run outside the image.
    ...(process.env.OCW_OPENCLAW_CLI?.trim() ? { cliPath: process.env.OCW_OPENCLAW_CLI.trim() } : {}),
    // Installing a plugin retires this instance (and its fetch) before the job can report: report from a child.
    reportFallback: (report) => reportPluginViaChild(apiUrl, readToken(), report),
    log,
  });
  // 07.13.1.1.1 (D-03): OpenClaw's stale agent-database owner heals only in a fresh process. After repeated identity
  // errors of one bot the cell drains and stops its own gateway process, only where the deployment restarts the
  // container (OCW_CELL_RESTARTABLE=1), rate-limited by a record in the state volume. Every decision is reported for
  // the audit (POST /runtime-heal); a failed or slow report never holds the restart longer than 5 s.
  const heal = createGatewayHeal({
    stateDir: resolveStateDir(runtime),
    report: (body) => client.reportRuntimeHeal(body, AbortSignal.any([signal, AbortSignal.timeout(5_000)])),
    log,
  });
  // 07.27 (D-32, D-53): `/compact` runs OpenClaw's own `sessions.compact` on the conversation's session, keyed exactly
  // as the port keys its turns (agent chats and bot DMs are flat: the base key is the session); never while a turn of
  // this cell runs on it (the tool gate's active turn) or OpenClaw has a run there.
  const compactor = createConversationCompactor({
    sessionKeyFor: conversationSessionKey(
      (params) => runtime.channel.routing.buildAgentSessionKey(params),
      account.accountId,
    ),
    busy: (sessionKey) => toolGuard.activeTurn(sessionKey) !== undefined,
    log,
  });
  // ADR-0156: a chat's name on the bot's own model. Detached, like a turn: the host drains the scope this loop runs in.
  const llm = runtime.llm;
  const titler =
    llm && createChatTitler({ complete: (p) => runDetached(() => llm.complete(p)), signal, log });
  const privateTurns = verifiedPrivateTurns(runtime.version);
  const bridge = createBridge({
    client,
    port,
    signal,
    log,
    subscriptions,
    plugins,
    poolHealth,
    planModels,
    keepAlive,
    turnAuth,
    heal,
    compactor,
    ...(titler ? { titler } : {}),
    ...(privateTurns ? { privateTurns } : {}),
  });
  bridgeRef = bridge;
  const offShutdown = onCellShutdown({
    hold: bridge.hold,
    cut: () => active.abort(new Error("the cell is stopping")),
    running: bridge.runningTurns,
    log,
  });
  const cursorFile = path.join(resolveStateDir(runtime), "ocw-channel", `cursor-${account.accountId}.json`);

  ctx.setStatus({
    accountId: account.accountId,
    running: true,
    lifecycle: "starting",
    configured: true,
    enabled: true,
  });

  // Config sync before accepting events: every bot must exist as an OpenClaw agent with its model.
  let startup: { topic: string; lastSeq: number } | undefined;
  for (let attempt = 0; !signal.aborted && !startup; attempt++) {
    try {
      startup = await bridge.refreshCell();
    } catch (error) {
      log.warn(
        `initial cell sync failed (attempt ${attempt + 1}): ${error instanceof Error ? error.message : String(error)}`,
      );
      await new Promise((r) => setTimeout(r, Math.min(30_000, 1_000 * 2 ** attempt)));
    }
  }
  if (!startup) {
    offShutdown();
    releaseActiveAccount(active);
    return;
  }
  const { topic } = startup;
  let startupBaseline: number | undefined = startup.lastSeq;
  // Review HI-03: the turns a gateway self-restart acknowledged before its signal are re-run once, now that the cell
  // is synced (in the background, beside the stream; the same events arriving from the stream are skipped).
  void bridge.replayAfterHeal().catch(() => undefined);

  try {
    await runEventStream({
      wsUrl: () => client.wsUrl(),
      authHeader: () => client.authHeader(),
      topic,
      cursor: createFileCursorStore(cursorFile),
      // No persisted cursor / server resync: go live from the snapshot's lastSeq (never re-answer old mentions).
      baseline: async () => {
        if (startupBaseline !== undefined) {
          const seq = startupBaseline;
          startupBaseline = undefined;
          return seq;
        }
        return (await bridge.refreshCell()).lastSeq;
      },
      onEvent: (frame) => bridge.handleFrame(frame),
      // 07.23 (D-17, Pitfall 3): a Stop reaches its running turn at once, never queued behind the 8 running turns.
      controlTypes: bridge.controlTypes,
      titlesSupported: titler !== undefined,
      onControl: (frame) => bridge.handleControl(frame),
      ...(bridge.privateTurns ? { privateTurns: bridge.privateTurns } : {}),
      signal,
      log,
      onStatus: (s) =>
        ctx.setStatus({
          accountId: account.accountId,
          running: true,
          connected: s.connected,
          lifecycle: s.connected ? "ready" : "recovering",
          ...(s.lastError ? { lastError: s.lastError } : {}),
        }),
    });
  } finally {
    offShutdown();
    releaseActiveAccount(active);
    if (signal.aborted && !ctx.abortSignal.aborted)
      log.info("superseded by a newer plugin instance; stopped");
    ctx.setStatus({ accountId: account.accountId, running: false, connected: false, lifecycle: "stopped" });
  }
}

export const ocwChannelPlugin = createChatChannelPlugin<ResolvedOcwAccount>({
  base: {
    id: CHANNEL_ID,
    meta: {
      id: CHANNEL_ID,
      label: "Tandem",
      selectionLabel: "Tandem Agent Channel",
      blurb: "Bots of a Tandem organization, via the Agent Channel API.",
      docsPath: "/channels/ocw",
      markdownCapable: true,
    },
    capabilities: { chatTypes: ["group"], threads: true, media: false, blockStreaming: false },
    reload: { configPrefixes: ["channels.ocw"] },
    config: {
      listAccountIds: () => [DEFAULT_ACCOUNT_ID],
      defaultAccountId: () => DEFAULT_ACCOUNT_ID,
      resolveAccount: (cfg) => resolveOcwAccount(readSection(cfg)),
      inspectAccount: (cfg) => {
        const account = resolveOcwAccount(readSection(cfg));
        return {
          enabled: account.enabled,
          configured: account.configured,
          tokenStatus: account.tokenSource === "missing" ? "missing" : "available",
        };
      },
      isConfigured: (account) => account.configured,
    },
    gateway: { startAccount: startOcwAccount },
    // OpenClaw's default status projection drops `lastError`; ours keeps why the account is stopped (channel-status.ts).
    status: { buildAccountSnapshot: ({ account, runtime }) => buildOcwAccountSnapshot({ account, runtime }) },
    messaging: {
      targetPrefixes: ["ocw"],
      normalizeTarget: (raw: string) => {
        const parsed = parseTarget(raw);
        if (!parsed) return undefined;
        return parsed.threadRootId
          ? `conv:${parsed.conversationId}/thread:${parsed.threadRootId}`
          : `conv:${parsed.conversationId}`;
      },
      inferTargetChatType: () => "group",
      targetResolver: {
        looksLikeId: (raw: string) => parseTarget(raw) !== null,
        hint: "<conv:<conversationId>/thread:<rootMessageId>>",
      },
    },
  },
  threading: { topLevelReplyToMode: "reply" },
});
