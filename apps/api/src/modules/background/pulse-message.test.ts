import { expect, it } from "vitest";
import { visibleText } from "../approval/consent-targets";
import { inertWords, pulseMessage } from "./pulse-message";

const said = (message: string, draft: string | null = null) => pulseMessage({ message, draft, gaps: [] }, []);

it("keeps the agent's words and lines, and none of its mark-up works (ADR-0198)", () => {
  expect(said("Two things:\nAcme waits.")).toBe("Two things:\nAcme waits.");
  expect(inertWords("[pay](https://evil.example)")).not.toMatch(/\]\(|https:\/\//u);
  // A backslash does not stop GFM from linking a bare address. `markdown.test.tsx` renders these same words.
  expect(inertWords("see https://evil.example or www.evil.example")).toBe(
    "see https:\u2060//evil.example or www\u2060.evil.example",
  );
  expect(inertWords("HTTPS://evil.example WWW.evil.example")).not.toMatch(/:\/\/|www\./iu);
  expect(inertWords("ask @sam")).toBe("ask \u2060@sam");
  // Copied as it is, and read as it is when the person says yes to it.
  expect(inertWords("write to ana@acme.example")).toBe("write to ana@acme.example");
  expect(inertWords("# Big\n![x](y)")).toMatch(/^\\# Big\n!\\\[x/u);
});

it("shows a draft whole, in a block nothing inside it can close", () => {
  const draft = "Hi Ana,\n```\n@bruno https://acme.example\n````\nBye";
  const [, block] = said("I wrote it.", draft).split(/\n\n(?=`)/u);
  expect(block).toBe(`\`\`\`\`\`text\n${draft}\n\`\`\`\`\``);
});

it("an unfinished draft is no text a yes can cover: what the page shows of it does not count", () => {
  const p = { message: "Which day?", draft: "To: ana@acme.example\n\nSee you on [day]" };
  expect(visibleText(pulseMessage({ ...p, gaps: [] }, []))).toContain("See you on [day]");
  const open = pulseMessage({ ...p, gaps: ["[day]"] }, []);
  expect(open).toContain("See you on [day]");
  expect(visibleText(open)).toContain("Which day?");
  expect(visibleText(open)).not.toMatch(/ana@acme|See you/u);
});

it("adds only the links the API made, at most three and never out of the app", () => {
  const link = (href: string, title = "Open") => ({ href, title });
  const body = pulseMessage({ message: "Look", draft: null, gaps: [] }, [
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
