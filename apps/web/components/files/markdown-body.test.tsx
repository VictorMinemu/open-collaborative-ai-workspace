import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { frontmatterAsCode, MarkdownBody } from "./markdown-body";

/**
 * A Markdown file that opens with YAML frontmatter (every skill's `SKILL.md`) shows that block as YAML code, not as a
 * rule and a bold paragraph (the `---` lines read as a thematic break and a setext heading otherwise).
 */

const SKILL_MD =
  "---\nname: supplier-emails\ndescription: Drafts replies.\n---\n\n# Supplier emails\n\nBe brief.\n";

describe("MarkdownBody: frontmatter", () => {
  it("renders the frontmatter as a YAML code block and the rest as Markdown", () => {
    const html = renderToStaticMarkup(<MarkdownBody text={SKILL_MD} name="SKILL.md" />);
    expect(html).not.toContain("<hr");
    expect(html).toContain("name: supplier-emails");
    expect(html).toMatch(/<pre[\s\S]*name: supplier-emails[\s\S]*<\/pre>/);
    expect(html).toMatch(/<h3[^>]*>Supplier emails<\/h3>/);
  });

  it("leaves a file without frontmatter, or a lone rule, unchanged", () => {
    expect(frontmatterAsCode("# Title\n\n---\n\ntext\n")).toBe("# Title\n\n---\n\ntext\n");
    expect(frontmatterAsCode("---\nnot closed\n")).toBe("---\nnot closed\n");
  });

  it("fences longer than any backtick run inside the block", () => {
    const out = frontmatterAsCode("---\nnote: ```x```\n---\nbody\n");
    expect(out.startsWith("````yaml\nnote: ```x```\n````\n")).toBe(true);
    expect(out.endsWith("body\n")).toBe(true);
  });
});
