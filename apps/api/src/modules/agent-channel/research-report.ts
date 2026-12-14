import type { MessageResearch } from "@ocw/contracts";
import { checkReportQuotes, normQuote, OMITTED_LINK } from "./research-quotes";

export type ResearchSource = MessageResearch["sources"][number] & { text?: string };
export type ResearchReport = Pick<MessageResearch, "sources" | "counts" | "removedLinks"> & {
  body: string;
  cited: number[];
};
export class InvalidReport extends Error {}

export function researchSlug(question: string): string {
  return (
    question
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+/u, "")
      .slice(0, 60)
      .replace(/-+$/u, "") || "report"
  );
}

const headings = ["Summary", "Findings", "Contradictions", "Unresolved"];
type Level = keyof MessageResearch["counts"];
function sectionsOf(input: string) {
  const sections: string[] = [];
  for (const line of input.trim().split("\n")) {
    const title = /^#{1,6}\s+(.+?)\s*$/u.exec(line.trim());
    if (title) {
      if (title[1]?.toLowerCase() !== headings[sections.length]?.toLowerCase())
        throw new InvalidReport(
          "Use Summary, Findings, Contradictions and Unresolved headings in order. The server supplies Sources.",
        );
      sections.push("");
    } else if (!sections.length) {
      throw new InvalidReport("Begin the report with ## Summary.");
    } else {
      sections[sections.length - 1] += `${line}\n`;
    }
  }
  if (sections.length < 3 || sections.slice(0, 3).some((s) => !s.replaceAll(OMITTED_LINK, "").trim()))
    throw new InvalidReport("Include a summary, labelled findings and a contradiction review.");
  return [
    sections[0]!.trim(),
    sections[1]!.trim(),
    sections[2]!.trim(),
    sections[3]?.trim() || "Nothing open.",
  ] as const;
}

/** Only labels are kept from Markdown links. Skip the entire destination even if it contains
 * balanced parentheses, and keep a linked source id intact for the task-scoped lookup below. */
export function stripReportLinks(input: string, omission = "") {
  let removed = 0;
  const decoded = input
    .replace(/\p{Cf}/gu, "")
    .replace(
      /\\([:/])|&(?:#0*58|#x0*3a|colon|#0*47|#x0*2f|sol);/giu,
      (part, escaped?: string) => escaped ?? (/(?:58|3a|colon);$/iu.test(part) ? ":" : "/"),
    )
    .replace(/^[ \t]{0,3}\[[^[\]\n]+\]:[ \t]*(?:\n[ \t]*)?[^\n]+/gmu, () => {
      removed++;
      return "";
    });
  const links = /!?\[([^[\]\n]*)\]\(/gu;
  let offset = 0;
  let clean = "";
  for (let match = links.exec(decoded); match; match = links.exec(decoded)) {
    let end = links.lastIndex;
    let depth = 1;
    for (; depth > 0 && end < decoded.length && decoded[end] !== "\n"; end++) {
      if (decoded[end] === "\\" && end + 1 < decoded.length) end++;
      else if (decoded[end] === "(") depth++;
      else if (decoded[end] === ")") depth--;
    }
    links.lastIndex = end;
    if (depth) continue;
    const label = match[1]!;
    const display = /^[sS]\s*\d+$/u.test(label) ? `[${label}]` : `${label}${omission}`;
    clean += `${decoded.slice(offset, match.index)}${display}`;
    offset = end;
    removed++;
  }
  const text = (clean + decoded.slice(offset)).replace(
    /<?(?:\b(?:https?|ftp):(?:\/\/)?|\/\/|\bwww\.|\b(?:javascript|data|mailto):)(?:(?!\[\s*[Ss]?\s*\d+\])[^\s<>"'])+>?/giu,
    () => {
      removed++;
      return omission;
    },
  );
  return { text, removed };
}

export function plainEvidence(input: string): string {
  return input
    .replace(/\s+/gu, " ")
    .replaceAll("[", "［")
    .replaceAll("]", "］")
    .replaceAll("#", "＃")
    .replaceAll("@", "＠")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .trim();
}

/** Public metadata is deliberately projected field by field: cached page text never leaves this function. */
export function numberReport(
  body: string,
  known: readonly ResearchSource[],
  counts: MessageResearch["counts"],
  removedLinks: number,
): ResearchReport {
  const byId = new Map(known.map((source) => [source.n, source]));
  const numbers = new Map<number, number>();
  const sources: MessageResearch["sources"] = [];
  // Pre-numbered or malformed citations must never become valid links after another id is numbered.
  if (/\[\s*\d+\s*\]/u.test(body))
    throw new InvalidReport("Use source ids such as [S1], never numbered citations.");
  const numbered = body.replace(/\[([sS]\s*\d+)\]/gu, (_whole, id: string) => {
    const n = Number(id.slice(1));
    const source = byId.get(n);
    if (!source || !/^S[1-9]\d{0,3}$/u.test(id))
      throw new InvalidReport("Cite only source ids returned in this research task.");
    if (!numbers.has(n)) {
      const index = numbers.size + 1;
      if (index > 240) throw new InvalidReport("Cite at most 240 sources.");
      numbers.set(n, index);
      const { title, host, url, archivedAt } = source;
      sources.push({ n: index, title, host, url, ...(archivedAt ? { archivedAt } : {}) });
    }
    return `[${numbers.get(n)}]`;
  });
  const links = sources.map(
    (s) =>
      `[${s.n}] ${plainEvidence(stripReportLinks(s.title).text) || s.host}${s.archivedAt ? ` (archived ${s.archivedAt.slice(0, 10)})` : ""} <${new URL(s.url).href}>`,
  );
  return {
    body: `${numbered}\n\n## Sources\n\n${links.join("\n\n") || "None."}`,
    sources,
    cited: [...numbers.keys()],
    counts,
    removedLinks,
  };
}

export function composeResearchReport(input: string, sources: readonly ResearchSource[]): ResearchReport {
  const clean = stripReportLinks(input, OMITTED_LINK);
  const [summary, findings, contradictions, unresolved] = sectionsOf(clean.text);
  const normalized = new Map(sources.map((s) => [s.n, normQuote(s.text ?? "")]));
  const counts: MessageResearch["counts"] = { verified: 0, supported: 0, inferred: 0, unresolved: 0 };
  const lines = findings
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const item = /^\s*[-*+]\s+(verified|supported|inferred|unresolved):\s+(.+)$/iu.exec(line);
      if (!item)
        throw new InvalidReport(
          "Use one finding per bullet, starting with Verified:, Supported:, Inferred: or Unresolved:.",
        );
      let level = item[1]!.toLowerCase() as Level;
      const content = item[2]!.trim();
      if (
        !content.replaceAll(OMITTED_LINK, "").trim() ||
        (level !== "unresolved" && !/\[S[1-9]\d{0,3}\]/u.test(content))
      )
        throw new InvalidReport("Cite a task source for every finding except unresolved items.");
      const checked = checkReportQuotes(content, normalized);
      // A claim cannot become verified just because the writer chose that label.
      if (level === "verified" && (!checked.verified || checked.invalid)) level = "unresolved";
      counts[level]++;
      return `- ${level[0]!.toUpperCase()}${level.slice(1)}: ${checked.text}`;
    });
  const parts = [summary, lines.join("\n"), contradictions, unresolved].map(
    (s, i) => `## ${headings[i]}\n\n${i === 1 ? s : checkReportQuotes(s, normalized).text}`,
  );
  return numberReport(parts.join("\n\n"), sources, counts, clean.removed);
}
