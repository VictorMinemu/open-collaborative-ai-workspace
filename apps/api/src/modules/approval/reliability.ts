import type { ShadowPrediction } from "@ocw/contracts";

export interface ReliabilityCase {
  at: number;
  approverId: string;
  decisionMs: number;
  approved: boolean;
  edited: boolean;
  execution: "ok" | "error" | "unknown";
  negative: boolean;
  undone: boolean;
  external: boolean;
}

const DAY = 86_400_000;
const Z = 1.959963984540054;

/** Lower 95% Wilson bound, treating the decayed evidence as fractional observations. */
export function evaluateReliability(rows: readonly ReliabilityCase[], now: number) {
  const tally = reliabilityTally(now);
  for (const row of rows) tally.add(row);
  return tally.result();
}

/** Use the same estimator for a small report and a complete, indexed ledger. */
export function reliabilityTally(now: number) {
  let cases = 0;
  let weight = 0;
  let successes = 0;
  let good = 0;
  let earliest = now;
  let latest = 0;
  const approvers = new Set<string>();
  function add(row: ReliabilityCase) {
    cases++;
    const w = 2 ** (-Math.max(0, now - row.at) / (30 * DAY)) * (row.decisionMs < 2000 ? 0.5 : 1);
    weight += w;
    if (row.approved && !row.edited && row.execution === "ok" && !row.negative && !row.undone) {
      good++;
      successes += w;
    }
    if (row.approved) approvers.add(row.approverId);
    earliest = Math.min(earliest, row.at);
    latest = Math.max(latest, row.at);
  }
  function result() {
    const p = weight ? successes / weight : 0;
    const lowerBound = !successes
      ? 0
      : Math.max(
          0,
          (successes + Z ** 2 / 2 - Z * Math.sqrt(weight * p * (1 - p) + Z ** 2 / 4)) / (weight + Z ** 2),
        );
    return {
      cases,
      good,
      weight,
      lowerBound,
      recommend: cases >= 30 && latest - earliest >= 10 * DAY && approvers.size >= 2 && lowerBound >= 0.95,
    };
  }
  return { add, result };
}

export function shadowDaysLeft(since: number, now: number): number {
  return Math.max(0, 14 - Math.floor(Math.max(0, now - since) / DAY));
}

/** Advisory only. Even on day 15 this has no authority to grant, consume or change a rule. Most recent first. */
export function shadowDecision(p: {
  since: number;
  now: number;
  blocked: boolean;
  recent: readonly ReliabilityCase[];
}): ShadowPrediction & { daysLeft: number } {
  const last = p.recent.slice(0, 20);
  const reason = p.blocked
    ? "excluded"
    : p.recent.some((r) => r.external && (r.negative || r.undone))
      ? "external_feedback"
      : last.filter((r) => r.approved && r.execution === "error").length >= 2
        ? "incidents"
        : "eligible";
  return { wouldApprove: reason === "eligible", daysLeft: shadowDaysLeft(p.since, p.now), reason };
}

/** Evidence for a busy bot cannot hide another bot's incidents in the same action category.
 * Rows arrive newest first. A recorded hold stays in force until an administrator can release it. */
export function eligibleForSuggestion(
  rows: readonly (ReliabilityCase & { source: string; held: boolean; predicted: boolean })[],
): boolean {
  if (!rows.some((r) => r.predicted)) return false;
  const samples = new Map<string, { count: number; errors: number }>();
  for (const row of rows) {
    if (row.held || (row.external && (row.negative || row.undone))) return false;
    const sample = samples.get(row.source) ?? { count: 0, errors: 0 };
    if (sample.count >= 20) continue;
    sample.count++;
    if (row.approved && row.execution === "error") sample.errors++;
    if (sample.errors >= 2) return false;
    samples.set(row.source, sample);
  }
  return true;
}
