import { expect, it } from "vitest";
import { SOCIAL_SITES, socialSiteOf } from "./social-sites";

it("finds a reviewed site by its domain or a name under it, never by a lookalike", () => {
  expect(socialSiteOf("www.instagram.com")?.domain).toBe("instagram.com");
  expect(socialSiteOf("INSTAGRAM.com:443")?.domain).toBe("instagram.com");
  for (const host of ["instagram.com.evil.test", "myinstagram.com", "x.company", "netflix.com"])
    expect(socialSiteOf(host)).toBeUndefined();
});

it("never lets the chat replace the card where the site forbids automation", () => {
  for (const s of SOCIAL_SITES) expect(s.chat).toBe(s.warning === undefined);
  expect(socialSiteOf("linkedin.com")?.chat).toBe(false);
  expect(socialSiteOf("x.com")?.chat).toBe(false);
});
