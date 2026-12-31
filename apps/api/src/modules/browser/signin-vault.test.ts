import { describe, expect, it } from "vitest";
import { looksLikeCard } from "./signin-vault";

/** ADR-0188: arithmetic, not understanding. */
describe("a card's number written where a user name goes", () => {
  it("is one by its length and its check digit, however it is spaced", () => {
    for (const card of [
      "4242424242424242",
      "4242 4242 4242 4242",
      "5555-5555-5555-4444",
      "3782 822463 10005",
      "6304000000000000",
    ])
      expect(looksLikeCard(card), card).toBe(true);
  });
  it("is not an account, a phone, or a number that does not add up", () => {
    for (const name of [
      "ana@example.test",
      "+34 600 111 222",
      "+4242424242424242",
      "600111222",
      "4242424242424241",
      "ana4242424242424242",
      "",
    ])
      expect(looksLikeCard(name), name).toBe(false);
  });
});
