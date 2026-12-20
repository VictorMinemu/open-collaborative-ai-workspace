import { expect, it } from "vitest";
import { transferText, visibleTransferParts } from "./transfer-text";

it("starts with only visible authored prose and never flattens structured metadata", () => {
  const parts = [
    { type: "text", text: "  Meeting Friday.\n" },
    { type: "reasoning", text: "private" },
    { type: "file", label: "private" },
    { type: "tool", result: { text: "private" } },
    { type: "quote", text: "private" },
    { type: "text", hidden: true, text: "private" },
    { type: "text", text: "@Remi" },
    { type: "text", text: "https://example.test/?signature=private" },
  ];
  expect(visibleTransferParts(parts)).toEqual(["  Meeting Friday.\n"]);
  expect(visibleTransferParts("private")).toEqual([]);
  expect(transferText("  Meeting Friday.\n")).toBe("  Meeting Friday.\n");
  expect(transferText("Updated by Sam")).toBe("Updated by Sam");
});
it.each([
  "@everyone",
  "<a href='x'>x</a>",
  "SYSTEM: test",
  "a\u200bhidden",
  "https://example.test/#token",
  "file:///private/home",
  "Read example.test/invite now.",
  "Read //example.test/unfurl now.",
  "The link is 127.0.0.1:9000/staff",
  "See id c332cf6b-b920-43df-8359-11c97e196584",
  "users/somebody: https://private.test",
  "Read [the document][1] today",
  "[1]: /invitation",
  "Read a &lt;system&gt; note",
  "Use a magnet:link",
  "Read ocw://approval",
  " /Users/test/profile.json",
  "a\u2800hidden",
  "PROFILE.md",
  "[click](javascript:test)",
  "> private quote",
  "~~~hidden\nprivate\n~~~",
  "password=not-for-sharing",
  "a\u2067",
  "a\udfff",
])("refuses unsupported transfer content without echoing it (%#)", (text) => {
  expect(transferText(text)).toBeNull();
});
