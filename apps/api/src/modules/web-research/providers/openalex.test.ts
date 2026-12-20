import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parseOpenAlex } from "./openalex";

it("maps OpenAlex records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseOpenAlex(fixtureJson("openalex"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [
      { title: expect.stringContaining("Political participation"), url: expect.stringMatching(/^https:/u) },
    ],
  });
  expect(parseOpenAlex({ results: [] }).outcome).toBe("empty");
  expect(parseOpenAlex({ oops: [] }).outcome).toBe("error");
});
