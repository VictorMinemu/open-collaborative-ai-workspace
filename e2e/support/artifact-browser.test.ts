import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { Browser } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import {
  artifactAxeCode,
  assertHeldRead,
  assertOriginal,
  assertPublication,
  withArtifactProject,
} from "./artifact-browser";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("refuses an unreceipted direct selection before touching a browser or allocating a host", async () => {
  vi.stubEnv("OCW_ART_PROOF", undefined);
  const run = vi.fn();
  const create = vi.fn();
  await expect(withArtifactProject({ newContext: create } as unknown as Browser, 390, run)).rejects.toThrow(
    "Invalid or expired artifact runner receipt",
  );
  expect(create).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("requires one publication, its personal delivery and a minimal matching audit for the same transfer", () => {
  const operationId = randomUUID();
  const transferId = randomUUID();
  const evidence = {
    operationId,
    transferId,
    requests: 1,
    published: 1,
    created: 1,
    shared: 1,
    audit: 1,
    unsafe: 0,
  };
  expect(() => assertPublication(evidence, operationId, transferId)).not.toThrow();
  for (const change of [
    { operationId: randomUUID() },
    { transferId: randomUUID() },
    { requests: 2 },
    { published: 0 },
    { created: 2 },
    { shared: 0 },
    { audit: 0 },
    { unsafe: 1 },
  ]) {
    expect(() => assertPublication({ ...evidence, ...change }, operationId, transferId)).toThrow(
      "Invalid artifact",
    );
  }
});

it("compares complete bytes across arbitrary chunk boundaries and rejects truncation or substitution", async () => {
  const expected = { sizeBytes: 6, sha256: createHash("sha256").update("report").digest("hex") };
  await assertOriginal(Readable.from([Buffer.from("re"), Buffer.from("port")]), expected);
  for (const value of ["repor", "reports", "REport"])
    await expect(assertOriginal(Readable.from([Buffer.from(value)]), expected)).rejects.toThrow(
      "Invalid artifact",
    );
});

it("distinguishes a refused first byte from a partially released stream without accepting a false abort", () => {
  const denied = { status: 404, bytes: 0, interrupted: false };
  const cut = { status: 200, bytes: 256 * 1024, interrupted: true };
  expect(() => assertHeldRead(1, 0, denied)).not.toThrow();
  expect(() => assertHeldRead(2, cut.bytes, cut)).not.toThrow();
  for (const changed of [{ status: 200 }, { bytes: 1 }, { status: 0, interrupted: true }])
    expect(() => assertHeldRead(1, 0, { ...denied, ...changed })).toThrow("Invalid artifact");
  for (const changed of [
    { status: 404 },
    { bytes: cut.bytes + 1 },
    { bytes: cut.bytes - 1 },
    { interrupted: false },
  ])
    expect(() => assertHeldRead(2, cut.bytes, { ...cut, ...changed })).toThrow("Invalid artifact");
  expect(() => assertHeldRead(2, 0, cut)).toThrow("Invalid artifact");
});

it("keeps the full serious and critical accessibility gate and returns only fixed categories", () => {
  const minor = { id: "color-contrast", impact: "moderate" };
  expect(artifactAxeCode([minor])).toBe(0);
  for (const impact of ["serious", "critical"]) {
    for (const [id, code] of [
      ["color-contrast", 1],
      ["scrollable-region-focusable", 2],
      ["aria-hidden-focus", 3],
      ["button-name", 4],
      ["aria-required-children", 5],
      ["unclassified", 6],
    ] as const) {
      const bad = {
        id,
        impact,
        get nodes(): never {
          throw Error("Targets must stay private");
        },
      };
      expect(artifactAxeCode([minor, bad])).toBe(code);
    }
  }
});
