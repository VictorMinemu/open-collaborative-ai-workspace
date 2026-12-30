import {
  hasChatSecret,
  isSendCheck,
  START_CHECK_LIMITS as LIMITS,
  SendCheckVerdict,
  type StartCheckInput,
  type StartCheckReason,
  StartCheckVerdict,
} from "@ocw/contracts";
import { usageAttempts } from "@ocw/db";
import { and, count, eq, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { derivedId } from "../../lib/derived-id";
import { conflict, HttpError } from "../../lib/errors";
import {
  type ModelGateway,
  ModelUnavailableError,
  PlanTokenUnavailableError,
  type ResolvedModel,
} from "../model-gateway";
import { runOneShot } from "./one-shot";
import { summaryModelFor } from "./titles";

/**
 * ADR-0181: a separate model answers whether a person's own words ask for exactly one Work Zone session, once outside
 * content reached their chat. ADR-0202: the same judge, with its own prompt, for every WhatsApp sent on their words. It has no tools, reads only what the API built, and answers with closed words. The person's
 * own small model answers, else the organization's subscription pool, as for chat titles (ADR-0114): no new provider.
 *
 * It never throws and never says yes by default. No model, a late, cut or malformed answer, a second call for the same
 * message and action: all of them are `unchecked` (for a send, a second call or one past the limit is `repeated`,
 * ADR-0202), and the card decides. Its yes is necessary, never sufficient.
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
/** ADR-0202: a second ask for the same message and action, or one past its limit, never gets a new answer. */
const REPEATED: readonly StartCheckReason[] = ["repeated"];

/**
 * The strict answer, with at most the one code fence models like to add around it. ADR-0202: a send's answer takes only
 * the send's own codes.
 */
export function parseStartVerdict(
  text: string,
  action: "session" | "send" = "session",
): StartCheckVerdict | SendCheckVerdict | null {
  const body = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/u.exec(text)?.[1] ?? text;
  try {
    const schema = action === "send" ? SendCheckVerdict : StartCheckVerdict;
    return schema.safeParse(JSON.parse(body)).data ?? null;
  } catch {
    return null;
  }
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
    const resolved = await beforeAbort(resolve(core, gateway, p, signal), signal);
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
    const verdict = out.incomplete
      ? null
      : parseStartVerdict(out.text, isSendCheck(input) ? "send" : "session");
    return verdict ? verdict.missing : UNCHECKED;
  } catch (err) {
    // A send's second ask is said so (ADR-0202); a session's stays `unchecked`, as ADR-0181 has it.
    if (err instanceof HttpError && (err.code === "already_dispatched" || err.code === "check_limit"))
      return isSendCheck(input) ? REPEATED : UNCHECKED;
    core.log.warn({ code: gateway.classify(err).code, userId: p.userId }, "start check fallback");
    return UNCHECKED;
  }
}

/** The person's small model, else the pool's. Null when there is none. */
async function resolve(
  core: Core,
  gateway: ModelGateway,
  p: StartCheckRequest,
  signal: AbortSignal,
): Promise<ResolvedModel | null> {
  const { organizationId, userId } = p;
  try {
    const own = await core.db.withTenant({ organizationId, userId }, async (tx) => {
      const model = await summaryModelFor(tx, gateway, userId);
      return model && gateway.resolve(tx, model.ref, userId);
    });
    if (own) return own;
  } catch (err) {
    if (!(err instanceof ModelUnavailableError || err instanceof PlanTokenUnavailableError)) throw err;
  }
  const pooled = await gateway.resolvePoolUtility(organizationId, { signal });
  return pooled.ok ? pooled.resolved : null;
}

/** A resolver that does not watch the signal must not hold the person's message either. */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    signal.addEventListener("abort", () => fail(signal.reason), { once: true });
    work.then(done, fail);
  });
}

function textOf(input: StartCheckInput): string {
  const { person, untrusted } = input;
  const proposed = isSendCheck(input)
    ? [input.untrusted.proposed.chat, input.untrusted.proposed.text, ...(input.untrusted.other_chats ?? [])]
    : [input.untrusted.proposed.order];
  return [...person.map((m) => m.text), ...untrusted.shown_to_person.map((m) => m.text), ...proposed].join(
    "\n",
  );
}
