/** Normalize only typography. Accents, punctuation and case carry meaning in a quotation. */
export function normQuote(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[“”„«»]/gu, '"')
    .replace(/[‘’‚]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

export function containsQuote(normalized: string, quote: string) {
  const needle = normQuote(quote);
  return quote.length <= 600 && !!needle && normalized.includes(needle);
}

export function quoteFound(text: string, quote: string) {
  return containsQuote(normQuote(text), quote);
}

// A removed destination must not join unrelated words into an apparently exact quote.
export const OMITTED_LINK = "\uFFFC";
