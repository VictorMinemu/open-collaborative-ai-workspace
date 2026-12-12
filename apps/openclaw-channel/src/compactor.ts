import type {
  AgentChannelCompactionResult,
  AgentConversationCompactEvent,
} from "./agent-channel-protocol.js";
import { CHANNEL_ID, openClawAgentIdFor } from "./mention-mapper.js";

/**
 * 07.27 (D-32, D-53): `/compact` in an agent chat or a bot DM. The API decides who may compact (like a prompt), refuses
 * while a turn runs and sends the cell `AgentChannelEventTypes.conversationCompact` (ids only); the bridge hands it here
 * and reports the outcome on `POST /agent-channel/v1/compactions/:compactionId/result`. The compaction itself is
 * OpenClaw's own: the gateway method `sessions.compact { key }` on the conversation's session (no `maxLines`, so OpenClaw
 * summarises the transcript with the bot's model instead of trimming it).
 *
 * Like agent-delete.ts the call goes over `callGatewayFromCli` (public `openclaw/plugin-sdk/gateway-runtime`, the
 * loopback client behind `openclaw gateway call`): no new port, no token on a command line. It never throws:
 *   - `done`: OpenClaw answered `ok` (also when there was nothing to compact),
 *   - `busy`: a turn of this cell runs on that session right now, or OpenClaw refused because the session "has an active
 *     run" or "has queued work" (its wording in the pinned 2026.9.7 image, `sessions-compact-*.mjs`; matched on those
 *     phrases), so compaction never runs while a run is active,
 *   - `failed`: anything else (a refusal, an error, an answer it cannot read).
 * Logs carry the compaction id and the outcome only: never a session key, an error text or a summary.
 */

/** What one compaction did (contracts `AgentChannelCompactionResult.outcome`). */
export type CompactionOutcome = AgentChannelCompactionResult["outcome"];

export type ConversationCompactor = {
  /** Compacts the conversation's OpenClaw session; never throws. */
  compact(event: AgentConversationCompactEvent): Promise<CompactionOutcome>;
};

type CallGatewayFromCli = (
  method: string,
  opts: { json?: boolean; timeout?: string },
  params?: unknown,
  extra?: { progress?: boolean },
) => Promise<unknown>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };

/** A summary runs the bot's model over the transcript (research A-4: about a minute for a typical session). */
const COMPACT_TIMEOUT_MS = 120_000;

/** OpenClaw's refusal while the session runs or has work queued (pinned 2026.9.7 wording). */
const RUN_ACTIVE = /has an active run|has queued work/iu;

/** The `buildAgentSessionKey` the port uses (OpenClaw's `runtime.channel.routing`). */
type BuildAgentSessionKey = (params: {
  agentId: string;
  channel: string;
  accountId?: string | null;
  peer?: { kind: "direct" | "group" | "channel"; id: string } | null;
  dmScope?: string;
}) => string;

/**
 * The OpenClaw session of a conversation of one of our bots, built exactly as the port builds a turn's base key
 * (openclaw-port.ts `sessionKeyOf`). Agent chats and bot DMs are flat (no thread), so the base key is the session.
 */
export function conversationSessionKey(
  build: BuildAgentSessionKey,
  accountId: string,
): (agentId: string, conversationId: string) => string {
  return (agentId, conversationId) =>
    build({
      agentId: openClawAgentIdFor(agentId),
      channel: CHANNEL_ID,
      accountId,
      peer: { kind: "channel", id: conversationId },
      dmScope: "main",
    });
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "";

export function createConversationCompactor(opts: {
  /** The conversation's OpenClaw session key (`conversationSessionKey`). */
  sessionKeyFor: (agentId: string, conversationId: string) => string;
  /** True while a turn of this cell runs on that session (the tool gate's active turn). */
  busy?: (sessionKey: string) => boolean;
  /** Test seam: the `openclaw/plugin-sdk/gateway-runtime` module. */
  load?: () => Promise<{ callGatewayFromCli: CallGatewayFromCli }>;
  log?: Logger;
  timeoutMs?: number;
}): ConversationCompactor {
  // Literal specifier: OpenClaw's plugin loader only aliases `openclaw/plugin-sdk/*` it can see statically.
  const load =
    opts.load ??
    (async () =>
      (await import("openclaw/plugin-sdk/gateway-runtime")) as unknown as {
        callGatewayFromCli: CallGatewayFromCli;
      });
  const timeoutMs = opts.timeoutMs ?? COMPACT_TIMEOUT_MS;

  async function run(key: string): Promise<CompactionOutcome> {
    if (opts.busy?.(key)) return "busy";
    let answer: unknown;
    try {
      answer = await (await load()).callGatewayFromCli(
        "sessions.compact",
        { json: true, timeout: String(timeoutMs) },
        { key },
        { progress: false },
      );
    } catch (error) {
      return RUN_ACTIVE.test(messageOf(error)) ? "busy" : "failed";
    }
    const a = answer && typeof answer === "object" ? (answer as { ok?: unknown; reason?: unknown }) : null;
    if (a?.ok === true) return "done";
    return typeof a?.reason === "string" && RUN_ACTIVE.test(a.reason) ? "busy" : "failed";
  }

  return {
    async compact(event) {
      let outcome: CompactionOutcome;
      try {
        outcome = await run(opts.sessionKeyFor(event.agentId, event.conversationId));
      } catch {
        outcome = "failed";
      }
      const line = `compaction ${event.compactionId}: ${outcome}`;
      if (outcome === "done") opts.log?.info?.(line);
      else opts.log?.warn?.(line);
      return outcome;
    },
  };
}

/**
 * The bridge's entry for one parsed, known-bot compaction event: compacts, then reports the outcome through `report`
 * (the bridge's `client.compactionResult` by the event's id; the client retries a few times). Never throws; a report
 * that could not be sent is logged by id (the API's pending compaction expires on its side).
 */
export async function handleConversationCompact(
  deps: {
    compactor: ConversationCompactor;
    report: (outcome: CompactionOutcome) => Promise<void>;
    log?: Logger;
  },
  event: AgentConversationCompactEvent,
): Promise<void> {
  const outcome = await deps.compactor.compact(event);
  try {
    await deps.report(outcome);
  } catch {
    deps.log?.warn?.(`compaction ${event.compactionId}: result not reported`);
  }
}
