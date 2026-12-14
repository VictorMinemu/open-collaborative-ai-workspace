import { expect, it } from "vitest";
import { parseCrossref } from "./crossref";
import { fixtureJson } from "./fixtures";

it("maps Crossref records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseCrossref(fixtureJson("crossref"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [
      { title: expect.stringContaining("1931 parliamentary"), url: expect.stringMatching(/^https:/u) },
    ],
  });
  expect(parseCrossref({ message: { items: [] } }).outcome).toBe("empty");
  expect(parseCrossref({ oops: [] }).outcome).toBe("error");
});
