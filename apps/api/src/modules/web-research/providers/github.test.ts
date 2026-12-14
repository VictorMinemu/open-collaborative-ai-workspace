import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parseGithub } from "./github";

it("maps Github records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseGithub(fixtureJson("github"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [
      { title: expect.stringContaining("ocw/offline-project"), url: expect.stringMatching(/^https:/u) },
    ],
  });
  expect(parseGithub({ items: [] }).outcome).toBe("empty");
  expect(parseGithub({ oops: [] }).outcome).toBe("error");
});
