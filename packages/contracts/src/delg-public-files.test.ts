import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  PublicFileConfirmation,
  PublicFileExchange,
  PublicFilePolicyChange,
  PublicFileRequest,
} from "./public-files";

const token = `pf1.${"A".repeat(43)}`;
it("requires a revision, a bounded lifetime, exact selection and explicit public disclosure", () => {
  expect(PublicFilePolicyChange.parse({ enabled: false, revision: 1 })).toEqual({
    enabled: false,
    revision: 1,
  });
  for (const maxHours of [0, 169, 2.5])
    expect(PublicFilePolicyChange.safeParse({ enabled: true, revision: 1, maxHours }).success).toBe(false);
  const input = {
    selection: { kind: "file", ref: { root: "saved", savedFileId: randomUUID() }, version: 1 },
    policyRevision: 2,
    hours: 24,
  };
  expect(PublicFileRequest.parse(input)).toEqual(input);
  for (const patch of [
    { hours: 169 },
    { policyRevision: 0 },
    { hours: 0 },
    { role: "editor" },
    { selection: { ...input.selection, ref: { root: "memory", fileId: randomUUID() } } },
  ])
    expect(PublicFileRequest.safeParse({ ...input, ...patch }).success).toBe(false);
  expect(
    PublicFileConfirmation.safeParse({ ...input, receiptId: randomUUID(), commitment: "a".repeat(64) })
      .success,
  ).toBe(false);
});
it("accepts one canonical capability and opaque public selection only", () => {
  expect(PublicFileExchange.parse({ action: "list", token })).toEqual({ action: "list", token });
  expect(PublicFileExchange.safeParse({ action: "download", token, itemId: randomUUID() }).success).toBe(
    true,
  );
  for (const patch of [
    { token: `${token}=` },
    { token: `#${token}` },
    { token: `${token.slice(0, -1)}B` },
    { token: `px1.${token.slice(4)}` },
    { token: "" },
    { organizationId: randomUUID() },
    { itemId: randomUUID() },
    { action: "download" },
    { key: "private" },
  ])
    expect(PublicFileExchange.safeParse({ action: "list", token, ...patch }).success).toBe(false);
});
