import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { contactExample, inspectionExample } from "./mini-app-examples";
import { MiniAppPublicControl, MiniAppPublicProjection, MiniAppPublicState } from "./mini-app-public";

const common = {
  title: "Visitor information",
  destination: "Front desk",
  expiresAt: "2026-12-24T00:00:00.000Z",
};
const form = { ...common, mode: "submit", fields: contactExample.manifest.collections[0]!.fields };
const copy = {
  ...common,
  mode: "read",
  fields: inspectionExample.manifest.collections[0]!.fields.slice(0, 1).map((f) => ({
    ...f,
    writable: false,
  })),
  rows: [{ site: "West annex" }],
};

it("separates the exact public copy and submit capabilities, without any ambient source metadata", () => {
  expect(MiniAppPublicProjection.parse(form)).toEqual(form);
  expect(MiniAppPublicProjection.parse(copy)).toEqual(copy);
  for (const bad of [
    { ...copy, rows: [{ site: "Visible", report: "Private" }] },
    { ...copy, rows: [{ site: 4 }] },
    { ...copy, fields: form.fields },
    { ...copy, sourceId: randomUUID() },
    { ...form, rows: [] },
    { ...form, fields: form.fields.map((f) => ({ ...f, default: "hidden" })) },
    { ...form, fields: form.fields.map((f) => ({ ...f, writable: false })) },
  ]) {
    expect(MiniAppPublicProjection.safeParse(bad).success).toBe(false);
  }
});

it("refuses an empty or duplicate selection and stale or over-specified link transitions", () => {
  const control = {
    linkId: randomUUID(),
    revision: 1,
    scope: { appId: randomUUID(), releaseId: randomUUID(), digest: "a".repeat(64), generation: 1 },
  };
  expect(MiniAppPublicControl.parse(control)).toEqual(control);
  expect(MiniAppPublicControl.safeParse({ ...control, revision: 0 }).success).toBe(false);
  expect(MiniAppPublicControl.safeParse({ ...control, days: 7 }).success).toBe(false);
  expect(MiniAppPublicProjection.safeParse({ ...copy, fields: [] }).success).toBe(false);
  expect(
    MiniAppPublicProjection.safeParse({ ...copy, fields: [...copy.fields, ...copy.fields] }).success,
  ).toBe(false);
  const off = { enabled: false, collections: [], links: [], approved: [] };
  expect(MiniAppPublicState.parse(off)).toEqual(off);
  expect(MiniAppPublicState.safeParse({ ...off, url: "https://example.invalid/" }).success).toBe(false);
});
