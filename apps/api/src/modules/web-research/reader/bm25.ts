import { tokenize } from "../text";

/** Okapi BM25, k1=1.2 and b=0.75. Use a positive IDF on small page sets and retain original order on ties. */
export function bm25Rank(texts: readonly string[], question: string): number[] {
  const k1 = 1.2,
    b = 0.75;
  const terms = new Set(tokenize(question));
  const df = new Map<string, number>();
  const docs = texts.map((text, index) => {
    const tokens = tokenize(text);
    const frequency = new Map<string, number>();
    for (const word of tokens) if (terms.has(word)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    for (const word of frequency.keys()) df.set(word, (df.get(word) ?? 0) + 1);
    return { index, length: tokens.length, frequency };
  });
  const mean = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;
  const scored = docs.map(({ index, frequency, length }) => {
    const normalization = k1 * (1 - b + (b * length) / mean);
    let score = 0;
    for (const [term, count] of frequency) {
      const n = df.get(term) ?? 0;
      const idf = Math.log1p((docs.length - n + 0.5) / (n + 0.5));
      score += (idf * count * (k1 + 1)) / (count + normalization);
    }
    return { index, score };
  });
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map((d) => d.index);
}
