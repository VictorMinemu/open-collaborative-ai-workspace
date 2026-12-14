import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parseHackerNews } from "./hackernews";

it("maps HackerNews records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseHackerNews(fixtureJson("hackernews"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [{ title: expect.stringContaining("Show HN"), url: expect.stringMatching(/^https:/u) }],
  });
  expect(parseHackerNews({ hits: [] }).outcome).toBe("empty");
  expect(parseHackerNews({ oops: [] }).outcome).toBe("error");
});
it("links internal Ask HN stories to their item id", () => {
  expect(parseHackerNews({ hits: [{ title: "Ask HN", url: null, objectID: "123" }] }).results[0]?.url).toBe(
    "https://news.ycombinator.com/item?id=123",
  );
});
