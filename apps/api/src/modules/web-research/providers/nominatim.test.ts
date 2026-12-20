import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parseNominatim } from "./nominatim";

it("maps Nominatim records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseNominatim(fixtureJson("nominatim"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [{ title: expect.stringContaining("Puerta del Sol"), url: expect.stringMatching(/^https:/u) }],
  });
  expect(parseNominatim([]).outcome).toBe("empty");
  expect(parseNominatim({ oops: [] }).outcome).toBe("error");
});
it("keeps attribution and the canonical OSM link", () => {
  expect(parseNominatim(fixtureJson("nominatim")).results[0]).toMatchObject({
    url: "https://www.openstreetmap.org/way/23839454",
    snippet: expect.stringContaining("OpenStreetMap contributors"),
  });
});
