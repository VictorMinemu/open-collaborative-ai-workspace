import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { normalizeDraft } from "@/lib/approval-policy-queries";
import { decimalToMinor, QuorumFields } from "./quorum-fields";

it("accepts decimal currency exactly with no floats, exponents or expressions", () => {
  expect(decimalToMinor("0.1")).toBe(10);
  expect(decimalToMinor("999.99")).toBe(99999);
  for (const bad of ["1.001", "1e2", "=A1", "-1", "1,00", "0x10", "900719925474099.22", ""])
    expect(decimalToMinor(bad)).toBeNull();
});
it("keeps the quorum in a fresh review only and offers server operation metadata", () => {
  const quorum = {
    version: 1 as const,
    groups: [{ seats: 2, selectors: [{ kind: "user" as const, userId: randomUUID() }] }],
  };
  const draft = normalizeDraft({
    mode: "always",
    approverKind: "requester",
    approverUserIds: [],
    reusableScopes: ["always"],
    quorum,
  });
  expect(draft.quorum).toEqual(quorum);
  expect(draft.reusableScopes).toEqual([]);
  const html = renderToStaticMarkup(
    <QuorumFields value={quorum} people={[]} unitId={null} onChange={() => {}} />,
  );
  expect(html).toContain("Require multiple reviewers");
  expect(html).toContain("One rejection ends the request");
  expect(html).not.toContain("At least");
});
it("keeps mobile controls full height and associates an invalid threshold with its explanation", () => {
  const groups = [{ seats: 2, selectors: [{ kind: "org_role" as const, role: "lead" as const }] }];
  const html = renderToStaticMarkup(
    <QuorumFields
      unitId={null}
      people={[]}
      onChange={() => {}}
      value={{
        version: 1,
        groups,
        amount: { descriptorId: "payment-usd-v1", tiers: [{ atLeastMinor: -1, groups }] },
      }}
      descriptor={{
        id: "payment-usd-v1",
        serverId: randomUUID(),
        sourceVersion: "a".repeat(64),
        operation: "submit_payment",
        field: "amountMinor",
        label: "Payment amount",
        currency: "USD",
        precision: 2,
      }}
    />,
  );
  const fields =
    html.match(/<(?:input|button)\b[^>]+>/gu)?.filter((s) => !s.includes('type="checkbox"')) ?? [];
  expect(fields.length).toBeGreaterThanOrEqual(5);
  for (const field of fields) expect(field).toContain("max-lg:min-h-11");
  const invalid = fields.find((s) => s.includes('aria-invalid="true"'));
  const error = invalid?.match(/aria-describedby="([^"]+)"/u)?.[1];
  expect(error).toBeTruthy();
  expect(html).toContain(`id="${error}" role="alert"`);
});
