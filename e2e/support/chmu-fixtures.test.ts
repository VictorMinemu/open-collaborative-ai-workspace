import { expect, it } from "vitest";
import { assertLocalOrigins, createCanaries } from "./chmu-fixtures";

it("uses independent synthetic probes and loopback fixtures", () => {
  const values = Object.values(createCanaries());
  expect(new Set(values).size).toBe(values.length);
  expect(values.every((v) => /^[a-zA-Z0-9]{25,}$/.test(v))).toBe(true);
  expect(() => assertLocalOrigins("http://127.0.0.1:6989", "http://127.0.0.1:6990")).not.toThrow();
  for (const origin of [
    "https://example.test",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:6989/other",
    "http://user@127.0.0.1:6989",
  ])
    expect(() => assertLocalOrigins(origin, "http://127.0.0.1:6990")).toThrow();
});
