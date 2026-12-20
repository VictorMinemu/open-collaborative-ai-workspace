import { randomUUID } from "node:crypto";
import { type BoardFieldDef, inspectionBoardExample, sampleVisit } from "@ocw/contracts";
import { expect, it } from "vitest";
import { miniAppBoardBinding, projectBoardRecord } from "./mini-app-projection";

const templateId = randomUUID();
const visits = inspectionBoardExample(randomUUID(), templateId).manifest.collections[0]!;
const defs: BoardFieldDef[] = visits.fields.map((f) => ({
  key: f.id,
  label: f.label,
  required: f.required,
  type: f.type === "choice" ? "select" : f.type === "boolean" ? "text" : f.type,
  ...(f.type === "choice" ? { options: f.choices } : {}),
}));
const board = {
  templateId,
  fields: [...defs, { key: "private_note", label: "Private note", type: "text", required: false }],
};
const source = {
  id: randomUUID(),
  version: 3,
  own: true,
  body: { ...sampleVisit, private_note: "hidden", title: "Private title" },
  total: 10,
};

it("projects only bound fields, before deriving metadata, labels or editable state", () => {
  const limited = { ...visits, fields: visits.fields.filter((f) => f.id !== "report") };
  const binding = miniAppBoardBinding(board, limited);
  const projection = projectBoardRecord(binding.collection, source, ["site", "due", "status"], false);
  expect(projection.values).toEqual({
    site: sampleVisit.site,
    due: sampleVisit.due,
    status: sampleVisit.status,
  });
  expect(projection.editable).toBe(false);
  expect(JSON.stringify({ projection, binding })).not.toMatch(
    /private_note|hidden|Private title|Pre-report|Draft/,
  );
  expect(() => projectBoardRecord(binding.collection, source, ["report"], true)).toThrow();
});

it("pins template identity, visible type, options and spelling and rejects unsupported operations", () => {
  const base = miniAppBoardBinding(board, visits);
  expect(base.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(() => miniAppBoardBinding({ ...board, templateId: randomUUID() }, visits)).toThrow();
  expect(() => miniAppBoardBinding({ ...board, fields: defs.slice(1) }, visits)).toThrow();
  expect(() =>
    miniAppBoardBinding({ ...board, fields: [{ ...defs[0], type: "number" }, ...defs.slice(1)] }, visits),
  ).toThrow();
  const renamed = miniAppBoardBinding(
    { ...board, fields: [{ ...defs[0], label: "New site name" }, ...defs.slice(1)] },
    visits,
  );
  expect(renamed.fingerprint).not.toEqual(base.fingerprint);
  expect(() => miniAppBoardBinding(board, { ...visits, operations: ["query", "delete"] })).toThrow();
  expect(() =>
    miniAppBoardBinding(
      { ...board, fields: [...defs, { key: "other", label: "Other", type: "text", required: true }] },
      { ...visits, operations: ["create", "query"] },
    ),
  ).toThrow();
});
