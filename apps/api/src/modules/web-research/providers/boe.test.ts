import { expect, it } from "vitest";
import { parseBoe } from "./boe";
import { fixtureJson } from "./fixtures";

it("maps Boe records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseBoe(fixtureJson("boe"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [{ title: expect.stringContaining("Ley 22/1988"), url: expect.stringMatching(/^https:/u) }],
  });
  expect(parseBoe({ data: [] }).outcome).toBe("empty");
  expect(parseBoe({ oops: [] }).outcome).toBe("error");
});
it("reads daily documents as well as consolidated legislation", () => {
  expect(parseBoe(fixtureJson("boe", "daily.json"))).toMatchObject({
    outcome: "answered",
    results: [{ url: "https://example.test/web/pages/ley-costas.html" }],
  });
});
