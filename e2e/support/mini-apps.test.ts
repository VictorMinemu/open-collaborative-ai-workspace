import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MiniAppManifest } from "../../packages/contracts/src/mini-app-schema";
import {
  distinctInspectionContexts,
  inspectionRows,
  inspectionSource,
  inspectionTemplate,
} from "./mini-app-scenarios";

it("requires distinct human sessions and an uncredentialed visitor context", () => {
  const profiles = Array.from({ length: 4 }, () => ({
    userId: randomUUID(),
    context: {},
    sessionId: randomUUID(),
  }));
  const anon = {};
  expect(() => distinctInspectionContexts(profiles, anon)).not.toThrow();
  for (const key of ["userId", "sessionId", "context"] as const) {
    const copy = profiles.map((p, i) => (i !== 1 ? p : { ...p, [key]: profiles[0]![key] }));
    expect(() => distinctInspectionContexts(copy, anon)).toThrow();
  }
  expect(() => distinctInspectionContexts(profiles, profiles[2]!.context)).toThrow();
  expect(() => distinctInspectionContexts(profiles.slice(1), anon)).toThrow();
});

it("uses the actual template and board, dates on both sides of a month, one missing report and a positive hidden-field control", () => {
  const marker = "Project canary",
    board = randomUUID(),
    template = randomUUID();
  const rows = inspectionRows(marker);
  expect(rows.some((r) => r.due === "2027-01-01")).toBe(true);
  expect(rows.filter((row) => row.due.startsWith("2026-12"))).toHaveLength(2);
  expect(rows.filter((row) => !("report" in row))).toHaveLength(1);
  expect(rows.every((row) => row.private_note === marker)).toBe(true);
  expect(inspectionTemplate.fields.map((f) => f.key)).toContain("private_note");
  const source = inspectionSource(board, template);
  expect(MiniAppManifest.parse(source.manifest).collections[0]?.source).toEqual({
    kind: "board",
    channelId: board,
    templateId: template,
  });
  expect(JSON.stringify(source)).not.toMatch(/private_note|Project canary/);
  expect(source.manifest.collections[1]?.mode).toBe("edit_own");
});
