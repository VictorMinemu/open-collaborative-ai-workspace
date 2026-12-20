import { z } from "zod";
import type { PluginRuntimeLike } from "./openclaw-port.js";

/** Enable only after a pinned cell has proved that a steer joins and cannot become a new run. */
export const STEER_SUPPORTED = true;
const Admission = z.object({ dispatchResult: z.object({ deferredToActiveRun: z.literal("steer") }) });
type SteerRequest = {
  runtime: PluginRuntimeLike;
  cfg: unknown;
  accountId: string;
  agentId: string;
  sessionKey: string;
  eventId: string;
  activeEventId: () => string | undefined;
  signal: AbortSignal;
  ctxPayload: Record<string, unknown>;
  tools: readonly string[];
};

/** The admission has its own cancellation scope. It can never abort the original dispatch or deliver a reply. */
export async function steerIntoRun(p: SteerRequest): Promise<"steered" | "declined"> {
  if (p.signal.aborted || p.activeEventId() !== p.eventId) return "declined";
  const cancel = new AbortController();
  const abortSignal = AbortSignal.any([p.signal, cancel.signal, AbortSignal.timeout(15_000)]);
  try {
    const verdict = await Promise.race([
      p.runtime.channel.inbound.dispatch({
        cfg: p.cfg,
        channel: "ocw",
        accountId: p.accountId,
        route: { agentId: p.agentId, dmScope: "main", sessionKey: p.sessionKey },
        ctxPayload: p.ctxPayload,
        toolsAllow: p.tools,
        replyOptions: {
          disableTools: p.tools.length === 0,
          queueModeOverride: "steer",
          abortSignal,
          onAgentRunStart: () => cancel.abort(),
        },
        delivery: { deliver: async () => {}, onError: () => cancel.abort() },
        replyPipeline: {},
        record: { onRecordError: () => cancel.abort() },
      }),
      new Promise<undefined>((resolve) => {
        if (abortSignal.aborted) resolve(undefined);
        else abortSignal.addEventListener("abort", () => resolve(undefined), { once: true });
      }),
    ]);
    if (!abortSignal.aborted && Admission.safeParse(verdict).success) return "steered";
  } catch {
    /* The API owns fallback and retries, never the cell. */
  }
  cancel.abort();
  return "declined";
}
