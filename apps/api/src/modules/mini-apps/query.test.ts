import { inspectionExample, MiniAppQuery } from "@ocw/contracts";
import { expect, it } from "vitest";
import { planMiniAppQuery } from "./query";

const visits = inspectionExample.manifest.collections[0]!;
it("checks the declared type and field before a filter, count, ordering or selection", () => {
  const ok = planMiniAppQuery(visits, {
    where: [{ op: "month", field: "due", value: "2026-12" }],
    fields: ["site"],
    count: true,
  });
  expect(ok.fields).toEqual(["site"]);
  for (const query of [
    { fields: ["hidden"] },
    { sort: { field: "hidden", direction: "desc" } },
    { where: [{ field: "hidden", op: "missing" }] },
    { where: [{ field: "status", op: "gt", value: "Draft" }] },
    { where: [{ field: "priority", op: "eq", value: 10.5 }] },
    { where: [{ field: "due", op: "gt", value: "2026-02-29" }] },
    { where: [{ field: "site", op: "month", value: "2026-01" }] },
    { where: [{ field: "site", op: "eq", value: null }] },
    { fields: ["site", "site"] },
    { limit: 51 },
    { cursor: "unguessable" },
    { sort: "site" },
    { sql: "select 1" },
    { fields: ["constructor"] },
  ])
    expect(() => planMiniAppQuery(visits, query)).toThrow();
  expect(() => planMiniAppQuery({ ...visits, operations: ["query"] }, { count: true })).toThrow();
});
it("binds projection, sort and filter to a stable cursor scope without a caller-provided offset", () => {
  const query = MiniAppQuery.parse({ sort: { field: "due", direction: "desc" }, fields: ["due"], limit: 2 });
  expect(planMiniAppQuery(visits, query).fingerprint).toEqual(
    planMiniAppQuery(visits, { ...query, cursor: "b".repeat(43) }).fingerprint,
  );
  expect(planMiniAppQuery(visits, query).fingerprint).not.toEqual(
    planMiniAppQuery(visits, { ...query, fields: ["site"] }).fingerprint,
  );
  expect(planMiniAppQuery(visits, query).fingerprint).not.toEqual(
    planMiniAppQuery(visits, { ...query, sort: { field: "due", direction: "asc" } }).fingerprint,
  );
});
