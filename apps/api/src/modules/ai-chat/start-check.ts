import {
  hasChatSecret,
  START_CHECK_LIMITS as LIMITS,
  type StartCheckInput,
  type StartCheckReason,
  StartCheckVerdict,
} from "@ocw/contracts";
import { usageAttempts } from "@ocw/db";
import { and, count, eq, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { derivedId } from "../../lib/derived-id";
import { conflict } from "../../lib/errors";
import type { ModelGateway } from "../model-gateway";
import { runOneShot } from "./one-shot";
import { smallModelFor, strictAnswer } from "./small-model";

/**
 * ADR-0181: a separate model answers whether a person's own words ask for exactly one Work Zone session, once outside
 * content reached their chat. It has no tools, reads only what the API built, and answers with closed words. The person's
 * own small model answers, else the organization's subscription pool, as for chat titles (ADR-0114): no new provider.
 *
 * It never throws and never says yes by default. No model, a late, cut or malformed answer, a second call for the same
 * message and action: all of them are `unchecked`, and the card decides. Its yes is necessary, never sufficient.
 */

const CHECK_NS = "3f1a8c52-6d4b-4e0f-9a57-2b8e1c7d9f30";

export interface StartCheckRequest {
  organizationId: string;
  userId: string;
  messageId: string;
  actionHash: string;
  input: StartCheckInput | null;
}
export type StartJudge = (p: StartCheckRequest) => Promise<readonly StartCheckReason[]>;

const UNCHECKED: readonly StartCheckReason[] = ["unchecked"];

/** The strict answer, with at most the one code fence models like to add around it. */
export function parseStartVerdict(text: string): StartCheckVerdict | null {
  return StartCheckVerdict.safeParse(strictAnswer(text)).data ?? null;
}

export async function judgeStart(
  core: Core,
  gateway: ModelGateway,
  p: StartCheckRequest,
  timeoutMs: number = LIMITS.timeoutMs,
): Promise<readonly StartCheckReason[]> {
  const { input } = p;
  // The same rule as every other prompt: a secret never leaves for a provider.
  if (!input || hasChatSecret(textOf(input))) return UNCHECKED;
  const until = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const resolved = await smallModelFor(core, gateway, p, signal);
    if (!resolved) return UNCHECKED;
    const out = await runOneShot(
      resolved,
      { purpose: "start_check", input },
      {
        billing: {
          core,
          organizationId: p.organizationId,
          userId: p.userId,
          producer: "start_check",
          // One answer per message and action: asking again until a yes comes is not possible.
          executionKey: derivedId(CHECK_NS, p.messageId, p.actionHash),
          grantId: p.messageId,
          authorize: async (tx) => {
            await tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`start_check:${p.organizationId}:${p.messageId}`}, 0))`,
            );
            const [used] = await tx
              .select({ n: count() })
              .from(usageAttempts)
              .where(
                and(
                  eq(usageAttempts.producer, "start_check"),
                  eq(usageAttempts.grantId, p.messageId),
                  ne(usageAttempts.state, "cancelled"),
                ),
              );
            if ((used?.n ?? 0) >= LIMITS.perMessage)
              throw conflict("Too many checks for one message", "check_limit");
          },
        },
        timeoutMs: Math.max(1, until - Date.now()),
        signal,
      },
    );
    const verdict = out.incomplete ? null : parseStartVerdict(out.text);
    return verdict ? verdict.missing : UNCHECKED;
  } catch (err) {
    core.log.warn({ code: gateway.classify(err).code, userId: p.userId }, "start check fallback");
    return UNCHECKED;
  }
}

function textOf({ person, untrusted }: StartCheckInput): string {
  const { shown_to_person, proposed } = untrusted;
  return [...person.map((m) => m.text), ...shown_to_person.map((m) => m.text), proposed.order].join("\n");
}
