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

const inApp = (href: string) => /^\/(?![/\\])[^\s()<>\\]*$/u.test(href);

/** A message of Pulse: the agent's words, and links the API made to what it is about. */
export function pulseMessage(p: Pick<PulsePending, "message">, links: readonly PulseLink[]): string {
  const shown = links.filter((l) => inApp(l.href)).slice(0, LINKS_MAX);
  return [
    inertWords(p.message ?? ""),
    ...(shown.length
      ? [
          shown
            .map((l) => `[${inertWords(cutChars(l.title.replace(/\s+/gu, " "), 80).text)}](${l.href})`)
            .join(" · "),
        ]
      : []),
  ].join("\n\n");
}
