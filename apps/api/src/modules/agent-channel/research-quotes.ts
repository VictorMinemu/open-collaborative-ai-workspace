import { containsQuote, OMITTED_LINK } from "../../lib/quotes";

export { normQuote, OMITTED_LINK, quoteFound } from "../../lib/quotes";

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
