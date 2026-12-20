import { expect, it } from "vitest";
import { fixtureJson } from "./fixtures";
import { parseStackExchange } from "./stackexchange";

it("maps StackExchange records, recognizes an empty collection and rejects malformed input", () => {
  const answer = parseStackExchange(fixtureJson("stackexchange"));
  expect(answer).toMatchObject({
    outcome: "answered",
    results: [
      {
        title: expect.stringContaining("npm ERESOLVE & peer dependencies"),
        url: expect.stringMatching(/^https:/u),
      },
    ],
  });
  expect(parseStackExchange({ items: [] }).outcome).toBe("empty");
  expect(parseStackExchange({ oops: [] }).outcome).toBe("error");
});
it("honors backoff even with a successful response and exhausted daily tokens", () => {
  expect(parseStackExchange({ items: [], backoff: 90, quota_remaining: 0 })).toMatchObject({
    retryAfterMs: 90_000,
    remaining: 0,
  });
});
