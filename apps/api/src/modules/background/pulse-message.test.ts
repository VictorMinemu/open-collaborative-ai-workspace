import { expect, it } from "vitest";
import { inertWords, pulseMessage } from "./pulse-message";

const said = (message: string, draft: string | null = null) => pulseMessage({ message, draft }, []);

it("keeps the agent's words and lines, and none of its mark-up works (ADR-0198)", () => {
  expect(said("Two things:\nAcme waits.")).toBe("Two things:\nAcme waits.");
  expect(inertWords("[pay](https://evil.example)")).not.toMatch(/\]\(|https:\/\//u);
  expect(inertWords("see https://evil.example or www.evil.example")).toBe(
    "see https\\://evil.example or www\\.evil.example",
  );
  expect(inertWords("write to ana@acme.example")).toBe("write to ana\\@acme.example");
  expect(inertWords("# Big\n![x](y)")).toMatch(/^\\# Big\n!\\\[x/u);
});

it("shows a draft whole, in a block nothing inside it can close", () => {
  const draft = "Hi Ana,\n```\n@bruno https://acme.example\n````\nBye";
  const [, block] = said("I wrote it.", draft).split(/\n\n(?=`)/u);
  expect(block).toBe(`\`\`\`\`\`text\n${draft}\n\`\`\`\`\``);
});

it("adds only the links the API made, at most three and never out of the app", () => {
  const link = (href: string, title = "Open") => ({ href, title });
  const body = pulseMessage({ message: "Look", draft: null }, [
    link("https://evil.example"),
    link("//evil.example"),
    link("/\\evil.example"),
    link("/approvals/1", "Pay [Acme](x)\nnow"),
    link("/chat/2"),
    link("/chat/3"),
    link("/chat/4"),
  ]);
  expect(body).not.toContain("evil");
  expect(body).toContain("](/approvals/1) · [Open](/chat/2) · [Open](/chat/3)");
  expect(body).not.toContain("/chat/4");
  expect(body.split("\n")).toHaveLength(3);
});
