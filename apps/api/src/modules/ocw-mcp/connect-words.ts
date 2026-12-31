import {
  type ConnectLanguage,
  type ConnectListedAccount,
  type ConnectOutcome,
  type ConnectRefusal,
  type ConnectUsableAccount,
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
    cannot: "the person can't use it",
    yours: "their own",
    signIn: "needs signing in again",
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
    cannot: "la persona no puede usarla",
    yours: "suya",
    signIn: "hay que volver a iniciar sesión",
  },
} as const satisfies Record<ConnectLanguage, Record<string, string>>;

/** The sentence with the service's name or, when an answer cannot carry that name, without it. */
function withService(language: ConnectLanguage, code: ConnectOutcome | ConnectRefusal, service: string) {
  const sentence = connectModelSentence(language, code, { service });
  return isSafeWorkspaceText(sentence)
    ? sentence
    : connectModelSentence(language, code, { service: WORDS[language].service });
}

/**
 * An outcome's sentence and, behind `already_connected`, the accounts the person may use there, each by the name a call
 * takes (ADR-0191). Others may read a session, so a team is never named: only that some teams share the account.
 */
export function outcomeWords(
  language: ConnectLanguage,
  outcome: ConnectOutcome,
  service: string,
  accounts: readonly ConnectUsableAccount[] = [],
): string {
  const words = WORDS[language];
  const whose = { own: words.yours, company: words.company, teams: words.teams, people: words.people };
  return withLines(
    language,
    withService(language, outcome, service),
    accounts.map((a) =>
      [
        `- ${line(a.name)}`,
        ...(a.whose ? [whose[a.whose]] : []),
        ...(a.needsReconnect ? [words.signIn] : []),
        ...(a.canUse === false ? [words.cannot] : []),
      ].join(" · "),
    ),
  );
}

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

/** `first`, then every line that fits. One that does not, or that the answer could not carry, is counted at the end. */
function withLines(language: ConnectLanguage, first: string, texts: readonly string[], unsaid = 0): string {
  const moreOf = (n: number) => WORDS[language].more.replace("{n}", String(n));
  const lines = [first];
  let room = SUMMARY_MAX - first.length - moreOf(texts.length + unsaid).length - 1;
  let left = unsaid;
  for (const text of texts) {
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

/** Who can use a service: one line per account with its label, its audience and whether the person may use it. */
export function listWords(
  language: ConnectLanguage,
  service: string,
  accounts: readonly ConnectListedAccount[],
  unsaid = 0,
): string {
  const words = WORDS[language];
  const first = withService(language, "listed", service);
  if (accounts.length === 0) return [first, words.none].join("\n");
  return withLines(
    language,
    first,
    accounts.map(
      ({ label, audience, canUse }) =>
        `- ${line(label)} · ${whoUses(audience, language)}${canUse === false ? ` · ${words.cannot}` : ""}`,
    ),
    unsaid,
  );
}
