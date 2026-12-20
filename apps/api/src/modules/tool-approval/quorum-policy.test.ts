import { randomUUID } from "node:crypto";
import { QuorumPolicy } from "@ocw/contracts";
import { expect, it } from "vitest";
import { amountFor, groupsFor, paymentDescriptor, paymentSchema } from "./quorum-policy";

const group = (seats: number) => ({ seats, selectors: [{ kind: "org_role", role: "admin" }] });
const policy = QuorumPolicy.parse({
  version: 1,
  groups: [group(1)],
  amount: {
    descriptorId: "payment-usd-v1",
    tiers: [
      { atLeastMinor: 100, groups: [group(2)] },
      { atLeastMinor: 1000, groups: [group(3)] },
    ],
  },
});
const source = { serverId: randomUUID(), name: "submit_payment", schema: paymentSchema };
const args = { amountMinor: 100, currency: "USD", recipientId: randomUUID() };
it("selects a fixed source descriptor using its closed schema and integer boundaries", () => {
  const descriptor = paymentDescriptor(source);
  if (!descriptor) throw new Error("missing supported operation");
  expect(paymentDescriptor({ ...source, name: "arbitrary" })).toBeNull();
  expect(
    paymentDescriptor({ ...source, schema: { ...paymentSchema, additionalProperties: true } }),
  ).toBeNull();
  for (const [amountMinor, seats] of [
    [0, 1],
    [99, 1],
    [100, 2],
    [999, 2],
    [1000, 3],
    [Number.MAX_SAFE_INTEGER, 3],
  ] as const) {
    const amount = amountFor(descriptor, { ...args, amountMinor });
    expect(groupsFor(policy, amount)[0]?.seats).toBe(seats);
  }
  expect(() => groupsFor(policy, null)).toThrow();
});
it("rejects unknown, inherited, conflicting, unsafe and alternative payments", () => {
  const descriptor = paymentDescriptor(source);
  if (!descriptor) throw new Error("missing supported operation");
  const inherited = Object.create(args);
  for (const invalid of [
    inherited,
    { ...args, amount: 100 },
    { ...args, payment: { amountMinor: 1 } },
    { ...args, currency: "EUR" },
    ...[-1, undefined, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, 1.5, "100", null].map((amountMinor) => ({
      ...args,
      amountMinor,
    })),
    JSON.parse('{"__proto__":1}'),
  ])
    expect(() => amountFor(descriptor, invalid)).toThrow();
});
