import type { HastNode } from "./rehype-mentions";

/** Keep message titles and callbacks out of streamdown's shared processor cache. */
export function rehypeCitations(options: { numbers: number[]; evidence?: boolean }) {
  const sources = new Set(options.numbers);

  function tokens(text: string, leading: boolean): HastNode[] {
    const out: HastNode[] = [];
    let start = 0;
    const label =
      leading && options.evidence ? /^(Verified|Supported|Inferred|Unresolved):(?=\s|$)/u.exec(text) : null;
    if (label?.[1]) {
      out.push({
        type: "element",
        tagName: "span",
        properties: { dataEvidence: label[1].toLowerCase() },
        children: [],
      });
      start = label[0].length;
    }
    for (const match of text.matchAll(/\[([1-9]\d*)\]|\(unverified quote\)/gu)) {
      const n = match[1];
      if (n ? !sources.has(Number(n)) : !options.evidence) continue;
      if (start < match.index) out.push({ type: "text", value: text.slice(start, match.index) });
      out.push({
        type: "element",
        tagName: "span",
        properties: n ? { dataCitation: n } : { dataUnverified: "" },
        children: [],
      });
      start = match.index + match[0].length;
    }
    if (start < text.length) out.push({ type: "text", value: text.slice(start) });
    return out;
  }

  function visit(node: HastNode, leading = false) {
    if (!node.children || node.tagName === "code" || node.tagName === "pre" || node.tagName === "a") return;
    // Loose lists wrap the first line in a paragraph, with whitespace between children.
    const first =
      node.tagName === "li" || leading
        ? node.children.find((child) => child.type !== "text" || child.value?.trim())
        : undefined;
    node.children = node.children.flatMap((child) => {
      // A report's only navigable destinations are the server-owned sources below its Markdown.
      if (options.evidence && child.tagName === "a") return child.children ?? [];
      if (child.type === "text" && child.value) return tokens(child.value, child === first);
      visit(child, child === first && child.tagName === "p");
      return [child];
    });
  }
  return (tree: HastNode) => visit(tree);
}
