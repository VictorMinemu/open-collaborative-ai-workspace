import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertAdaptiveTarget, buildWindow, checkWindow, validateControls } from "./delg-learning";

const local = {
  COMPOSE_PROJECT_NAME: "ocw-delegation-0738",
  OCW_E2E_STORAGE_PROJECT: "ocw-delegation-0738-storage",
  OCW_E2E_BASE_URL: "http://127.0.0.1:6889",
  OCW_E2E_API_URL: "http://127.0.0.1:6890",
  OCW_E2E_FAKE_URL: "http://127.0.0.1:6891",
  OCW_INVENTORY_ENDPOINTS: "http://fake-mcp:6891/inventory/a/mcp,http://fake-mcp:6891/inventory/b/mcp",
  OCW_MODEL_PROVIDER: "mock",
  MIGRATE_SUPERUSER_URL: "postgres://postgres@localhost:6802/ocw_e2e",
};
const people = [randomUUID(), randomUUID()].sort();
const expected = {
  organizationId: randomUUID(),
  requesterId: randomUUID(),
  agentId: randomUUID(),
  ruleId: randomUUID(),
  installationId: randomUUID(),
  recordId: 17,
  reviewers: people,
  endpoint: "http://fake-mcp:6891/inventory/a/mcp",
};
const actual = {
  ...expected,
  verified: true,
  closed: true,
  activated: false,
  distinctReviewers: 2,
  manualCalls: 2,
};
const now = Date.parse("2026-12-12T17:16:30.876Z");

describe("guarded passive observations", () => {
  it("requires all isolated project, loopback and operation markers before opening a connection", () => {
    expect(() => assertAdaptiveTarget(local)).not.toThrow();
    for (const patch of [
      { COMPOSE_PROJECT_NAME: "ocw" },
      { OCW_E2E_STORAGE_PROJECT: undefined },
      { OCW_E2E_FAKE_URL: "http://example.test" },
      { OCW_MODEL_PROVIDER: "external" },
      { OCW_INVENTORY_ENDPOINTS: "http://fake-mcp:6891/inventory/a/mcp" },
      ...[
        "127.0.0.1:5432/ocw_e2e",
        "localhost:6802/ocw",
        "localhost:6802/ocw_e2e?host=server",
        "db.example.test:6802/ocw_e2e",
        "localhost:6802/ocw_e2e#comment",
        "localhost:6802/ocw_e2e_old",
      ].map((end) => ({ MIGRATE_SUPERUSER_URL: `postgres://${end}` })),
    ])
      expect(() => assertAdaptiveTarget({ ...local, ...patch })).toThrow("isolated");
  });
  it("refuses a missing control, a different member, live enrollment, prior activation or one reviewer", () => {
    expect(() => validateControls(expected, actual)).not.toThrow();
    for (const mismatch of [
      { requesterId: randomUUID() },
      { organizationId: randomUUID() },
      { agentId: randomUUID() },
      { ruleId: randomUUID() },
      { installationId: randomUUID() },
      { recordId: 18 },
      { endpoint: "http://fake-mcp:6891/inventory/b/mcp" },
      { closed: false },
      { verified: false },
      { activated: true },
      { manualCalls: 0 },
      { distinctReviewers: 1 },
      { reviewers: [people[0]!, randomUUID()] },
    ])
      expect(() => validateControls(expected, { ...actual, ...mismatch })).toThrow("control");
  });
  it("requires fresh independent histories with decisions spanning sixteen full days after consent and any incident", () => {
    const ordinary = buildWindow(expected, now, "eligible");
    const recovered = buildWindow(expected, now, "recovery");
    for (const batch of [ordinary, recovered]) {
      expect(() => checkWindow(batch, expected, now)).not.toThrow();
      expect(batch.rows.length).toBe(120);
      const first = batch.rows.at(0)!,
        last = batch.rows.at(-1)!;
      expect(last.completed - first.completed).toBeGreaterThanOrEqual(16 * 86400000);
      expect(new Set(batch.rows.map((r) => r.reviewer)).size).toBe(2);
      expect(
        batch.rows.every((r) => r.predicted > batch.enrolled && r.predicted > (batch.incident ?? 0)),
      ).toBe(true);
      for (const defect of [
        { enrolled: first.predicted + 1 },
        { incident: first.predicted + 1 },
        { rows: batch.rows.slice(1) },
        { rows: batch.rows.map((r) => ({ ...r, reviewer: people[0]! })) },
        { rows: [...batch.rows.slice(0, -1), first] },
        { rows: [{ ...first, receipt: "a".repeat(64) }, ...batch.rows.slice(1)] },
      ])
        expect(() => checkWindow({ ...batch, ...defect }, expected, now)).toThrow();
    }
    expect(ordinary.incident).toBeNull();
    expect(recovered.incident).toBeGreaterThan(recovered.enrolled);
    expect(recovered.ruleId).not.toBe(ordinary.ruleId);
    expect(() => checkWindow(ordinary, { ...expected, agentId: randomUUID() }, now)).toThrow();
  });
});
