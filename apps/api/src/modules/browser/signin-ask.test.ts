import { describe, expect, it } from "vitest";
import { checkOf } from "./signin-ask";

/** ADR-0188: the address a bot offers to see whether somebody is in is opened with their cookies. */
describe("the address that is looked at", () => {
  const page = { host: "app.acme.com", secure: true };
  it("is one of the page's site, and carries nothing that could ask it to do something", () => {
    expect(checkOf("https://www.acme.com/me?delete=1#now", page)).toBe("https://www.acme.com/me");
    expect(checkOf("https://a:b@www.acme.com/me", page)).toBe("https://www.acme.com/me");
    for (const other of [
      "https://evil.com/me",
      "https://acme.com.evil.com/",
      "javascript:1",
      "me",
      undefined,
    ])
      expect(checkOf(other, page), other).toBeNull();
  });
  it("is in the clear only where the page is", () => {
    expect(checkOf("http://www.acme.com/me", page)).toBeNull();
    expect(checkOf("http://www.acme.com/me", { ...page, secure: false })).toBe("http://www.acme.com/me");
  });
});
