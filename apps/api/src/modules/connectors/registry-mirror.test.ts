import { describe, expect, it } from "vitest";
import { cut, httpsLink, isRowDataError } from "./registry-mirror";

/**
 * 07.41-11 hardening: a registry string the database cannot hold (U+0000, a lone surrogate) must never reach
 * `app.mcp_registry_apply`, where one bad value fails the whole batch and blocks its tombstones and later pages.
 */

describe("cut", () => {
  it("drops NUL and every other C0 and C1 control character and DEL", () => {
    expect(cut("Bad\u0000title", 200)).toBe("Badtitle");
    expect(cut("a\u0001b\u001fc\u007fd\u0080e\u009ff", 200)).toBe("abcdef");
  });

  it("turns whitespace controls into plain spaces, so words stay apart", () => {
    expect(cut("Line one\nline\ttwo\r\nthree", 200)).toBe("Line one line two  three");
  });

  it("replaces a lone surrogate with U+FFFD, so the text is well formed", () => {
    expect(cut("Lone \ud800 high", 200)).toBe("Lone � high");
    expect(cut("Lone \udc00 low", 200)).toBe("Lone � low");
    const out = cut("x\ud800", 200) ?? "";
    expect(out.isWellFormed()).toBe(true);
  });

  it("keeps a full surrogate pair and never ends in half of one", () => {
    expect(cut("Notion 🚀", 200)).toBe("Notion 🚀");
    expect(cut("ab🚀", 3)).toBe("ab");
  });

  it("drops every format character (bidi overrides, zero-width marks, BOM, soft hyphen): 07.41-15 review", () => {
    expect(cut("\u202eskaT", 200)).toBe("skaT");
    expect(cut("No\u200btion", 200)).toBe("Notion");
    expect(cut("No\u200c\u200dtion\u2060", 200)).toBe("Notion");
    expect(cut("\ufeffNotion\u00ad", 200)).toBe("Notion");
    expect(cut("Notion\u2066 official\u2069", 200)).toBe("Notion official");
    expect(cut("\u200b\u202e", 10)).toBeNull();
  });

  it("is null for blank text, including text that is only control characters", () => {
    expect(cut(undefined, 10)).toBeNull();
    expect(cut("   ", 10)).toBeNull();
    expect(cut("\u0000\u0001", 10)).toBeNull();
  });
});

describe("httpsLink", () => {
  it("stores the parsed address, never the raw string", () => {
    expect(httpsLink("https://Example.COM/a b")).toBe("https://example.com/a%20b");
    expect(httpsLink("  https://example.com/x\u0000y")).toBe("https://example.com/x%00y");
    expect(httpsLink("https://example.com/\ud800")).toBe("https://example.com/%EF%BF%BD");
  });

  it("refuses anything but https, and broken or oversized addresses", () => {
    expect(httpsLink("http://example.com")).toBeNull();
    expect(httpsLink("javascript:alert(1)")).toBeNull();
    expect(httpsLink("not a url")).toBeNull();
    expect(httpsLink(`https://example.com/${"a".repeat(2048)}`)).toBeNull();
    expect(httpsLink(undefined)).toBeNull();
  });
});

describe("isRowDataError", () => {
  it("is true only for a PostgreSQL data exception (SQLSTATE class 22)", () => {
    expect(isRowDataError(Object.assign(new Error("x"), { code: "22P05" }))).toBe(true);
    expect(isRowDataError(Object.assign(new Error("x"), { code: "22P02" }))).toBe(true);
    expect(isRowDataError(Object.assign(new Error("x"), { code: "42501" }))).toBe(false);
    expect(isRowDataError(Object.assign(new Error("x"), { code: "57P01" }))).toBe(false);
    expect(isRowDataError(new Error("connection terminated"))).toBe(false);
    expect(isRowDataError(null)).toBe(false);
  });
});
