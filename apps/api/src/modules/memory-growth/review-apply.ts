import type { GrowthReason } from "@ocw/contracts";
import { memoryGrowthSteps, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { AuthzDeniedError } from "../organization";
import { prepareGrowthCall, refuse } from "./claims";
import type { Dispatched } from "./dispatch";
import type { GrowthRun, ReviewPass } from "./evidence";
import type { GrowthDeps } from "./index";
import { type ReviewData, reviewAnswer, reviewRecipe } from "./review-request";

export type ReviewReply = Dispatched<ReviewData>;
/** Client payloads never enter this method. Require one accounted, successfully
 * validated response and rebuild its exact prompt from the original authorities. */
export async function checkedReview(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  purpose: ReviewPass,
  reply: ReviewReply,
) {
  const check = await prepareGrowthCall(tx, deps, run, reviewRecipe(purpose), true);
  if (!check.ok) return refuse(check.reason === "no_sources" ? "source_changed" : check.reason);
  if (check.digest !== reply.digest || reply.steps.length !== 1 || reply.answers.length !== 1)
    return refuse("source_changed");
  const t = memoryGrowthSteps;
  const [step] = await tx
    .select({ id: t.id })
    .from(t)
    .where(
      and(
        eq(t.id, reply.steps[0]!.id),
        eq(t.runId, run.id),
        eq(t.purpose, purpose),
        eq(t.state, "completed"),
        eq(t.sourceDigest, check.digest),
      ),
    )
    .for("update");
  if (!step || check.live.run.state !== "running") return refuse("interrupted");
  const data = check.prepared.data;
  const answer = reviewAnswer(data.input, reply.answers[0]!);
  if (!answer) return refuse("invalid_output");
  return { ok: true as const, answer, data, run: check.live.run, stepId: step.id };
}

export function writeRefusal(error: unknown) {
  if (error instanceof AuthzDeniedError) return refuse("access_lost");
  if (!(error instanceof HttpError)) throw error;
  const reason: GrowthReason =
    error.statusCode === 409
      ? "conflict"
      : error.statusCode === 403 || error.statusCode === 404
        ? "access_lost"
        : error.code === "secret_detected" || error.code === "invalid_review"
          ? "unsafe"
          : "limit";
  return refuse(reason);
}
