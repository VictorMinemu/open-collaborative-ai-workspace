import { ownWords } from "@ocw/contracts";

/**
 * ADR-0151: what the server checks in a person's words before their agent acts on them in a chat that holds a
 * colleague's text. The model judges what they meant, whatever the wording. These checks only close the ways a text in
 * that chat could turn the judgement around, so each one finds a reason to ask, never a permission.
 */

const plain = (text: string) =>
  ` ${text
    .normalize("NFC")
    .toLowerCase()
    // "sí" is a yes; "si" may open a condition.
    .replace(/(?<!\p{L})sí(?!\p{L})/gu, " ")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim()} `;

const NO =
  "no|nunca|jamas|tampoco|ni|sin|dej(?:a|e|es|en|ar)|evit\\w*|not|never|without|stop|don't|dont|doesn't|won't|can't|cannot";
const LIMIT =
  "pero|aunque|solo|solamente|salvo|excepto|menos|hasta|cuando|mientras|but|though|only|unless|except|until|when|while|if";
const LATER = "espera\\w*|luego|despues|todavia|aun|wait|later|yet";
/** "si es de dinero"; not "si, hazlo", "que si" or "vale si", which are a yes typed without its accent. */
const IF =
  "(?<! (?:que|vale|ok|okay|claro|pues|venga|bueno)) si (?!(?:hazlo|haz|dale|adelante|claro|por|vale|ok|dile|contesta|contestale|envia|envialo|manda|mandalo|responde|lo|a|y|que|gracias) )(?=\\S)";
const word = (words: string) => new RegExp(` (?:${words})(?= )`, "u");

/** A "no" that denies nothing. */
const HARMLESS =
  / (?:(?:no|sin)(?: hace falta| tienes| necesitas)?(?: que)?(?: me| nos)? (?:pregunt|consult|avis)\w*|(?:no hay|sin) (?:ningun )?problema|no pasa nada|no te preocupes|no hace falta que me digas nada|por que no|why not|no problem|no worries|(?:don't|without|no need to) (?:ask|asking|check|checking)(?: me| with me)?)(?= )/gu;

/** Whether the message has a "no", a condition or a question, so that a "yes" is not all it says. */
export function doubtful(body: string): boolean {
  const own = ownWords(body);
  const said = plain(own).replace(HARMLESS, " ");
  return (
    /[?¿]/u.test(own) ||
    word(`${NO}|${LIMIT}|${LATER}`).test(said) ||
    new RegExp(`(?<=\\S)${IF}`, "u").test(said)
  );
}

/** Whether a text speaks of every request to come, not of the one at hand ("lo que me pida", never "lo que pide"). */
export const lasting = (text: string): boolean =>
  / (?:siempre|a partir de ahora|de ahora en adelante|desde ahora|desde hoy|cada vez que|cualquier cosa que|(?:lo|cuanto|cosas) (?:que )?(?:\S+ ){0,4}?(?:pida|pidan|quiera|necesite|diga|mande|pregunte|solicite|encargue)|confi(?:o|a|ar)|me fio|fiate|carta blanca|via libre|always|whatever|anything|everything|every time|from now on|trust)(?= )/u.test(
    plain(text),
  );

/** Said to the agent about the text, and no part of it ("que venga el lunes, pero no le digas lo del despido"). */
const ASIDE =
  / (?:(?:no|sin) (?:(?:se )?(?:lo|le|les) )?(?:dig|deci|cuent|cont|mencion|coment)\w*|entre nosotros|(?:don't|do not|without) (?:tell|say|mention)\w*|between us)(?= )/u;

export interface Excerpt {
  /** The words as the source has them, never as the agent retyped them: a comma can turn a sentence around. */
  text: string;
  before: string;
  after: string;
}

const REST_OF_LINE = /^[^\p{L}\p{M}\p{N}]*(?:\n|$)/u;

/** Where `text` stands in `source`, by its words. Null when any word is another one, missing or in another order. */
export function excerpt(source: string, text: string): Excerpt | null {
  const from = source.normalize("NFC");
  const cut = (t: string) =>
    [...t.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map((m) => ({
      word: m[0].normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    }));
  const words = cut(from);
  const wanted = cut(text.normalize("NFC"));
  if (!wanted.length || wanted.length > words.length) return null;
  const at = words.findIndex((_, i) => wanted.every((w, k) => words[i + k]?.word === w.word));
  const first = words[at];
  const last = words[at + wanted.length - 1];
  if (!first || !last) return null;
  const opening = /[¿¡(+$€-]*$/u.exec(from.slice(0, first.start))?.[0].length ?? 0;
  const closing = /^[?!.)%€$]*/u.exec(from.slice(last.end))?.[0].length ?? 0;
  return {
    text: from.slice(first.start - opening, last.end + closing),
    before: from.slice(0, first.start - opening),
    after: from.slice(last.end + closing),
  };
}

/** The person's own words to pass on. Null when what is left out could change what they say, or is meant for the agent. */
export function dictated(body: string, text: string): Excerpt | null {
  // Lines they pasted from somebody else are not theirs.
  const found = excerpt(body.replace(/^[ \t]*>.*$/gmu, ""), text);
  if (!found || ASIDE.test(plain(found.text))) return null;
  const after = plain(found.after);
  if (word(NO).test(plain(found.before)) || word(`${NO}|${LIMIT}|si`).test(after)) return null;
  return found;
}

/** Somebody else to tell: "y a mi hermano", "and tell Joe"; not "a las cinco" or "tell him". */
const ANOTHER =
  / (?:(?:a|to) (?!(?:el|ella|ellos|ellas|la|las|los|lo|este|esta|ese|esa|eso|esto|ver|partir|him|her|them) )|al |(?:tell|ask) (?!(?:him|her|them|that|if|whether|to) ))(?=\S)/u;

/**
 * Whether what is said before a text gives it to the people named there: they stand together ("a Guille y a Marta"),
 * and nobody whose name the server does not know follows them.
 */
export function namedTogether(text: string, names: readonly string[]): boolean {
  const known = names.flatMap((n) => plain(n).trim().split(" "));
  const words = plain(text).trim().split(" ");
  const isName = (w: string) => known.some((n) => n === w || (w.length > 3 && n.startsWith(w)));
  const last = words.findLastIndex(isName) + 1;
  const between = last ? words.slice(words.findIndex(isName), last) : [];
  return (
    between.every((w) => isName(w) || /^(?:y|e|o|u|a|al|and|or|to)$/u.test(w)) &&
    !ANOTHER.test(` ${words.slice(last).join(" ")} `)
  );
}

/** Whether the agent's question is whether to send what it just showed. */
export const asksToSend = (question: string): boolean =>
  / (?:(?:se )?(?:lo|la|le|les) (?:env|mand|pas|dig|contest|respond)\w*|(?:envi|mand|contest|respond)\w*|send|tell|reply|answer) /u.test(
    plain(question),
  );

/** A whole draft the agent showed: it starts a line or follows a colon, and ends with its line. */
export function drafted(shown: string, text: string): Excerpt | null {
  const found = excerpt(shown, text);
  return found && /(?:^|\n|:)[^\p{L}\p{M}\p{N}]*$/u.test(found.before) && REST_OF_LINE.test(found.after)
    ? found
    : null;
}
