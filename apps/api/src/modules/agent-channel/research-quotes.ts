/** Normalize only typography. Accents, punctuation and case carry meaning in a quotation. */
export function normQuote(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[“”„«»]/gu, '"')
    .replace(/[‘’‚]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

function containsQuote(normalized: string, quote: string) {
  const needle = normQuote(quote);
  return quote.length <= 600 && !!needle && normalized.includes(needle);
}

export function quoteFound(text: string, quote: string) {
  return containsQuote(normQuote(text), quote);
}

// A removed destination must not join unrelated words into an apparently exact quote.
export const OMITTED_LINK = "\uFFFC";

/** The caller supplies normalized, task-scoped page bodies. An absent/expired page is never evidence. */
export function checkReportQuotes(text: string, pages: ReadonlyMap<number, string>) {
  let verified = 0;
  let invalid = 0;
  const marked = text.replace(
    /(?:"([^"\n]*)"|“([^“”\n]*)”|«([^«»\n]*)»|‘([^‘’\n]*)’|'([^'\n]*)')\s*\[S([1-9]\d{0,3})\]/gu,
    (
      whole: string,
      plain?: string,
      curly?: string,
      angles?: string,
      single?: string,
      ascii?: string,
      id?: string,
    ) => {
      const quote = plain ?? curly ?? angles ?? single ?? ascii ?? "";
      if (!quote.includes(OMITTED_LINK) && containsQuote(pages.get(Number(id)) ?? "", quote)) {
        verified++;
        return whole;
      }
      invalid++;
      return `${whole} (unverified quote)`;
    },
  );
  return { text: marked.replaceAll(OMITTED_LINK, ""), verified, invalid };
}
