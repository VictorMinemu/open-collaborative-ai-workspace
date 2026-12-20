import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { verifyPrivateFactor } from "./private-factor";

// Published, non-secret RFC 6238 test vector for the local service.
const vector = Buffer.from("12345678901234567890", "ascii").toString("hex");
const digest = createHash("sha256").update(vector).digest("hex");
const actor = randomUUID();
const valid = () => ({
  serviceId: "ocw-signin-fixture",
  revision: 1,
  origin: "https://signin.ocw.test",
  currentUser: actor,
  holder: actor,
  now: 59000,
  deadline: 60000,
  state: "checking_factor",
  enrollment: vector,
  reference: digest,
  answer: "94287082",
  alreadyChecked: false,
});
it("accepts only the configured test application during its verified step and returns one boolean", () => {
  expect(verifyPrivateFactor(valid())).toBe(true);
  for (const changed of [
    { serviceId: "manual" },
    { origin: "https://example.test" },
    { revision: 2 },
    { now: 60000 },
    { holder: randomUUID() },
    { state: "closed" },
    { state: "private" },
    { alreadyChecked: true },
    { reference: randomUUID() },
    { answer: "00000000" },
    { answer: "invalid" },
    { enrollment: randomUUID() },
    { enrollment: "00".repeat(20) },
    { deadline: NaN },
  ])
    expect(verifyPrivateFactor({ ...valid(), ...changed })).toBe(false);
});
