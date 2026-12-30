import type { PulsePending } from "@ocw/contracts";
import { inertMarkdown } from "../automation";

/** Where a thing of Tandem opens. Only the API writes these: a link of the agent's own never leaves as one. */
export interface PulseLink {
  title: string;
  href: string;
}

const LINKS_MAX = 3;

/** The agent's words as typed: no link, picture, heading or mark-up of theirs works, bare addresses included. */
export function inertWords(text: string): string {
  return inertMarkdown(text)
    .replace(/\b(https?):(?=\/\/)/giu, "$1\\:")
    .replace(/\b(www)\./giu, "$1\\.")
    .replace(/@/gu, "\\@")
    .replace(/^(\s*)([#|=]|-{3,})/gmu, "$1\\$2");
}

/** The exact text, whole: what the person says yes to is what they see. No fence inside it can close this one. */
function plainBlock(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/gu)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

const inApp = (href: string) => /^\/(?![/\\])[^\s()<>\\]*$/u.test(href);

/** A message of Pulse: the agent's words, a draft apart, and links the API made to what it is about. */
export function pulseMessage(
  p: Pick<PulsePending, "message" | "draft">,
  links: readonly PulseLink[],
): string {
  const shown = links.filter((l) => inApp(l.href)).slice(0, LINKS_MAX);
  return [
    inertWords(p.message ?? ""),
    ...(p.draft ? [plainBlock(p.draft)] : []),
    ...(shown.length
      ? [
          shown
            .map((l) => `[${inertWords(l.title.replace(/\s+/gu, " ").slice(0, 80))}](${l.href})`)
            .join(" · "),
        ]
      : []),
  ].join("\n\n");
}
