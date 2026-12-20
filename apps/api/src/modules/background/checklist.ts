import type { CheckedReference, FollowUpTerms } from "@ocw/contracts";

type Prior = { criterionId: string; outcome: string; sourceVersion: string | null; humanConfirmed: boolean };
type Check = {
  criterionId: string;
  outcome: "pending" | "review" | "met";
  humanConfirmed: boolean;
  reference: CheckedReference | null;
};
/** The referenced fact, never the assessment’s confidence or prose, proves a deterministic criterion.
 * A person's decision survives a repeat of the same evidence only. */
export function checklist(
  criteria: FollowUpTerms["criteria"],
  fact: { reference: CheckedReference | null; matched: boolean },
  prior: Prior[],
): Check[] {
  const { reference } = fact;
  return criteria.map(({ id: criterionId, test }) => {
    const previous = prior.find((item) => item.criterionId === criterionId);
    const same = !!reference && previous?.sourceVersion === reference.version;
    if (same && previous?.humanConfirmed)
      return {
        criterionId,
        reference,
        outcome: previous.outcome === "met" ? "met" : "pending",
        humanConfirmed: true,
      };
    const changed =
      !!previous?.sourceVersion && !same && (previous.outcome === "met" || previous.humanConfirmed);
    const outcome = changed
      ? "review"
      : !reference
        ? "pending"
        : test === "review"
          ? "review"
          : fact.matched
            ? "met"
            : "pending";
    return { criterionId, reference, outcome, humanConfirmed: false };
  });
}
