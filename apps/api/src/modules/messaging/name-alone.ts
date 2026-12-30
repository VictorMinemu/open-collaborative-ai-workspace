/**
 * ADR-0189: whether the person's words name a WhatsApp chat by its whole name, and nothing in them could carry that name
 * on into a longer one ("José" in "María José", "Ana" in "Ana de la Torre", "García" in "J. García"). Fail closed: a
 * place the rule cannot read for sure leaves the card. Structural only, never a list of words in any language.
 *
 * A place the name appears counts when, on each side, there is:
 * - a known end: the text's edge, a line break, or only these marks (`, . ! ? : ;`, closing brackets, `¿ ¡` before it);
 *   a full stop right after a one-letter word is an initial, never an end;
 * - or plain spaces and a word that is plainly not a name: the name is written in its own case and starts with a
 *   capital, the word beside it starts with a small letter, and no capitalised word follows it up to the next end (or
 *   stands before it, but for the first word after an end, which starts a sentence); a figure is no name.
 * Every place it appears must count, in every text read, and it must appear at least once. A name that another chat's
 * name holds never reaches here (`waysOf` leaves the card), so a word beside it can never make another chat's name.
 */

/** Emphasis marks that wrap a word without being part of it. */
const EMPHASIS = /[*_`~]/gu;
const TOKEN = /[\p{L}\p{M}\p{N}]+/gu;
const BEFORE_END = /^[\s,.!?:;)\]}»”’¿¡]*$/u;
const AFTER_END = /^[\s,.!?:;)\]}»”’]*$/u;
const HAS_END = /[\n\r,.!?:;)\]}»”’¿¡]/u;

const bare = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "");
const fold = (s: string) => bare(s).toLowerCase();
const cased = (c: string) => c.toLowerCase() !== c.toUpperCase();
const small = (word: string) => {
  const c = word.charAt(0);
  return cased(c) && c === c.toLowerCase();
};
const capital = (word: string) => {
  const c = word.charAt(0);
  return cased(c) && c === c.toUpperCase();
};
/** A word further along: small, or a figure; a capital or a letter without case may be a name. */
const plain = (word: string) => small(word) || !/\p{L}/u.test(word);

interface Token {
  word: string;
  start: number;
  end: number;
}

function tokensOf(text: string): Token[] {
  return [...text.matchAll(TOKEN)].map((m) => ({ word: m[0], start: m.index, end: m.index + m[0].length }));
}

/** Whether one place, tokens [i, j], stands alone in `text`. */
function standsAlone(text: string, tokens: Token[], i: number, j: number, label: string[]): boolean {
  // Written in its own case: "ana garcía" or "ANA" says nothing about where a name ends.
  if (!label.every((w, k) => bare(tokens[i + k]?.word ?? "") === bare(w))) return false;
  const named = capital(label[0] ?? "");
  const first = tokens[i] as Token;
  const last = tokens[j] as Token;

  // Before it.
  const prev = tokens[i - 1];
  const gapBefore = text.slice(prev ? prev.end : 0, first.start);
  if (prev && !BEFORE_END.test(gapBefore)) return false;
  if (prev && HAS_END.test(gapBefore)) {
    // "J. García": a full stop after one letter is an initial of the same name.
    if (/^\s*\./u.test(gapBefore) && [...prev.word].length === 1) return false;
  } else if (prev) {
    if (!named || !small(prev.word)) return false;
    // Back to the last end, every word is small but the one that starts the sentence.
    for (let k = i - 2; k >= 0; k--) {
      const gap = text.slice((tokens[k] as Token).end, (tokens[k + 1] as Token).start);
      if (HAS_END.test(gap)) break;
      if (!BEFORE_END.test(gap)) return false;
      const startsSentence =
        k === 0 || HAS_END.test(text.slice((tokens[k - 1] as Token).end, (tokens[k] as Token).start));
      if (!startsSentence && !plain((tokens[k] as Token).word)) return false;
    }
  }

  // After it.
  const next = tokens[j + 1];
  const gapAfter = text.slice(last.end, next ? next.start : text.length);
  if (next && !AFTER_END.test(gapAfter)) return false;
  if (next && !HAS_END.test(gapAfter)) {
    if (!named || !small(next.word)) return false;
    // Up to the next end, no capitalised word: "Ana de la Torre" carries the name on.
    for (let k = j + 1; k < tokens.length; k++) {
      if (k > j + 1) {
        const gap = text.slice((tokens[k - 1] as Token).end, (tokens[k] as Token).start);
        if (HAS_END.test(gap)) break;
        if (!AFTER_END.test(gap)) return false;
      }
      if (!plain((tokens[k] as Token).word)) return false;
    }
  }
  return true;
}

export function nameAloneIn(texts: readonly string[], label: string): boolean {
  const want = tokensOf(label.normalize("NFKC")).map((t) => t.word);
  // A name with no letter (digits, signs) is never told apart from a figure in a sentence.
  if (want.length === 0 || !want.some((w) => /\p{L}/u.test(w))) return false;
  const folded = want.map(fold);
  let found = false;
  for (const raw of texts) {
    const text = raw
      .normalize("NFKC")
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .replace(EMPHASIS, "");
    const tokens = tokensOf(text);
    for (let i = 0; i + folded.length <= tokens.length; i++) {
      if (!folded.every((w, k) => fold(tokens[i + k]?.word ?? "") === w)) continue;
      if (!standsAlone(text, tokens, i, i + folded.length - 1, want)) return false;
      found = true;
    }
  }
  return found;
}
