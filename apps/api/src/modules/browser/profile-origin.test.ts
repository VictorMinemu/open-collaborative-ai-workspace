import { SignInOrigin } from "@ocw/contracts";
import { expect, it } from "vitest";
import { matchesSignInOrigin, profileDeadline } from "./profile-origin";

it("pins one canonical HTTPS origin independently of cookies, related hosts or redirects", () => {
  const origin = SignInOrigin.parse("https://BU\u0308CHER.example:443/");
  expect(origin).toBe("https://xn--bcher-kva.example");
  expect(matchesSignInOrigin(origin, "https://bücher.example/home")).toBe(true);
  expect(matchesSignInOrigin(origin, "https://sub.bücher.example")).toBe(false);
  expect(matchesSignInOrigin(origin, "https://bücher.example:8443")).toBe(false);
  expect(matchesSignInOrigin("https://portal.example:8443", "https://portal.example:8443/next")).toBe(true);
  for (const s of [
    "http://a.test",
    "https://a.test:0",
    "https://a.test:65536",
    "https://a.test:0443",
    "https://a.test.",
    "https://a.test。",
    "https://a.test./",
    "https://a.test@a.test",
    "https://*@a.test",
    "https://*.a.test",
    "https://a.test/?",
    "https://a.test#",
    "https://a.test/../",
    "https://%61.test",
    "https://a.test\\",
    "https:////a.test",
    "https://127.1",
    "https://intranet",
    "https://a.test\n",
  ]) {
    expect(SignInOrigin.safeParse(s).success, s).toBe(false);
  }
  expect(matchesSignInOrigin(origin, "https://a@bücher.example/next")).toBe(false);
});
it("uses a real absolute deadline under the earliest reviewed limit", () => {
  const now = Date.parse("2031-03-02T00:00:00Z");
  const days = (n: number) => new Date(now + n * 86400000).toISOString();
  expect(profileDeadline(now, days(90), 90)).toBe(days(90));
  expect(profileDeadline(now, days(50), 4)).toBe(days(4));
  expect(profileDeadline(now, days(2), 4)).toBe(days(2));
  for (const bad of ["not a date", days(0), days(-1), days(91)])
    expect(() => profileDeadline(now, bad, 90)).toThrow();
});
