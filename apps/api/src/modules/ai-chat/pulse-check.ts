import {
  hasChatSecret,
  PULSE_JUDGE_LIMITS as LIMITS,
  PulseFirstRead,
  type PulseJudgeInput,
  PulseSecondLook,
} from "@ocw/contracts";
import type { Core } from "../../core";
import { derivedId } from "../../lib/derived-id";
import type { ModelGateway } from "../model-gateway";
import { runOneShot } from "./one-shot";
import { smallModelFor, strictAnswer } from "./small-model";

/**
 * ADR-0198: the two small questions of Pulse, each answered with one closed word: whether what is new deserves waking the
 * agent now, and whether its message would be sent by a sensible colleague. No tools and no history; the answer decides
 * nothing the API does not check afterwards.
 *
 * It never throws. No model, a late, cut or malformed answer, a secret in the text: null, and the caller says what that
 * means.
 */

const CHECK_NS = "7c0d9b1e-52f4-4a86-8f13-6a2e90c4d751";

export interface PulseCheckRequest {
  organizationId: string;
  userId: string;
  /** What is asked about: the wake, or the person's Pulse. */
  subjectId: string;
  /** One answer per subject and occasion: asking again until the answer pleases is not possible. */
  occasion: string;
  input: PulseJudgeInput;
}
export type PulseVerdict = "now" | "later" | "send" | "wait";
export type PulseJudge = (p: PulseCheckRequest) => Promise<PulseVerdict | null>;

export async function judgePulse(
  core: Core,
  gateway: ModelGateway,
  p: PulseCheckRequest,
  timeoutMs: number = LIMITS.timeoutMs,
): Promise<PulseVerdict | null> {
  // The same rule as every other prompt: a secret never leaves for a provider.
  if (hasChatSecret(textOf(p.input))) return null;
  const until = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const resolved = await smallModelFor(core, gateway, p, signal);
    if (!resolved) return null;
    const out = await runOneShot(
      resolved,
      { purpose: "pulse_check", input: p.input },
      {
        billing: {
          core,
          organizationId: p.organizationId,
          userId: p.userId,
          producer: "pulse_check",
          executionKey: derivedId(CHECK_NS, p.subjectId, `${p.input.ask}:${p.occasion}`),
          grantId: p.subjectId,
        },
        timeoutMs: Math.max(1, until - Date.now()),
        signal,
      },
    );
    if (out.incomplete) return null;
    const shape = p.input.ask === "first_read" ? PulseFirstRead : PulseSecondLook;
    return shape.safeParse(strictAnswer(out.text)).data?.verdict ?? null;
  } catch (err) {
    core.log.warn({ code: gateway.classify(err).code, ask: p.input.ask }, "pulse check fallback");
    return null;
  }
}

function textOf(input: PulseJudgeInput): string {
  return (
    input.ask === "first_read"
      ? input.items.flatMap((i) => [i.text, i.words ?? ""])
      : [
          ...input.about.map((i) => i.text),
          ...input.said.map((s) => s.text),
          ...input.matters.flatMap((m) => [m.what, m.why ?? ""]),
          input.message,
          input.draft ?? "",
          ...input.gaps,
          ...input.earlier.flatMap((m) => [m.text, m.answer ?? ""]),
        ]
  ).join("\n");
}
