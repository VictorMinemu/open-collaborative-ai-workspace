import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import type { Page } from "@playwright/test";

const states = {
  mandate: ["pair", "admin", "create", "configure", "waiting", "applied", "revoked"],
  learning: ["history", "enroll", "manual", "insufficient", "review", "active", "held", "recover"],
  transfer: ["select", "invite", "shared", "handoff", "destination", "changed"],
  sharing: ["person", "folder", "channel", "received", "search", "conflict", "remaining", "revoked"],
  public: ["disabled", "review", "issued", "visitor", "revoked"],
  export: ["select", "preparing", "ready", "limited", "expired", "changed"],
} as const;
type Feature = keyof typeof states;
// Some required controls, such as the separate organization mandate, do
// not produce a unique image. Filtering one must still invalidate the run.
const casesPerSpec: Record<Feature, number> = {
  mandate: 2,
  learning: 2,
  transfer: 1,
  sharing: 1,
  public: 1,
  export: 2,
};
type Stage<F extends Feature> = (typeof states)[F][number];
const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
const themes = ["light", "dark"] as const;
export type Capture = {
  feature: string;
  state: string;
  width: number;
  height: number;
  theme: "light" | "dark";
  devicePixelRatio: number;
  chromiumVersion: string;
  reducedMotion: boolean;
  scale: "css" | "device";
  at: number;
};
type Counter = { key: string; passed: number; failed: number; skipped: number };
export type RunInventory = {
  start: number;
  end: number;
  status: string;
  cases: Capture[];
  tests: Counter[];
  local: Counter[];
};
export const requiredCases = Object.entries(states).flatMap(([feature, list]) =>
  list.flatMap((state) =>
    viewports.flatMap((size) => themes.map((theme) => ({ feature, state, ...size, theme }))),
  ),
);
export const caseName = ({
  feature,
  state,
  width,
  theme,
}: Pick<Capture, "feature" | "state" | "width" | "theme">) => `delg-${feature}-${state}-${width}-${theme}`;
export const checks = [
  "unit",
  "integration",
  "web",
  "typecheck",
  "fake",
  "unit-regressions",
  "integration-regressions",
  "web-regressions",
  "browser-regressions",
  "lint",
  "diff",
];
function requireEvidence(pass: boolean, message: string): asserts pass {
  if (!pass) throw new Error(message);
}
function exact(value: object, keys: string) {
  requireEvidence(Object.keys(value).sort().join(" ") === keys, "Unexpected fields in the local review");
}
function passed(counters: Counter[], expected: Set<string>) {
  for (const c of counters) {
    exact(c, "failed key passed skipped");
    requireEvidence(
      expected.delete(c.key) &&
        Number.isSafeInteger(c.passed) &&
        c.passed > 0 &&
        c.failed === 0 &&
        c.skipped === 0,
      "Empty, incomplete or duplicate local suite",
    );
  }
  requireEvidence(expected.size === 0, "Required local suites are missing");
}
export function verifyInventory(run: RunInventory) {
  exact(run, "cases end local start status tests");
  requireEvidence(
    run.status === "passed" &&
      Number.isSafeInteger(run.start) &&
      Number.isSafeInteger(run.end) &&
      run.start > 0 &&
      run.end > run.start &&
      run.end <= Date.now(),
    "Missing completed local run",
  );
  const expectedTests = new Map(
    requiredCases.map((c) => [`${c.feature}/${c.width}`, casesPerSpec[c.feature as Feature]]),
  );
  passed(run.tests, new Set(expectedTests.keys()));
  for (const result of run.tests)
    requireEvidence(
      result.passed === expectedTests.get(result.key),
      "Incomplete or repeated browser controls",
    );
  passed(run.local, new Set(checks));
  const expected = new Map(requiredCases.map((c) => [caseName(c), c]));
  for (const c of run.cases) {
    exact(c, "at chromiumVersion devicePixelRatio feature height reducedMotion scale state theme width");
    requireEvidence(
      typeof c.chromiumVersion === "string" &&
        /^[1-9]\d{1,2}\.\d{1,3}\.\d{1,6}\.\d{1,6}$/u.test(c.chromiumVersion) &&
        c.chromiumVersion === run.cases[0]?.chromiumVersion,
      "Missing or inconsistent Chromium version",
    );
    requireEvidence(c.reducedMotion === (c.theme === "dark"), "Unverified motion preference");
    const name = caseName(c),
      target = expected.get(name);
    requireEvidence(
      !!target &&
        target.feature === c.feature &&
        target.state === c.state &&
        target.width === c.width &&
        target.height === c.height &&
        target.theme === c.theme,
      "Unknown, duplicate or incorrectly sized capture",
    );
    requireEvidence(
      (c.scale === "css" || c.scale === "device") &&
        Number.isFinite(c.devicePixelRatio) &&
        c.devicePixelRatio >= 1 &&
        c.devicePixelRatio <= 4,
      "Missing capture scale",
    );
    requireEvidence(
      Number.isSafeInteger(c.at) && c.at >= run.start && c.at <= run.end,
      `Stale capture ${name}`,
    );
    expected.delete(name);
  }
  requireEvidence(expected.size === 0, `Missing captures: ${[...expected.keys()].join(", ")}`);
  return run.cases;
}

/** Check the complete PNG structure, compressed scanlines and their filters. No
 * external image service sees a workspace capture. */
export function checkedImage(
  c: Capture,
  bytes: Buffer,
  mtime: number,
  run: Pick<RunInventory, "start" | "end">,
) {
  const scale = c.scale === "css" ? 1 : c.devicePixelRatio;
  requireEvidence(mtime >= run.start && mtime <= run.end && Math.abs(mtime - c.at) < 5000, "Stale image");
  requireEvidence(
    bytes.length >= 57 &&
      bytes.length < 32 * 1024 * 1024 &&
      bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a",
    "Invalid PNG",
  );
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  requireEvidence(
    Math.abs(width - c.width * scale) <= 1 && Math.abs(height - c.height * scale) <= 1,
    "PNG does not match the measured viewport",
  );
  const rgb = bytes[25] === 2 ? 3 : bytes[25] === 6 ? 4 : 0;
  requireEvidence(
    bytes[24] === 8 && rgb !== 0 && bytes.readUIntBE(26, 3) === 0,
    "Unsupported capture format",
  );
  const data: Buffer[] = [];
  let end = false;
  for (let i = 8; i < bytes.length; ) {
    const length = bytes.readUInt32BE(i),
      kind = bytes.toString("ascii", i + 4, i + 8),
      next = i + length + 12;
    requireEvidence(
      !end && next <= bytes.length && crc32(bytes.subarray(i + 4, next - 4)) === bytes.readUInt32BE(next - 4),
      "Damaged PNG chunk",
    );
    if (i === 8) requireEvidence(kind === "IHDR" && length === 13, "Missing PNG header");
    else if (kind === "IDAT") data.push(bytes.subarray(i + 8, next - 4));
    else if (kind === "IEND") end = length === 0;
    else requireEvidence(["sRGB", "gAMA", "cHRM", "pHYs"].includes(kind), "Unexpected PNG metadata");
    i = next;
  }
  requireEvidence(end && data.length > 0, "Incomplete PNG");
  const stride = 1 + width * rgb,
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: stride * height });
  requireEvidence(raw.length === stride * height, "Truncated image");
  for (let i = 0; i < raw.length; i += stride) requireEvidence((raw[i] ?? 5) <= 4, "Invalid scanline");
}

/** Runs inside the page. Only the boolean crosses into the test process.
 * Form values can be visible without appearing in innerText. */
export function unsafeReviewCapture(sample?: string | null) {
  const text =
    sample ??
    [
      document.body.innerText,
      location.hash,
      location.search,
      ...Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea"))
        .filter(
          (field) => field.getClientRects().length > 0 && getComputedStyle(field).visibility !== "hidden",
        )
        .map((field) => field.value),
    ].join("\n");
  return /p[fx]1\.|fpv1\.|[\w.+-]+@[\w.-]+\.[a-z]+|(?:^|[^a-zA-Z0-9_-])[a-zA-Z0-9_-]{43}(?:$|[^a-zA-Z0-9_-])/iu.test(
    text,
  );
}

/** Keep personal addresses out of captures using the product's real rail control. */
export async function compactNavigation(page: Page) {
  if ((page.viewportSize()?.width ?? 0) < 1024) return;
  const { expect } = await import("@playwright/test");
  const control = page.getByRole("button", { name: "Collapse sidebar", exact: true });
  const collapsed = page.getByRole("button", { name: "Expand sidebar", exact: true });
  await expect(control.or(collapsed)).toBeVisible();
  if (await control.isVisible()) await control.click();
  await expect(collapsed).toBeVisible();
}

/** Inspect the actual surface twice, not a synthetic picture of it. The shared
 * shot helper retains its own allowlist, viewport and device-scale semantics. */
export async function recordState<F extends Feature>(
  page: Page,
  feature: F,
  state: Stage<F>,
  root: string,
  check: () => Promise<void>,
  touch: string = root,
) {
  const { test, expect } = await import("@playwright/test");
  const { screenChecks } = await import("./agent-section");
  const { shot } = await import("../tests/env");
  const { writesScreenshots } = await import("./screenshots");
  const info = test.info(),
    dir = process.env.OCW_E2E_SCREENSHOT_DIR;
  const save = !!dir && writesScreenshots(info.file, process.env.OCW_E2E_SCREENSHOT_SPECS);
  const viewport = page.viewportSize();
  requireEvidence(
    !!viewport && viewports.some((v) => v.width === viewport.width && v.height === viewport.height),
    "Unexpected browser size",
  );
  requireEvidence(info.file.endsWith(`delg-${feature}.spec.ts`), "Wrong evidence producer");
  const browser = page.context().browser();
  requireEvidence(browser !== null && browser.browserType().name() === "chromium", "Expected Chromium");
  const chromiumVersion = browser.version();
  const prior = await page.evaluate(() => ({
    colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? ("dark" as const) : ("light" as const),
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches
      ? ("reduce" as const)
      : ("no-preference" as const),
  }));
  await page.mouse.move(viewport.width - 3, viewport.height - 3);
  await page.locator(root).first().scrollIntoViewIfNeeded();
  try {
    for (const theme of themes) {
      // Exercise each real state at both motion preferences without duplicating the image set.
      const reduce = theme === "dark";
      await page.emulateMedia({ colorScheme: theme, reducedMotion: reduce ? "reduce" : "no-preference" });
      await expect
        .poll(() =>
          page.evaluate(() => {
            const node = document.documentElement;
            if (node.classList.contains("dark")) return "dark";
            if (node.classList.contains("light")) return "light";
            return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
          }),
        )
        .toBe(theme);
      await check();
      const reducedMotion = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
      expect(reducedMotion).toBe(reduce);
      if (reducedMotion) {
        await expect
          .poll(() =>
            page
              .locator(root)
              .first()
              .evaluate((element) =>
                element
                  .getAnimations({ subtree: true })
                  .some(
                    (animation) =>
                      animation.playState === "running" &&
                      animation.effect?.getComputedTiming().iterations === Infinity,
                  ),
              ),
          )
          .toBe(false);
      }
      const capture: Capture = {
        chromiumVersion,
        reducedMotion,
        feature,
        state,
        theme,
        ...viewport,
        devicePixelRatio: await page.evaluate(() => window.devicePixelRatio),
        scale: "device",
        at: Date.now(),
      };
      const name = caseName(capture);
      await screenChecks(page, name, { root, touch });
      await expect(
        page.locator("input[type=password]:visible,[data-testid=private-confirmation]:visible"),
      ).toHaveCount(0);
      const sensitive = await page.evaluate(unsafeReviewCapture, null);
      expect(sensitive, "Unsafe visible content in review").toBe(false);
      if (save && dir) {
        const path = join(dir, `${name}.png`);
        requireEvidence(!existsSync(path), "Refusing to overwrite a previous run");
        await shot(page, name);
        capture.at = Date.now();
        requireEvidence(readFileSync(path).byteLength > 24, "Missing screenshot");
        await check();
        appendFileSync(join(dir, "captures.jsonl"), `${JSON.stringify(capture)}\n`, { mode: 0o600 });
      } else await check();
    }
    if (viewport.width === 390) {
      // Exercise the same real state on a narrower phone and at the CSS
      // viewport of a 1440 × 900 display at 200% zoom. Keep the primary
      // screenshot set at exactly the two requested sizes and both themes.
      try {
        for (const size of [
          { width: 320, height: 844 },
          { width: 720, height: 450 },
        ]) {
          await page.setViewportSize(size);
          await page.locator(root).first().scrollIntoViewIfNeeded();
          await check();
          await screenChecks(page, `delg-${feature}-${state}-reflow-${size.width}`, { root, touch });
        }
      } finally {
        if (!page.isClosed()) await page.setViewportSize(viewport);
      }
      await check();
    }
  } finally {
    if (!page.isClosed()) await page.emulateMedia(prior);
  }
}
