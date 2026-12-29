import { describe, expect, it } from "vitest";
import { coversSubdomains, inSite, siteOf } from "./site";

describe("the site of a bot's browser (ADR-0152)", () => {
  it("is the registrable domain, and the exact host where there is none", () => {
    for (const [host, site] of [
      ["app.example.com", "example.com"],
      ["Example.com", "example.com"],
      ["a.b.example.co.uk", "example.co.uk"],
      ["ana.github.io", "ana.github.io"],
      ["x.ana.github.io", "ana.github.io"],
      ["github.io", "github.io"],
      ["localhost", "localhost"],
      ["10.0.0.4", "10.0.0.4"],
      ["app.example.com:8443", "app.example.com:8443"],
      ["panel.fake.test", "fake.test"],
    ] as const)
      expect(siteOf(host), host).toBe(site);
  });

  it("covers what is under a registrable domain and nothing that only looks like it", () => {
    expect(coversSubdomains("example.com")).toBe(true);
    for (const exact of [
      "app.example.com",
      "github.io",
      "co.uk",
      "localhost",
      "10.0.0.4",
      "example.com:8443",
    ])
      expect(coversSubdomains(exact), exact).toBe(false);
    expect(inSite("example.com", "id.example.com")).toBe(true);
    for (const [site, host] of [
      ["example.com", "notexample.com"],
      ["example.com", "example.com.evil.test"],
      ["example.com", "app.example.com:8443"],
      ["app.example.com", "id.example.com"],
      ["app.example.com", "x.app.example.com"],
      ["ana.github.io", "eva.github.io"],
      ["github.io", "eva.github.io"],
      ["10.0.0.4", "1.10.0.0.4"],
    ] as const)
      expect(inSite(site, host), `${site} ${host}`).toBe(false);
  });
});
