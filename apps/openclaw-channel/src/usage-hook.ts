import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { z } from "zod";
import { AgentAggregateUsage } from "./agent-channel-protocol.js";
import type { ToolGuard } from "./tool-guard.js";

// Deliberately omit prompts, assistant texts and all other hook fields.
const Attempt = z.object({
  provider: z.string(),
  model: z.string(),
  usage: z.object({
    input: z.number().optional(),
    output: z.number().optional(),
    cacheRead: z.number().optional(),
    reasoningTokens: z.number().optional(),
  }),
});
const clamp = (n = 0) => Math.min(2_000_000_000, Math.max(0, Math.floor(n)));
export function toAgentTurnUsage(event: unknown): AgentAggregateUsage | undefined {
  const attempt = Attempt.safeParse(event);
  if (!attempt.success) return;
  const { provider, model, usage } = attempt.data;
  const cachedInputTokens = clamp(usage.cacheRead);
  const result = AgentAggregateUsage.safeParse({
    provider,
    modelId: model,
    inputTokens: clamp(clamp(usage.input) + cachedInputTokens),
    outputTokens: clamp(usage.output),
    cachedInputTokens,
    reasoningTokens: clamp(usage.reasoningTokens),
  });
  return result.data;
}

// OpenClaw 2026.9.7 fires llm_input without awaiting the hook, and llm_output
// reports state.attemptUsage. It cannot attest to one provider request per pair.
// Correlation prevents an output landing on the next turn of this session.
const Observation = z.object({
  runId: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256),
  provider: z.string().min(1).max(80),
  model: z.string().min(1).max(200),
});
function observation(event: unknown) {
  const result = Observation.safeParse(event);
  if (!result.success) return;
  const { runId, sessionId, provider, model } = result.data;
  return JSON.stringify([runId, sessionId, provider, model]);
}
const MAX_ACTIVE = 128;
export function createTurnUsage() {
  const seen = new Map<string, Set<string>>();
  const attempts = new Map<string, { total: AgentAggregateUsage; maxOutput: number }>();
  return {
    started(eventId: string | undefined, event: unknown) {
      const key = observation(event);
      if (!eventId || !key) return;
      const keys = seen.get(eventId) ?? new Set<string>();
      if (keys.size >= MAX_ACTIVE || (!seen.has(eventId) && seen.size >= MAX_ACTIVE)) return;
      keys.add(key);
      seen.set(eventId, keys);
    },
    finished(eventId: string | undefined, event: unknown) {
      const key = observation(event);
      if (!eventId || !key || !seen.get(eventId)?.delete(key)) return;
      this.record(eventId, event);
      const attempt = attempts.get(eventId);
      if (attempt) attempt.total.capability = "aggregate";
    },
    record(eventId: string | undefined, event: unknown) {
      if (!eventId) return;
      const a = toAgentTurnUsage(event);
      if (!a) return;
      const prev = attempts.get(eventId);
      if (!prev) {
        if (attempts.size >= MAX_ACTIVE) return;
        attempts.set(eventId, { total: a, maxOutput: a.outputTokens });
        return;
      }
      const { total } = prev;
      if (a.outputTokens >= prev.maxOutput) {
        total.provider = a.provider;
        total.modelId = a.modelId;
        prev.maxOutput = a.outputTokens;
      }
      for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens"] as const)
        total[key] = clamp(total[key] + a[key]);
    },
    take(eventId: string) {
      const total = attempts.get(eventId)?.total;
      attempts.delete(eventId);
      seen.delete(eventId);
      return total;
    },
  };
}
// OpenClaw loads a separate prepared plugin registry for a turn. Keep one accumulator across registries.
const KEY = Symbol.for("ocw.openclaw-channel.turn-usage");
const registry = globalThis as typeof globalThis & { [KEY]?: ReturnType<typeof createTurnUsage> };
registry[KEY] ??= createTurnUsage();
export const turnUsage = registry[KEY];
export function registerUsageHook(api: OpenClawPluginApi, guard: ToolGuard) {
  api.on("llm_input", (event, ctx) =>
    turnUsage.started(guard.activeTurn(ctx.sessionKey ?? "")?.eventId, event),
  );
  api.on("llm_output", (event, ctx) =>
    turnUsage.finished(guard.activeTurn(ctx.sessionKey ?? "")?.eventId, event),
  );
}
