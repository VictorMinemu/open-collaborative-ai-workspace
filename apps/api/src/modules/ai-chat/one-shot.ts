import { GROWTH_LIMITS, PULSE_JUDGE_LIMITS, START_CHECK_LIMITS } from "@ocw/contracts";
import { streamText } from "ai";
import type { ResolvedModel } from "../model-gateway";
import {
  type BuildInput,
  buildModelMessages,
  type GrowthBuildInput,
  type MeetingBuildInput,
  type PulseCheckBuildInput,
  type StartCheckBuildInput,
} from "./build-model-messages";
import { type InvocationBilling, observedModel } from "./observed-model";
import type { ReportedUsage } from "./usage";

/**
 * One model call that is not a chat answer (Phase 07.6, ADR-0018): a Work Zone session's memory summary, or a person's
 * digest summary (07.6-13, opt-in, metered by the digest module), or an agent chat's title and emoji (07.23-17, D-04,
 * metered by `agent-chat-titles.ts`). Like the AI chat title
 * call (titles.ts), it is one of the three doors to the AI SDK (guard.test.ts): the prompt comes only from
 * `buildModelMessages` (a non-chat purpose), the model only from the gateway (`ResolvedModel`, never a string id), no
 * tools, no retries, under a deadline. Both callers call it outside any transaction (a slow provider never holds a
 * pooled connection or a row lock; 07.6 review C HI-01), a digest summary under a shorter deadline. The caller meters
 * it (`recordStandaloneUsage`) in its own transaction, before anything that could still fail.
 * Errors carry no prompt text out of here: the SDK's default error handler is silenced (P-10).
 */
export async function runOneShot(
  resolved: ResolvedModel,
  build:
    | (BuildInput & { purpose: "session_summary" | "digest_summary" | "agent_chat_title" })
    | GrowthBuildInput
    | MeetingBuildInput
    | StartCheckBuildInput
    | PulseCheckBuildInput,
  opts: { timeoutMs: number; signal?: AbortSignal; billing?: InvocationBilling },
): Promise<{ text: string; usage: ReportedUsage | null; promptText: string; incomplete?: true }> {
  // A string id would route through the metered Vercel AI Gateway (P-04): never.
  if (typeof resolved.model === "string") throw new Error("model gateway returned a string model id");
  const meeting = "ranges" in build;
  if (meeting && (!opts.billing?.first || opts.billing.producer !== build.purpose))
    throw new Error("A meeting call requires an authorized reservation");
  const prompt = buildModelMessages(build);
  if (prompt.messages.length === 0) throw new Error("nothing to send");
  /** ADR-0181, ADR-0198: the smallest answers of all, under their own caps. */
  const check =
    build.purpose === "start_check"
      ? START_CHECK_LIMITS
      : build.purpose === "pulse_check"
        ? PULSE_JUDGE_LIMITS
        : null;
  const review = build.purpose === "memory_review" || build.purpose === "skill_evaluation";
  // A member's own plan never runs a review; the organization's subscription pool does (ADR-0115), bounded by the
  // output byte cap below because the plan route rejects `max_output_tokens`.
  if (
    review &&
    !resolved.pool &&
    (resolved.ref.backend === "chatgpt_plan" || !resolved.allowsMaxOutputTokens)
  )
    throw new Error("Unsupported review backend");
  const deadline = AbortSignal.timeout(
    review ? Math.min(opts.timeoutMs, GROWTH_LIMITS.timeoutMs) : opts.timeoutMs,
  );
  const controller = new AbortController();
  const abort = AbortSignal.any([deadline, controller.signal, ...(opts.signal ? [opts.signal] : [])]);
  const caps = review ? GROWTH_LIMITS : check;
  const promptText = meeting
    ? ""
    : [prompt.instructions, ...prompt.messages.map((m) => String(m.content))].join("\n");
  let text = "";
  let usage: ReportedUsage | null = null;
  let error: unknown = null;
  let finished = false;
  let bytes = 0;
  try {
    const result = streamText({
      ...(caps && resolved.allowsMaxOutputTokens ? { maxOutputTokens: caps.outputTokens } : {}),
      model: opts.billing ? observedModel(resolved, opts.billing) : resolved.model,
      ...(meeting
        ? {
            telemetry: { isEnabled: false, recordInputs: false, recordOutputs: false },
            ...(resolved.allowsMaxOutputTokens && prompt.maxOutputTokens
              ? { maxOutputTokens: prompt.maxOutputTokens }
              : {}),
          }
        : {}),
      instructions: prompt.instructions,
      messages: prompt.messages,
      abortSignal: abort,
      maxRetries: 0,
      providerOptions: resolved.providerOptions,
      // The default handler console.error()s the error object, which carries the prompt (P-10).
      onError: () => {},
    });
    for await (const part of result.stream) {
      if (part.type === "text-delta") {
        if (caps || meeting) bytes += Buffer.byteLength(part.text);
        if (meeting && bytes > 65536) {
          controller.abort();
          throw new RangeError("Meeting output is too large");
        }
        if (caps && bytes > caps.outputBytes) {
          controller.abort();
          break;
        }
        text += part.text;
      } else if (caps && part.type.startsWith("tool-")) {
        controller.abort();
        break;
      } else if (part.type === "finish") {
        finished = part.finishReason === "stop";
        usage = {
          inputTokens: part.totalUsage.inputTokens,
          outputTokens: part.totalUsage.outputTokens,
          cachedInputTokens: part.totalUsage.inputTokenDetails?.cacheReadTokens,
          reasoningTokens: part.totalUsage.outputTokenDetails?.reasoningTokens,
        };
      } else if (part.type === "error") error ??= part.error;
      else if (part.type === "abort") error ??= new DOMException("aborted", "AbortError");
    }
    if (abort.aborted) throw new DOMException("one-shot deadline", "TimeoutError");
    if (error !== null) throw error;
    if (meeting && !finished) throw new Error("Incomplete meeting response");
    if (caps && !finished) return { text, usage, promptText, incomplete: true };
    return { text, usage, promptText };
  } catch (error) {
    // An interrupted review still needs its own usage record. Neither a partial object nor a provider
    // exception (which can contain the request) is ever handed to a parser or a job log.
    if (review) return { text, usage, promptText, incomplete: true };
    throw error;
  }
}
