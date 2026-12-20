import { ADAPTIVE_LIMITS, type AdaptiveEvidence, type AdaptiveReason } from "@ocw/contracts";
import { type ReliabilityCase, reliabilityTally } from "./reliability";

const DAY = 86400000;
type EvidenceContext = {
  now: number;
  enrolledAt: number;
  partition: string;
  requesterId: string;
  reviewers: readonly string[];
  lastIncidentAt: number | null;
};
export type AdaptiveObservation = ReliabilityCase & {
  partition: string;
  predictionId: string;
  decisionId: string | null;
  completionId: string | null;
  predictedAt: number;
  decidedAt: number;
  mode: "manual" | "automatic";
  eligible: boolean;
};
const instant = (n: number) => Number.isSafeInteger(n) && n > 0 && n < 8640000000000000;

/** Eligibility is an observation. Dispatch must separately verify an explicit current decision.
 * The reader supplies the complete partition and the last incident across all prior enrollments. */
export function evaluateAdaptiveEvidence(
  c: EvidenceContext,
  rows: Iterable<AdaptiveObservation>,
): AdaptiveEvidence {
  const series = adaptiveAccumulator(c, false);
  for (const row of rows) series.observe(row);
  return series.result();
}

/** The database enforces unique prediction, decision and effect keys. It
 * needs no per-row set. In-memory callers additionally defend against duplicate inputs. */
export function adaptiveAccumulator(c: EvidenceContext, indexed = true) {
  const reviewers = new Set(c.reviewers);
  const dates = new Set<number>(),
    people = new Set<string>();
  const predictions = new Map<string, string>(),
    decisions = new Set<string>(),
    completions = new Set<string>();
  const tally = reliabilityTally(c.now);
  let first = Infinity,
    last = -Infinity;
  let reason: AdaptiveReason | null = null;
  if (
    !instant(c.now) ||
    !instant(c.enrolledAt) ||
    c.enrolledAt > c.now ||
    !c.partition ||
    !c.requesterId ||
    reviewers.has(c.requesterId) ||
    reviewers.size !== c.reviewers.length ||
    reviewers.size > ADAPTIVE_LIMITS.reviewers ||
    (c.lastIncidentAt !== null && (!instant(c.lastIncidentAt) || c.lastIncidentAt > c.now))
  )
    reason = "invalid";
  function observe(row: AdaptiveObservation) {
    if (reason) return;
    if (
      !row.predictionId ||
      row.partition !== c.partition ||
      !instant(row.predictedAt) ||
      row.predictedAt < c.enrolledAt ||
      row.predictedAt > c.now
    ) {
      reason = "invalid";
      return;
    }
    if (row.predictedAt <= (c.lastIncidentAt ?? 0)) return;
    if (!row.approved || row.negative || row.undone || row.edited || row.execution === "error") {
      reason = "veto";
      return;
    }
    if (!row.completionId || row.execution !== "ok" || !instant(row.at)) {
      reason = "unresolved";
      return;
    }
    if (row.at > c.now || row.at < row.predictedAt) {
      reason = "invalid";
      return;
    }
    if (row.mode === "automatic" || !row.eligible || row.external) return;
    if (
      !row.decisionId ||
      !instant(row.decidedAt) ||
      row.decidedAt < row.predictedAt ||
      row.decidedAt > row.at ||
      row.decisionMs !== row.decidedAt - row.predictedAt ||
      !reviewers.has(row.approverId)
    ) {
      reason = "invalid";
      return;
    }
    if (row.at < c.now - ADAPTIVE_LIMITS.windowDays * DAY) return;
    if (!indexed) {
      const occurrence = JSON.stringify([
        row.decisionId,
        row.completionId,
        row.approverId,
        row.at,
        row.predictedAt,
        row.decidedAt,
      ]);
      const seen = predictions.get(row.predictionId);
      if (seen === occurrence) return;
      if (seen || decisions.has(row.decisionId) || completions.has(row.completionId)) {
        reason = "invalid";
        return;
      }
      predictions.set(row.predictionId, occurrence);
      decisions.add(row.decisionId);
      completions.add(row.completionId);
    }
    dates.add(Math.floor(row.at / DAY));
    people.add(row.approverId);
    first = Math.min(first, row.at);
    last = Math.max(last, row.at);
    tally.add(row);
  }
  function result(): AdaptiveEvidence {
    const score = tally.result();
    let limiting = reason;
    if (!limiting) {
      if (score.cases < 30) limiting = "insufficient_cases";
      else if (last - first < ADAPTIVE_LIMITS.elapsedDays * DAY) limiting = "insufficient_period";
      else if (dates.size < ADAPTIVE_LIMITS.distinctDates) limiting = "insufficient_dates";
      else if (people.size < 2) limiting = "insufficient_reviewers";
      else if (c.now - last > ADAPTIVE_LIMITS.freshHours * 3600000) limiting = "stale";
      else limiting = score.recommend ? "eligible" : "insufficient_weight";
    }
    return {
      reason: limiting,
      cases: score.cases,
      dates: dates.size,
      reviewers: people.size,
      firstAt: score.cases ? new Date(first).toISOString() : null,
      lastAt: score.cases ? new Date(last).toISOString() : null,
      lowerBound: score.cases >= 5 ? score.lowerBound : null,
    };
  }
  return { observe, result };
}
