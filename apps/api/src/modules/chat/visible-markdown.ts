/** Project body text only. Reference definitions, destinations and hidden HTML never belong to a copy. */
export function visibleMarkdown(body: string): string {
  const clean = body
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" || c === "\u200d" ? c : ""))
    .replace(/\x3c!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*(?:\n[ \t]+[^\n]*)*/gm, "")
    .replace(/<\/?[a-zA-Z][^>\n]*>/g, "")
    .replace(/https?:\/\/[^\s<>]+/gi, (url) =>
      /[?&](?:x-amz-[\w-]+|token|signature|access_token)=|^https?:\/\/[^/\s]+@/i.test(url)
        ? "[private link]"
        : url,
    );
  // Consume a balanced destination as a unit, including embedded parentheses. No recursive parsing.
  let text = "";
  const opens: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (c === "[") {
      opens.push(text.length);
      text += c;
      continue;
    }
    if (c === "]" && opens.length) {
      const at = opens.pop()!;
      const next = clean[i + 1];
      if (next === "(" || next === "[") {
        text = text.slice(0, at - (text[at - 1] === "!" ? 1 : 0)) + text.slice(at + 1);
        const close = next === "(" ? ")" : "]";
        let depth = 1;
        i++;
        while (depth && i + 1 < clean.length) {
          const v = clean[++i];
          if (v === "\\") i++;
          else if (v === next) depth++;
          else if (v === close) depth--;
        }
        continue;
      }
    }
    text += c;
  }
  return text;
}
