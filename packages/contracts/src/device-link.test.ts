import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AckFrame,
  ApprovalRetirementPayload,
  DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
  DiffResultFrame,
  safeDiffHeaders,
} from "./device-link";
import { WorkSessionDiff } from "./work-session";

it("accepts only an explicit successful teardown bound to a session and device generation", () => {
  const commandId = randomUUID();
  const legacy = { type: "ack", commandId };
  expect(AckFrame.parse(legacy)).toEqual(legacy);
  const retired = { sessionId: randomUUID(), deviceGeneration: 1 };
  const outcome = { ...legacy, ok: true, retired };
  expect(AckFrame.parse(outcome)).toEqual(outcome);
  for (const invalid of [
    { ok: undefined },
    { ok: false },
    { error: "failed" },
    { commandId: "other" },
    { retired: { ...retired, deviceGeneration: 0 } },
    { retired: { ...retired, sessionId: "unknown" } },
    { retired: { ...retired, extra: true } },
  ]) {
    expect(AckFrame.safeParse({ ...outcome, ...invalid }).success).toBe(false);
  }
});

it("requires exactly one positive generation on a retirement stop", () => {
  expect(ApprovalRetirementPayload.parse({ retireApprovalGeneration: 2 })).toEqual({
    retireApprovalGeneration: 2,
  });
  for (const value of [
    {},
    { retireApprovalGeneration: 0 },
    { retireApprovalGeneration: 2.5 },
    { retireApprovalGeneration: 1, extra: true },
  ]) {
    expect(ApprovalRetirementPayload.safeParse(value).success).toBe(false);
  }
});

it("applies the link byte limit to a multibyte patch on both public contracts", () => {
  const patch = "é".repeat(DEVICE_LINK_MAX_DEVICE_FRAME_BYTES / 2 + 1);
  const value = {
    type: "diff.result",
    requestId: "req",
    files: [],
    branch: null,
    headSha: null,
    patch,
    generatedAt: new Date().toISOString(),
    truncated: false,
    dirty: true,
  };
  expect(DiffResultFrame.safeParse(value).success).toBe(false);
  expect(WorkSessionDiff.safeParse(value).success).toBe(false);
  expect(WorkSessionDiff.safeParse({ ...value, patch: "é" }).success).toBe(true);
});

it("rejects contradictory conflict evidence but retains the observation if file rows were cut", () => {
  const frame = {
    type: "diff.result",
    requestId: "req",
    files: [{ status: "unmerged", path: "note", additions: 1, deletions: 1 }],
    patch: "",
    dirty: true,
    git: true,
  };
  expect(DiffResultFrame.safeParse({ ...frame, conflict: false }).success).toBe(false);
  expect(DiffResultFrame.safeParse({ ...frame, conflict: true }).success).toBe(true);
  expect(DiffResultFrame.safeParse({ ...frame, files: [], conflict: true, truncated: true }).success).toBe(
    true,
  );
  expect(DiffResultFrame.safeParse(frame).success).toBe(true);
});

it("checks both filename operands including quoted UTF-8 and ambiguous encodings", () => {
  for (const valid of [
    'diff --git "a/old file" "b/new file"',
    'diff --git "a/\\303\\251" "b/\\303\\252"',
    'rename from "src/\\303\\251"',
    "Binary files /dev/null and b/image.png differ",
    "diff --git a/old file b/new file",
    "--- a/old file\t\n+++ b/new file\t",
  ])
    expect(safeDiffHeaders(valid), valid).toBe(true);
  for (const bad of [
    "diff --git a/old b/new b/another",
    "Binary files a/old and b/new and b/file differ",
    "rename from src/%2e%2e/private",
    "rename to %252e%252e/value",
    "copy to encoded%5Cfile",
    "Index: %2Froot",
    "diff --cc src/\u202efile",
    'diff --combined "src/\\300\\257"',
    'rename to "src/\\377"',
    'diff --git "a/quoted" "b/\\302\\200control"',
    'diff --git "a/old" "b/\\056\\056/other"',
    "+++ b/folder/C:/drive",
    "diff --git a/old b/old\t",
    "rename from",
  ])
    expect(safeDiffHeaders(bad), bad).toBe(false);
});

it("does not admit an encoded filename on either side of a rename or an inconsistent index", () => {
  const file = { path: "next", oldPath: "old", additions: 0, deletions: 0, status: "renamed" };
  const frame = { type: "diff.result", requestId: randomUUID(), files: [file], patch: "", dirty: true };
  for (const key of ["path", "oldPath"])
    expect(
      DiffResultFrame.safeParse({ ...frame, files: [{ ...file, [key]: "%2e%2e/outside" }] }).success,
    ).toBe(false);
  for (const flags of [
    { git: false, dirty: true },
    { git: false, branch: "main" },
    { conflict: true, dirty: false },
    { conflict: true, git: false },
  ])
    expect(DiffResultFrame.safeParse({ ...frame, files: [], ...flags }).success).toBe(false);
});
