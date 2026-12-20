import { expect, it } from "vitest";
import { MiniAppCall, MiniAppResult, MiniAppRpc } from "./mini-app-api";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const scope = { appId: id, releaseId: id, digest: "d".repeat(64), generation: 1 };
const mount = { handle: "h".repeat(43), mountId: id, scope };
it("requires host-only context and exact confirmation on versioned writes", () => {
  const call = {
    op: "ocw.db.update",
    alias: "visits",
    id,
    version: 3,
    values: { site: "Example" },
    unset: [],
  };
  const input = { ...mount, seq: 1, call, confirmation: { id, issuedAt: "2026-12-14T00:00:00Z" } };
  expect(MiniAppRpc.safeParse(input).success).toBe(true);
  for (const bad of [
    { confirmation: undefined },
    { scope: { ...scope, generation: 0 } },
    { handle: "" },
    { seq: 0 },
    { call: { ...call, version: 0 } },
    { call: { ...call, owner: id } },
    { call: { ...call, unset: ["site"] } },
    { call: { ...call, op: "ocw.db.get" } },
  ])
    expect(MiniAppRpc.safeParse({ ...input, ...bad }).success).toBe(false);
});
it("closes filters, result shape and projection to bounded fields", () => {
  const call = {
    op: "ocw.db.query",
    alias: "visits",
    query: {
      fields: ["due"],
      where: [{ field: "due", op: "month", value: "2026-12" }],
      sort: { field: "due", direction: "asc" },
      limit: 50,
      count: true,
    },
  };
  expect(MiniAppCall.parse(call)).toEqual(call);
  for (const patch of [
    { sql: "select" },
    { limit: 51 },
    { fields: ["x.y"] },
    { cursor: "raw" },
    { where: [{ field: "due", op: "month", value: "2026-13" }] },
  ])
    expect(MiniAppCall.safeParse({ ...call, query: { ...call.query, ...patch } }).success).toBe(false);
  expect(MiniAppResult.safeParse({ kind: "page", rows: [], count: -1 }).success).toBe(false);
  expect(MiniAppResult.safeParse({ kind: "error", code: "conflict", row: {} }).success).toBe(false);
});
