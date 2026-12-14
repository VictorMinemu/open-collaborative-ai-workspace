import { expect, it } from "vitest";
import { takeProviderToken } from "../limits";
import { chainFixture } from "./chain-fixture";

const f = chainFixture();
it("merges GitHub issues, repositories, Stack Overflow and npm and counts physical requests", async () => {
  const { results, providers } = await f.search("npm ERESOLVE error");
  expect(providers.map((p) => p.provider)).toEqual(["github", "stackexchange", "npm", "hackernews"]);
  expect(f.paths("github")).toEqual(["/src/github/search/repositories", "/src/github/search/issues"]);
  expect(results.map((r) => r.provider)).toEqual(
    expect.arrayContaining(["github", "stackexchange", "npm", "hackernews"]),
  );
  expect(results.some((r) => r.provider === "github" && r.title.startsWith("npm ERESOLVE error"))).toBe(true);
});
it("applies GitHub's search ceiling across tenants before making a request", async () => {
  for (let i = 0; i < 10; i++) await takeProviderToken(f.redis, "github", { perMinute: 10 });
  const before = f.paths("github").length;
  const { providers } = await f.search("error de javascript", f.other);
  expect(providers).toContainEqual(expect.objectContaining({ provider: "github", outcome: "over_limit" }));
  expect(f.paths("github")).toHaveLength(before);
});
it("reserves geocoding for explicit interactive questions and spaces calls across tenants", async () => {
  const query = "¿Dónde está la Puerta del Sol?";
  const automatic = await f.search(query);
  expect(automatic.providers.some((p) => p.provider === "nominatim")).toBe(false);
  expect(f.paths("nominatim")).toHaveLength(0);
  const answers = await Promise.all([f.search(query, f.org, true), f.search(query, f.other, true)]);
  expect(f.paths("nominatim")).toHaveLength(1);
  expect(
    answers
      .flatMap((a) => a.providers)
      .filter((p) => p.provider === "nominatim")
      .map((p) => p.outcome)
      .sort(),
  ).toEqual(["answered", "over_limit"]);
  expect(answers.flatMap((a) => a.results).find((h) => h.provider === "nominatim")?.snippet).toContain(
    "OpenStreetMap contributors",
  );
});
