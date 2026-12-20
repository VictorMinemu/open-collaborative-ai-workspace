import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { privateSessionState } from "./sessions";

it("allows one exact HTTPS host session and excludes sibling cookies, page storage and ambiguous states", () => {
  const future = Math.floor(Date.now() / 1000) + 600;
  const cookie = {
    name: "__Host-ocw-fixture",
    domain: "signin.ocw.test",
    path: "/",
    value: randomUUID(),
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
    expires: future,
  };
  const check = (params: Record<string, unknown>, rest: unknown[] = [], origins: unknown[] = []) =>
    privateSessionState(
      JSON.stringify({ cookies: [{ ...cookie, ...params }, ...rest], origins }),
      "signin.ocw.test",
    );
  expect(check({})?.cookieExpiryMs).toBe(future * 1000);
  for (const invalid of [
    { domain: ".ocw.test" },
    { domain: "sibling.ocw.test" },
    { domain: ".signin.ocw.test" },
    { secure: false },
    { httpOnly: false },
    { expires: 0 },
    { expires: future - 900 },
    { path: "/extra" },
    { name: "other" },
    { value: "" },
    { value: randomUUID(), unknown: true },
  ])
    expect(check(invalid)).toBeNull();
  expect(check({}, [cookie])).toBeNull();
  expect(check({}, [], [{ origin: "https://signin.ocw.test", localStorage: [] }])).toBeNull();
});
