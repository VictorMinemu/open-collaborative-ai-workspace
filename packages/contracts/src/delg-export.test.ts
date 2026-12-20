import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { PersonalExportDownload, PersonalExportRequest, PersonalExportStatus } from "./personal-export";

const id = randomUUID(),
  categories = ["memory", "files", "tasks", "skills"];
const input = { categories, idempotencyKey: id };
it("only accepts personal categories or an explicit matching subset", () => {
  const selected = [{ category: "files", id: randomUUID() }];
  for (const data of [input, { categories: ["files"], selected, idempotencyKey: id }])
    expect(PersonalExportRequest.parse(data)).toEqual(data);
  for (const patch of [
    { categories: [] },
    { categories: ["credentials"] },
    { categories: ["memory", "memory"] },
    { categories: ["skills"], selected },
    { selected: [] },
    { selected: [...selected, ...selected] },
    { userId: id },
    { secretRef: id },
    { all: true },
    { public: true },
  ])
    expect(PersonalExportRequest.safeParse({ ...input, ...patch }).success).toBe(false);
});
it("requires a dedicated receipt and complete, non-identifying ready state", () => {
  const response = {
    id,
    status: "ready",
    categories,
    cutoff: "2026-12-12T01:00:00Z",
    expiresAt: "2026-12-13T01:00:00Z",
    included: 4,
    excluded: [{ reason: "unsupported", count: 1 }],
    bytes: 80,
    sha256: "f".repeat(64),
  };
  expect(PersonalExportStatus.parse(response)).toEqual(response);
  for (const patch of [
    { url: "https://example.test" },
    { bytes: null },
    { sha256: "bad" },
    { excluded: [{ reason: "unsupported", count: 1, name: "private" }] },
  ])
    expect(PersonalExportStatus.safeParse({ ...response, ...patch }).success).toBe(false);
  expect(PersonalExportDownload.safeParse({ receipt: `pf1.${"A".repeat(43)}` }).success).toBe(false);
  expect(PersonalExportDownload.safeParse({ receipt: `px1.${"A".repeat(43)}` }).success).toBe(true);
});
