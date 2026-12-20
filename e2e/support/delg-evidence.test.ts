import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  type Capture,
  checkedImage,
  type RunInventory,
  requiredCases,
  unsafeReviewCapture,
  verifyInventory,
} from "./delg-evidence";

it("refuses a protected input value, link, receipt, account or preview in the visible review", () => {
  const probe = "a".repeat(43);
  for (const value of [
    `px1.${probe}`,
    `pf1.${probe}`,
    `fpv1.${probe}`,
    `#pf1.${probe}`,
    `first.${probe}@example.test`,
    probe,
  ])
    expect(unsafeReviewCapture(value)).toBe(true);
  expect(unsafeReviewCapture("Download ZIP · 24 hours remaining")).toBe(false);
  expect(unsafeReviewCapture("Version 2 · 00f9be35-a781-4155-b0c7-58c1e4cd9670")).toBe(false);
});

function chunk(kind: string, data: Buffer) {
  const header = Buffer.alloc(8),
    footer = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  header.write(kind, 4);
  footer.writeUInt32BE(crc32(data, crc32(kind)));
  return Buffer.concat([header, data, footer]);
}
function image(width: number, height: number) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(Buffer.alloc(height * (3 * width + 1)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const inventory = (): RunInventory => ({
  start: 1000,
  end: 2200,
  status: "passed",
  cases: requiredCases.map(({ state, feature, width, height, theme }) => ({
    feature,
    state,
    width,
    height,
    theme,
    devicePixelRatio: width === 390 ? 2 : 1,
    chromiumVersion: "156.0.8078.4",
    reducedMotion: theme === "dark",
    scale: "device",
    at: 1500,
  })),
  tests: [...new Set(requiredCases.map(({ feature, width }) => `${feature}/${width}`))].map((key) => ({
    key,
    passed: /^(?:mandate|learning|export)\//u.test(key) ? 2 : 1,
    failed: 0,
    skipped: 0,
  })),
  local: [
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
  ].map((key) => ({ key, passed: 1, failed: 0, skipped: 0 })),
});
const valid = inventory();
const mobile = valid.cases.find((c) => c.width === 390) as Capture;
describe("responsive review evidence", () => {
  it("covers the 40 exact states, two viewports and two themes", () => {
    expect(requiredCases).toHaveLength(160);
    expect(verifyInventory(valid)).toHaveLength(160);
  });
  it.each([2, 2.625])(
    "checks the real measured density %s including fractional scale",
    (devicePixelRatio) => {
      const here = { ...mobile, devicePixelRatio };
      expect(() =>
        checkedImage(
          here,
          image(Math.round(390 * devicePixelRatio), Math.round(844 * devicePixelRatio)),
          1500,
          valid,
        ),
      ).not.toThrow();
      expect(() => checkedImage(here, image(390, 844), 1500, valid)).toThrow();
      expect(() => checkedImage({ ...here, scale: "css" }, image(390, 844), 1500, valid)).not.toThrow();
    },
  );
  it("requires a real reduced-motion sample for every screen and layout", () => {
    const v = inventory();
    Object.assign(v.cases.find((c) => c.theme === "dark") ?? {}, { reducedMotion: false });
    expect(() => verifyInventory(v)).toThrow("Unverified motion preference");
  });
  it.each(["different", "undisclosed"])("rejects a browser build marked %s", (kind) => {
    const v = inventory();
    Object.assign(v.cases[1] ?? {}, {
      chromiumVersion: kind === "different" ? "155.0.8000.1" : "unreported",
    });
    expect(() => verifyInventory(v)).toThrow("Missing or inconsistent Chromium version");
  });
  it("rejects stale, invalid, truncated and incorrect images", () => {
    const bytes = image(780, 1688);
    expect(() => checkedImage(mobile, bytes, 800, valid)).toThrow();
    expect(() => checkedImage(mobile, Buffer.alloc(24), 1500, valid)).toThrow();
    expect(() => checkedImage(mobile, bytes.subarray(0, -10), 1500, valid)).toThrow();
    const other = Buffer.from(bytes);
    other[33] = 33;
    expect(() => checkedImage(mobile, other, 1500, valid)).toThrow();
  });
  it.each([
    "missing",
    "duplicate",
    "dark",
    "viewport",
    "bypass",
    "skipped",
    "empty",
    "partial",
    "stale",
    "trace",
    "hidden result",
    "missing control",
    "repeated control",
  ])("refuses %s evidence", (kind) => {
    const v = inventory();
    if (kind === "missing") v.cases.pop();
    if (kind === "duplicate") v.cases[0] = v.cases[1] as Capture;
    if (kind === "dark") v.cases = v.cases.filter((c) => c.theme === "light");
    if (kind === "viewport") Object.assign(v.cases[0] ?? {}, { width: 393 });
    if (kind === "bypass") Object.assign(v.cases[0] ?? {}, { redacted: true });
    if (kind === "skipped") Object.assign(v.tests[0] ?? {}, { skipped: 1 });
    if (kind === "empty") Object.assign(v.local[0] ?? {}, { passed: 0 });
    if (kind === "partial") v.local.pop();
    if (kind === "stale") v.start = 1700;
    if (kind === "trace") Object.assign(v, { trace: { headers: "x-ocw-confirmation" } });
    if (kind === "hidden result") v.tests.pop();
    // The organization-scope mandate has no extra screenshot. All PNGs could
    // exist even when that required positive and veto case was filtered out.
    if (kind === "missing control")
      Object.assign(v.tests.find(({ key }) => key === "mandate/1440") ?? {}, { passed: 1 });
    if (kind === "repeated control")
      Object.assign(v.tests.find(({ key }) => key === "sharing/390") ?? {}, { passed: 2 });
    expect(() => verifyInventory(v)).toThrow();
  });
});
