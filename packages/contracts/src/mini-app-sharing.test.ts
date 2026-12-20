import { expect, it } from "vitest";
import {
  MiniAppGrant,
  MiniAppPublicAction,
  MiniAppPublicProposal,
  MiniAppSubmissionReceipt,
} from "./mini-app-sharing";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
it("separates member grants, snapshot review and one-way attempts", () => {
  for (const kind of ["person", "team", "organization"]) {
    const grant = {
      target: { kind, id },
      open: true,
      collections: [{ id, read: true, write: false, export: false, recipient: false }],
    };
    expect(MiniAppGrant.safeParse(grant).success).toBe(true);
    expect(MiniAppGrant.safeParse({ ...grant, target: { kind, id: "admin" } }).success).toBe(false);
  }
  const proposal = { mode: "submit", collectionId: id, fields: ["message"], days: 1 };
  expect(MiniAppPublicProposal.safeParse(proposal).success).toBe(true);
  expect(MiniAppPublicProposal.safeParse({ ...proposal, rows: [id] }).success).toBe(false);
  const action = { op: "submit", handle: "x".repeat(43), attempt: "y".repeat(43), values: { message: "Hi" } };
  expect(MiniAppPublicAction.safeParse(action).success).toBe(true);
  for (const patch of [
    { attempt: undefined },
    { op: "read" },
    { releaseId: id },
    { query: {} },
    { handle: "123" },
  ])
    expect(MiniAppPublicAction.safeParse({ ...action, ...patch }).success).toBe(false);
  expect(MiniAppSubmissionReceipt.safeParse({ submitted: true }).success).toBe(true);
  expect(MiniAppSubmissionReceipt.safeParse({ submitted: true, id }).success).toBe(false);
});
