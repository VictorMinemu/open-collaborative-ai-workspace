/**
 * ADR-0151: the model judges what a person means. Here is the one question the server asks about their words, and how it
 * finds a text inside another.
 */

const plain = (text: string) =>
  ` ${text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

const LASTING =
  / (?:siempre|a partir de ahora|de ahora en adelante|desde (?:ahora|hoy)|cada vez que|(?:lo|cuanto|cosas?) (?:que )?(?:\S+ ){0,4}?(?:pida|pidan|quiera|necesite|diga|mande|pregunte)|me fio|confi[oa]r?|always|whatever|anything|everything|every time|from now on|trust) /u;

/**
 * Whether a text speaks of every request to come ("lo que me pida"), not of the one at hand. The colleague's display
 * name does not count: they choose it.
 */
export const lasting = (text: string, name: string): boolean =>
  LASTING.test(plain(text).replaceAll(plain(name), " "));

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

/** The person's own words, without lines they pasted from somebody else. */
export const dictated = (body: string, text: string): Excerpt | null =>
  excerpt(body.replace(/^[ \t]*>.*$/gmu, ""), text);

/** A whole draft the agent showed: it starts a line or follows a colon, and ends with its line. */
export function drafted(shown: string, text: string): Excerpt | null {
  const found = excerpt(shown, text);
  return found && /(?:^|\n|:)[^\p{L}\p{M}\p{N}]*$/u.test(found.before) && REST_OF_LINE.test(found.after)
    ? found
    : null;
}
