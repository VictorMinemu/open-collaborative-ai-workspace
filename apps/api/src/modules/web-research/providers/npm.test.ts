import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parseNpm } from "./npm";

it("maps Npm records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseNpm(fixtureJson("npm"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [{ title: expect.stringContaining("offline-project"), url: expect.stringMatching(/^https:/u) }],
  });
  expect(parseNpm({ objects: [] }).outcome).toBe("empty");
  expect(parseNpm({ oops: [] }).outcome).toBe("error");
});
