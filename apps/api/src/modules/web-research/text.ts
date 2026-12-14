/** Used for ranking, never for checking a literal quotation. */
export function foldText(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

const STOP = new Set(
  `al algo ante antes aquel aquella aqui asi aun aunque cada como con contra cual cuando de del desde donde
  durante el ella ellas ellos en entre era es esa ese eso esta estan estas este estos fue ha hasta hay la las le les
  lo los mas me mi mis muy nos nuestra nuestro otra otro para pero por que quien se sea ser sin sobre son su sus
  tambien te tiene todo tu tus un una unos unas ya
  an and are as at be been before being between by can do does for from has have he her here his how if in into is
  it its me more my of on one or our she so than that the their them then there these they this those to up was we
  were what when where which who why will with would you your`.split(/\s+/u),
);

export function tokenize(input: string): string[] {
  return foldText(input)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2 && !STOP.has(word));
}

/** Retain punctuation, numbers, negation and query operators in cache keys. */
export function normalizeQuery(input: string): string {
  return foldText(input).trim().replace(/\s+/gu, " ");
}

export function normQuote(input: string): string {
  return input
    .normalize("NFC")
    .replace(/[“”„‟«»]/gu, '"')
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[‐‑‒–—―]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim();
}
