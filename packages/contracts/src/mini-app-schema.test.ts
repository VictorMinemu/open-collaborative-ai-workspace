import { expect, it } from "vitest";
import { inspectionExample, sampleVisit } from "./mini-app-examples";
import { miniAppLimits } from "./mini-app-limits";
import { changeAppRow, checkedAppRow, MiniAppManifest, MiniAppValues } from "./mini-app-schema";

it("checks ownership, stable identity, complete fields, strict numbers and Gregorian dates", () => {
  const base = inspectionExample.manifest;
  const visits = base.collections[0]!;
  for (const mode of ["personal", "shared", "edit_own"]) {
    expect(
      MiniAppManifest.safeParse({
        ...base,
        collections: [{ ...visits, mode, source: { kind: "documents", publicFields: [] } }],
      }).success,
    ).toBe(true);
  }
  expect(MiniAppManifest.safeParse({ ...base, collections: [{ ...visits, mode: "personal" }] }).success).toBe(
    false,
  );
  expect(checkedAppRow(visits, sampleVisit)).toEqual(sampleVisit);
  for (const input of [
    { ...sampleVisit, due: "2026-02-29" },
    { ...sampleVisit, due: "2027-07-01T00:00:00Z" },
    { ...sampleVisit, due: null },
    { ...sampleVisit, unknown: 1 },
    { ...sampleVisit, site: "a".repeat(201) },
    { site: { key: 1 } },
    { ...sampleVisit, priority: 0.0000001 },
    { ...sampleVisit, priority: Number.NaN },
    { ...sampleVisit, priority: 100 },
    { ...sampleVisit, status: "foreign" },
  ]) {
    expect(checkedAppRow(visits, input)).toBeNull();
  }
  expect(checkedAppRow(visits, { ...sampleVisit, due: "2028-02-29" })).toBeTruthy();
  expect(changeAppRow(visits, sampleVisit, { site: "New site" }, ["report"])).toEqual({
    site: "New site",
    due: sampleVisit.due,
    priority: sampleVisit.priority,
    status: sampleVisit.status,
  });
  expect(changeAppRow(visits, sampleVisit, { site: "New site" }, ["site"])).toBeNull();
  expect(changeAppRow(visits, sampleVisit, {}, ["due"])).toBeNull();
  expect(changeAppRow(visits, sampleVisit, {}, ["unknown"])).toBeNull();
  expect(MiniAppValues.safeParse(JSON.parse('{"__proto__":"x"}')).success).toBe(false);
});
it("enforces byte and field ceilings and refuses reserved names, duplicate and unsafe defaults", () => {
  const { manifest } = inspectionExample;
  const visits = manifest.collections[0]!;
  const field = visits.fields[0]!;
  const invalid = [
    { fields: [...visits.fields, field] },
    { fields: [{ ...field, id: "constructor" }] },
    { fields: [{ ...field, maxLength: undefined }] },
    { fields: [{ ...field, default: "sk-" + "x".repeat(25) }] },
    { fields: Array.from({ length: miniAppLimits.fields + 1 }, (_, i) => ({ ...field, id: "f" + i })) },
    { alias: "value.id" },
    { alias: "__proto__" },
    { mode: "public" },
    { extra: true },
    { operations: ["run"] },
  ];
  for (const change of invalid)
    expect(MiniAppManifest.safeParse({ ...manifest, collections: [{ ...visits, ...change }] }).success).toBe(
      false,
    );
  expect(MiniAppManifest.safeParse({ ...manifest, collections: [visits, visits] }).success).toBe(false);
  expect(MiniAppValues.safeParse({ foo: "a".repeat(miniAppLimits.rowBytes - 10) }).success).toBe(true);
  expect(MiniAppValues.safeParse({ foo: "a".repeat(miniAppLimits.rowBytes - 9) }).success).toBe(false);
  expect(MiniAppValues.safeParse({ foo: "🟢".repeat(9000) }).success).toBe(false);
  expect(MiniAppValues.safeParse({ foo: "\ud800" }).success).toBe(false);
});
