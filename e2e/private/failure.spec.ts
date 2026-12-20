import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "../support/keys-test";

test("forced private failure", async ({ page }) => {
  if (process.env.OCW_KEYS_NEGATIVE !== "1") throw new Error("Only for the containment proof");
  const marker = "fabricated-private-control";
  await page.setContent('<input type="password">');
  await page.locator("input").fill(marker);
  const dir = process.env.OCW_KEYS_RUN_DIR;
  if (!dir) throw new Error("Missing private run directory");
  writeFileSync(join(dir, "armed"), "1", { mode: 0o600, flag: "wx" });
  throw new Error(marker);
});

test.describe("first failure", () => {
  test("two failed soft assertions followed by cleanup", () => {
    expect.soft(1).toBe(2);
    expect.soft(3).toBe(4);
  });

  test.afterAll(({ privateOutput: _privateOutput }) => {
    expect(5).toBe(6);
  });
});

test.describe("only cleanup fails", () => {
  test("successful assertion before cleanup", () => {
    expect(7).toBe(7);
  });

  test.afterAll(({ privateOutput: _privateOutput }) => {
    expect(8).toBe(9);
  });
});

test.describe("only setup fails", () => {
  test.beforeAll(({ privateOutput: _privateOutput }) => {
    expect(10).toBe(11);
  });

  test("unreachable", () => {
    throw new Error("Setup must fail");
  });
});
