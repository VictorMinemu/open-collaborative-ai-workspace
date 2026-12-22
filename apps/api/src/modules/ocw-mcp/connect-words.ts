import {
  type ConnectLanguage,
  type ConnectListedAccount,
  type ConnectOutcome,
  type ConnectRefusal,
  connectModelSentence,
  connectText,
  isSafeWorkspaceText,
} from "@ocw/contracts";

/**
 * 07.42-15 (ADR-0117 §6): what `connect` and `connections` tell the model when no card waits. An `ocw` answer refuses a
 * text that looks like a path or a key, and the model would then read no reason at all, so such a name is left out here.
 */

/** The contract's bound on an answer in words. */
const SUMMARY_MAX = 4000;

const WORDS = {
  en: {
    service: "that service",
    none: "No account is connected yet.",
    more: "And {n} more.",
    me: "only you",
    company: "the whole company",
    bot: "only the bot {name}",
    teams: "some teams",
    people: "some people",
  },
  es: {
    service: "ese servicio",
    none: "Todavía no hay ninguna cuenta conectada.",
    more: "Y {n} más.",
    me: "solo tú",
    company: "toda la empresa",
    bot: "solo el bot {name}",
    teams: "algunos equipos",
    people: "algunas personas",
  },
} as const satisfies Record<ConnectLanguage, Record<string, string>>;

/** The sentence with the service's name or, when an answer cannot carry that name, without it. */
function withService(language: ConnectLanguage, code: ConnectOutcome | ConnectRefusal, service: string) {
  const sentence = connectModelSentence(language, code, { service });
  return isSafeWorkspaceText(sentence)
    ? sentence
    : connectModelSentence(language, code, { service: WORDS[language].service });
}

export const outcomeWords = (language: ConnectLanguage, outcome: ConnectOutcome, service: string): string =>
  withService(language, outcome, service);

/** The refusal's own sentence, which may name what the person said, or its code's. */
export const refusalWords = (language: ConnectLanguage, code: ConnectRefusal, sentence: string): string =>
  isSafeWorkspaceText(sentence) ? sentence : withService(language, code, WORDS[language].service);

/** One line whatever the name holds. */
const line = (name: string) => name.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();

function whoUses({ kind, names, more }: ConnectListedAccount["audience"], language: ConnectLanguage): string {
  const words = WORDS[language];
  if (kind === "me" || kind === "company") return words[kind];
  const said = names.map(line);
  const last = said.at(-1);
  if (last === undefined) return kind === "bot" ? words.bot.replace("{name}", "").trim() : words[kind];
  if (kind === "bot") return words.bot.replace("{name}", () => last);
  if (more > 0) return connectText(language, "names_and_more", { names: said.join(", "), n: more });
  if (said.length === 1) return last;
  return connectText(language, "names_and", { first: said.slice(0, -1).join(", "), last });
}

/**
 * Who can use a service: one line per account with its label and its audience. A line that does not fit, or that the
 * answer could not carry, is left out whole and counted.
 */
export function listWords(
  language: ConnectLanguage,
  service: string,
  accounts: readonly ConnectListedAccount[],
): string {
  const words = WORDS[language];
  const lines = [withService(language, "listed", service)];
  if (accounts.length === 0) return [...lines, words.none].join("\n");
  const moreOf = (n: number) => words.more.replace("{n}", String(n));
  let room = SUMMARY_MAX - (lines[0]?.length ?? 0) - moreOf(accounts.length).length - 1;
  let left = 0;
  for (const { label, audience } of accounts) {
    const text = `- ${line(label)} · ${whoUses(audience, language)}`;
    if (text.length + 1 > room || !isSafeWorkspaceText(text)) {
      left += 1;
      continue;
    }
    room -= text.length + 1;
    lines.push(text);
  }
  if (left > 0) lines.push(moreOf(left));
  return lines.join("\n");
}
