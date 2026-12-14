import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { normalizeUrl, originOnly, upgradeToHttps, urlHash } from "./url";

it("normalizes aliases, ports, fragments and tracking parameters for deduplication only", () => {
  const raw = "http://WWW.Example.org:80/Path/?utm_source=a&GCLID=b&b=2&fbclid=x&a=1&mc_eid=4&ref_src=5#y";
  expect(normalizeUrl(raw)).toBe("example.org/Path?a=1&b=2");
  expect(urlHash(raw)).toBe(createHash("sha256").update("example.org/Path?a=1&b=2").digest("hex"));
  expect(urlHash(raw)).toBe(urlHash("https://example.org/Path?a=1&b=2"));
  expect(urlHash(raw)).not.toBe(urlHash("https://example.org/Path?a=1&b=3"));
});
it("originOnly drops paths and queries and preserves nonstandard ports", () => {
  expect(originOnly("https://www.Example.org:9443/file?private=1#secret")).toBe(
    "https://www.example.org:9443",
  );
});
it("upgrades only HTTP without rewriting the actual query, rejects credentials and invalid targets", () => {
  expect(upgradeToHttps("http://EXAMPLE.org:80/Path/?b=2&a=1#t")).toBe("https://example.org/Path/?b=2&a=1");
  for (const raw of [
    "file:///private",
    "javascript:1",
    "https://name:pass@a.test",
    "//host",
    "http:\\host",
    "https://[invalid",
  ])
    expect(upgradeToHttps(raw)).toBeNull();
});
