import type { AgentChannelChatTitleResult, AgentChatTitleEvent } from "./agent-channel-protocol.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { toAgentTurnUsage } from "./usage-hook.js";

/**
 * ADR-0156: the name of a chat, asked of the bot's own model with OpenClaw's host-owned completion
 * (`runtime.llm.complete`): the credential stays with OpenClaw, its only holder, and is refreshed only there. It is not
 * a turn: no session, no tools, no memory, nothing posted. `agentId` picks the bot's model and sign-in, which
 * the base config allows this plugin alone (`plugins.entries.ocw.llm.allowAgentIdOverride`).
 *
 * One at a time, so a batch of old chats never competes with the turns people wait for. The text is the API's to judge;
 * errors are answered as "nothing" and logged by id only (a provider error can quote the prompt).
 */
export type LlmComplete = (params: {
  messages: Array<{ role: "user"; content: string }>;
  systemPrompt: string;
  agentId: string;
  purpose: string;
  signal: AbortSignal;
}) => Promise<{
  text: string;
  provider: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
}>;

export const TITLE_TIMEOUT_MS = 60_000;
const TITLE_TEXT_MAX = 500;

export type ChatTitler = { title(event: AgentChatTitleEvent): Promise<AgentChannelChatTitleResult> };

export function createChatTitler(opts: {
  complete: LlmComplete;
  signal: AbortSignal;
  timeoutMs?: number;
  log?: { info?: (m: string) => void; warn?: (m: string) => void };
}): ChatTitler {
  let last: Promise<unknown> = Promise.resolve();

  async function ask(event: AgentChatTitleEvent): Promise<AgentChannelChatTitleResult> {
    const ids = { conversationId: event.conversationId, agentId: event.agentId };
    try {
      const out = await opts.complete({
        messages: [{ role: "user", content: event.prompt }],
        systemPrompt: event.instructions,
        agentId: openClawAgentIdFor(event.agentId),
        purpose: "chat-title",
        signal: AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? TITLE_TIMEOUT_MS)]),
      });
      const usage = toAgentTurnUsage({
        provider: out.provider,
        model: out.model,
        usage: {
          input: out.usage?.inputTokens,
          output: out.usage?.outputTokens,
          cacheRead: out.usage?.cacheReadTokens,
        },
      });
      const text = out.text.trim().slice(0, TITLE_TEXT_MAX);
      opts.log?.info?.(`chat title ${event.requestId}: ${text ? "answered" : "empty"}`);
      return { ...ids, text: text || null, ...(usage ? { usage } : {}) };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      opts.log?.warn?.(
        `chat title ${event.requestId}: failed (${typeof code === "string" && /^[A-Z_]{1,60}$/.test(code) ? code : "error"})`,
      );
      return { ...ids, text: null };
    }
  }

  return {
    title(event) {
      const run = last.then(() => ask(event));
      last = run;
      return run;
    },
  };
}
