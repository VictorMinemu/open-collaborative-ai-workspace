import { expect, it } from "vitest";
import { CardFile, cardFileName } from "./file-cards";
import { SandboxRestoreRequest, SavedRestoreRequest } from "./file-history";

it("needs a current version and confines every conditional sandbox restore", () => {
  expect(SavedRestoreRequest.safeParse({ version: 1 }).success).toBe(false);
  expect(SavedRestoreRequest.safeParse({ version: 1, ifVersion: 2 }).success).toBe(true);
  for (const paths of [["/abs"], ["x/../secret"], Array(51).fill("x")])
    expect(SandboxRestoreRequest.safeParse({ paths, ifSha: { x: null } }).success).toBe(false);
  expect(SandboxRestoreRequest.safeParse({ paths: ["file.txt"] }).success).toBe(false);
  expect(
    SandboxRestoreRequest.safeParse({ paths: ["file.txt"], ifSha: { "file.txt": "a".repeat(64) } }).success,
  ).toBe(true);
});
it("only opens known card types and never makes a path from a title", () => {
  expect(cardFileName("Photos/notes\\bad\nname")).toMatch(/^[^/\\\n]+\.card$/);
  expect(CardFile.safeParse({ kind: "mission" }).success).toBe(false);
});
