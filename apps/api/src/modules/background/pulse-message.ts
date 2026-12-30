import type { PulsePending } from "@ocw/contracts";
import { cutChars } from "../artifact";
import { defuseMentions, inertMarkdown } from "../automation";

/** Where a thing of Tandem opens. Only the API writes these: a link of the agent's own never leaves as one. */
export interface PulseLink {
  title: string;
  href: string;
}

const LINKS_MAX = 3;

/** U+2060: invisible, and never part of an address. GFM links a bare one after resolving escapes, so `\\` is no use. */
const WORD_JOINER = "\u2060";

/** The agent's words as typed: no link, picture, heading, mention or mark-up of theirs works, bare web addresses included. */
export function inertWords(text: string): string {
  return defuseMentions(inertMarkdown(text))
    .replace(/:\/\//gu, `:${WORD_JOINER}//`)
    .replace(/(www)\./giu, `$1${WORD_JOINER}.`)
    .replace(/^(\s*)([#|=]|-{3,})/gmu, "$1\\$2");
}

/** Not one of the labels that ADR-0150 reads as text: a yes covers nothing of what stands in such a block. */
const UNFINISHED = "draft";

/** The exact text, whole: what the person says yes to is what they see. No fence inside it can close this one. */
function plainBlock(text: string, label: "text" | typeof UNFINISHED): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/gu)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${label}\n${text}\n${fence}`;
}

const inApp = (href: string) => /^\/(?![/\\])[^\s()<>\\]*$/u.test(href);

/** A message of Pulse: the agent's words, a draft apart, and links the API made to what it is about. */
export function pulseMessage(
  p: Pick<PulsePending, "message" | "draft" | "gaps">,
  links: readonly PulseLink[],
): string {
  const shown = links.filter((l) => inApp(l.href)).slice(0, LINKS_MAX);
  return [
    inertWords(p.message ?? ""),
    ...(p.draft ? [plainBlock(p.draft, p.gaps.length ? UNFINISHED : "text")] : []),
    ...(shown.length
      ? [
          shown
            .map((l) => `[${inertWords(cutChars(l.title.replace(/\s+/gu, " "), 80).text)}](${l.href})`)
            .join(" · "),
        ]
      : []),
  ].join("\n\n");
}
