import type { MessageResearch } from "@ocw/contracts";
import { numberReport, plainEvidence, type ResearchSource, stripReportLinks } from "./research-report";

type Question = { id: string; text: string };
type CheckedNote = { subQuestionId: string; source: number; quote: string; finding: string };
export type PartialReason = NonNullable<MessageResearch["partial"]>["reason"];

/** A stopped or exhausted run needs no more calls to the model or the web. Use only previously checked notes. */
export function composePartialReport(
  reason: PartialReason,
  plan: readonly Question[],
  notes: readonly CheckedNote[],
  sources: readonly ResearchSource[],
) {
  let removed = 0;
  const plain = (text: string) => {
    const result = stripReportLinks(plainEvidence(text));
    removed += result.removed;
    return result.text;
  };
  const covered = new Set(notes.map((n) => n.subQuestionId));
  const open = plan.filter((q) => !covered.has(q.id));
  let verified = 0;
  const findings = notes.map((n) => {
    const finding = plain(n.finding) || "See the cited source.";
    const before = removed;
    const quote = plain(n.quote);
    // A source link is still useful when we cannot show the exact quotation that was checked.
    if (removed !== before || !quote) return `- Supported: ${finding} [S${n.source}]`;
    verified++;
    return `- Verified: ${finding} “${quote}” [S${n.source}]`;
  });
  const body = [
    "## Summary",
    reason === "stopped"
      ? "Research was stopped. This report contains the evidence recorded so far."
      : `Research reached its limit for ${reason}. This report contains the evidence recorded so far.`,
    "## Findings",
    findings.join("\n") || "No verified findings were recorded.",
    "## Contradictions",
    "The contradiction review was incomplete.",
    "## Unresolved",
    open.map((q) => `- ${plain(q.text)}`).join("\n") ||
      (!plan.length ? "Research stopped before a plan was recorded." : "No questions left without a note."),
  ].join("\n\n");
  return numberReport(
    body,
    sources,
    { verified, supported: notes.length - verified, inferred: 0, unresolved: open.length },
    removed,
  );
}
