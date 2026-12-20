import { WEB_PROVIDER_IDS, WEB_SPECIAL_ORIGIN_IDS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { providerBaseUrl } from "./base-url";

const env = {
  NODE_ENV: "test" as const,
  OCW_AI_SEARXNG_URL: null,
  OCW_WEB_TEST_ORIGINS: new Map([["github", "http://127.0.0.1:2000/src/github"]]),
};
it("uses code constants, a configured engine, and explicit nonproduction aliases only", () => {
  expect(providerBaseUrl(env, "github")).toBe("http://127.0.0.1:2000/src/github");
  expect(providerBaseUrl(env, "wikipedia", "es")).toBe("https://es.wikipedia.org");
  expect(providerBaseUrl(env, "wikipedia", "en")).toBe("https://en.wikipedia.org");
  expect(providerBaseUrl(env, "searxng")).toBeNull();
  expect(providerBaseUrl({ ...env, OCW_AI_SEARXNG_URL: "http://searxng:8080/" }, "searxng")).toBe(
    "http://searxng:8080",
  );
});
it("ignores test origins in production even when a caller supplies an unchecked env", () => {
  const prod = { ...env, NODE_ENV: "production" as const, OCW_AI_SEARXNG_URL: "https://searx.example" };
  for (const id of [...WEB_PROVIDER_IDS, ...WEB_SPECIAL_ORIGIN_IDS])
    expect(providerBaseUrl(prod, id)).toMatch(/^https:\/\//u);
  expect(providerBaseUrl(prod, "github")).toBe("https://api.github.com");
});
