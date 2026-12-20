import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import { describe, expect, it, vi } from "vitest";
import {
  helperPosition,
  helperStep,
  keysEvidenceName,
  privateOptions,
  privateStep,
  sanitizePrivateFailure,
  validatePrivateCapture,
} from "./keys-private";
import PrivateReporter from "./keys-reporter";

describe("protected E2E containment", () => {
  it("disables automatic artifacts before contexts are created", () => {
    expect(privateOptions).toEqual({ trace: "off", video: "off", screenshot: "off" });
    const bad = {
      message: "fabricated-canary",
      stack: "private stack",
      errorContext: "page",
      cause: { value: "private" },
    };
    sanitizePrivateFailure(bad);
    expect(Object.keys(bad)).toEqual([]);
  });
  it("retains only a reviewed numeric helper location if a timed out step has no stack", () => {
    const where = { file: "/x/e2e/support/keys-oauth.ts", line: 141 };
    expect(helperPosition(where)).toBe(600141);
    expect(helperPosition({ file: "/x/e2e/support/layout.ts", line: 106 })).toBe(2000106);
    expect(helperPosition({ file: "/x/e2e/support/a11y.ts", line: 63 })).toBe(2100063);
    expect(helperPosition(undefined)).toBe(0);
    for (const file of ["/x/e2e/support/other.ts", "/x/e2e/support/keys-oauth.ts?private", "keys-oauth.ts"]) {
      expect(helperPosition({ ...where, file })).toBe(0);
    }
    for (const line of [0, -1, 0.5, Number.NaN, 100000]) {
      expect(helperPosition({ ...where, line })).toBe(0);
    }
  });
  it("retains the first failed assertion across soft failures and cleanup, including cleanup-only errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocw-private-reporter-"));
    const dest = join(dir, "report.json");
    vi.stubEnv("OCW_KEYS_RESULTS", dest);
    try {
      const reporter = new PrivateReporter();
      const file = "/x/e2e/tests/tool-approvals.spec.ts";
      const helper = "/x/e2e/support/work-zone-device.ts";
      const test = {
        location: { file, line: 669, column: 1 },
        parent: { project: () => ({ name: "mobile" }) },
      } as TestCase;
      const failed = (line: number, path = file) =>
        ({
          category: "expect",
          location: { file: path, line, column: 1 },
          error: { message: "fabricated-canary" },
        }) as TestStep;
      const cleanup = { category: "pw:api", location: { file: helper, line: 131, column: 1 } } as TestStep;
      for (const steps of [
        [failed(719), failed(721), cleanup, failed(132, helper)],
        [failed(74, "/x/e2e/support/approvals.ts"), cleanup],
        [cleanup, failed(132, helper)],
        [cleanup],
      ]) {
        const result: TestResult = {
          status: "failed",
          annotations: [],
          attachments: [],
          errors: [],
          duration: 1,
          parallelIndex: 0,
          retry: 0,
          startTime: new Date(0),
          steps,
          stderr: [],
          stdout: [],
          workerIndex: 0,
        };
        for (const step of steps) {
          reporter.onStepBegin(test, result, step);
          reporter.onStepEnd(test, result, step);
        }
        reporter.onTestEnd(test, result);
      }
      reporter.onEnd();
      const json = readFileSync(dest, "utf8");
      expect(json).not.toMatch(/fabricated-canary|work-zone-device|\/x\//u);
      const rows = JSON.parse(json) as { step: number; passed: boolean }[];
      expect(rows.map((r) => [r.step, r.passed])).toEqual([
        [719, false],
        [800074, false],
        [1600132, false],
        [1600131, false],
      ]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("returns a source line for a known test file without forwarding error text, path or query", () => {
    expect(
      privateStep(
        {
          location: { file: "/never/e2e/tests/keys-owner.spec.ts", line: 32, column: 1 },
          message: "private",
        },
        "keys-owner.spec.ts",
      ),
    ).toBe(32);
    expect(
      privateStep(
        { location: { file: "/never/e2e/tests/keys-owner.spec.ts?code=private", line: 32, column: 1 } },
        "keys-owner.spec.ts",
      ),
    ).toBe(0);
    expect(privateStep({ stack: "private" }, "keys-owner.spec.ts")).toBe(0);
  });
  it("reduces only approved helper source locations to numbers", () => {
    expect(helperStep("fabricated\n  at check (/tmp/xyz/e2e/support/keys-owner.ts:48:23)")).toBe(100048);
    expect(helperStep("private\n at /tmp/xyz/e2e/support/unapproved.ts:1:1")).toBe(0);
    expect(helperStep("private\n at /tmp/xyz/e2e/support/keys-owner.ts:48:23?token")).toBe(0);
  });
  it("admits only named safe crops in the agreed matrix", () => {
    expect(keysEvidenceName("quorum-rule", "mobile", "dark")).toBe("quorum-rule-mobile-dark.png");
    expect(keysEvidenceName("keys-warning", "desktop", "light")).toBe("keys-warning-desktop-light.png");
    for (const name of ["wrong", "../keys-warning", "signin-active", "key-123"])
      expect(() => keysEvidenceName(name, "desktop", "dark")).toThrow();
    expect(() =>
      validatePrivateCapture({
        protectedFields: 0,
        editor: false,
        activeFrame: false,
        protectedOperation: false,
      }),
    ).not.toThrow();
    for (const [key, reason] of [
      ["protectedFields", "Private field intersects evidence"],
      ["editor", "Editor intersects evidence"],
      ["activeFrame", "Live frame intersects evidence"],
      ["protectedOperation", "Private operation is active"],
    ] as const) {
      expect(() =>
        validatePrivateCapture({
          protectedFields: 0,
          editor: false,
          activeFrame: false,
          protectedOperation: false,
          [key]: key === "protectedFields" ? 1 : true,
        }),
      ).toThrow(reason);
    }
  });
});
