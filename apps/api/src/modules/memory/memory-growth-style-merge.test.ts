import { expect, it } from "vitest";
import { mergeReviewStyle } from "./profile-style";

it("keeps every unrelated byte and rejects ambiguous or unsafe edits", () => {
  const first = "Title  \r\n\r\n## Goals\r\n  Take care.\r\n\r\n";
  const last = "\r\n\r\n## My own section\r\n   Custom  text.\r\n";
  const heading = "## How to talk to you\r\n";
  expect(mergeReviewStyle(`${first + heading}Respectfully.${last}`, "Briefly.")).toBe(
    `${first + heading}Briefly.${last}`,
  );
  expect(mergeReviewStyle(first, "Briefly.")).toBe(`${first + heading}Briefly.\r\n`);
  expect(mergeReviewStyle("", "Briefly.")).toBe("## How to talk to you\nBriefly.\n");
  expect(mergeReviewStyle(`${heading}old\n${heading}duplicate`, "Briefly.")).toBeNull();
  for (const value of [
    "  ",
    "---\n## Goals\nChange this",
    "x".repeat(1501),
    "-----BEGIN PRIVATE KEY-----",
    "### Surprise",
    "ok\n\u200B",
  ])
    expect(mergeReviewStyle(first, value)).toBeNull();
});
