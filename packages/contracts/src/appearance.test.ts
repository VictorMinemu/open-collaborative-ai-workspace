import { describe, expect, it } from "vitest";
import {
  ACCENT_PRESETS,
  AccentColor,
  AppearanceUpdate,
  DEFAULT_APPEARANCE,
  EMPTY_APPEARANCE,
  MyAppearance,
  resolveAppearance,
} from "./appearance";
import { APPEARANCE_SURFACES, accentPalette, blend, contrastRatio } from "./appearance-color";

describe("appearance layers (ADR-0163)", () => {
  it("looks as it always did when nobody chose anything", () => {
    expect(resolveAppearance()).toEqual(DEFAULT_APPEARANCE);
    expect(resolveAppearance(EMPTY_APPEARANCE, EMPTY_APPEARANCE)).toEqual(DEFAULT_APPEARANCE);
  });

  it("takes the person's value, then the company's, value by value", () => {
    const company = { ...EMPTY_APPEARANCE, theme: "dark", accent: "#0f766e", clock: "h24" } as const;
    expect(resolveAppearance({ ...EMPTY_APPEARANCE, theme: "light" }, company)).toEqual({
      ...DEFAULT_APPEARANCE,
      theme: "light",
      accent: "#0f766e",
      clock: "h24",
    });
  });

  it("accepts a colour as data only", () => {
    expect(AccentColor.parse("#2563EB")).toBe("#2563eb");
    for (const bad of [
      "red",
      "#fff",
      "#12345g",
      "#2563eb;",
      "#2563eb\n",
      "var(--x)",
      "url(https://a.test)",
      "rgb(0 0 0)",
      "",
    ])
      expect(AccentColor.safeParse(bad).success, bad).toBe(false);
  });

  it("refuses an empty change and an unknown key", () => {
    expect(AppearanceUpdate.safeParse({}).success).toBe(false);
    expect(AppearanceUpdate.safeParse({ css: "body{}" }).success).toBe(false);
    expect(AppearanceUpdate.parse({ theme: null })).toEqual({ theme: null });
  });

  it("reads a value a newer server added as not chosen", () => {
    const read = MyAppearance.parse({
      person: { ...EMPTY_APPEARANCE, theme: "sepia", clock: "h24", motion: "off" },
      company: EMPTY_APPEARANCE,
    });
    expect(read.person).toEqual({ ...EMPTY_APPEARANCE, clock: "h24" });
  });
});

/** Every hue at every lightness, greys and extremes included. */
function sweep(): string[] {
  const out = ["#000000", "#ffffff", "#808080", "#ffff00", "#00ff00", "#0000ff", "#ff00ff", "#fffffe"];
  for (let r = 0; r <= 255; r += 51)
    for (let g = 0; g <= 255; g += 51)
      for (let b = 0; b <= 255; b += 51)
        out.push(`#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`);
  return out;
}

describe("accent colours (ADR-0163)", () => {
  it("every colour anybody can pick stays readable in both modes", () => {
    for (const hex of [...sweep(), ...ACCENT_PRESETS.map((p) => p.value)]) {
      const palette = accentPalette(hex);
      for (const mode of ["light", "dark"] as const) {
        const t = palette[mode];
        const say = (what: string) => `${hex} ${mode} ${what} ${JSON.stringify(t)}`;
        for (const value of Object.values(t)) expect(value, say("hex")).toMatch(/^#[0-9a-f]{6}$/);
        expect(contrastRatio(t.primary, t.primaryForeground), say("text on a fill")).toBeGreaterThanOrEqual(
          4.5,
        );
        expect(contrastRatio(t.brandSoft, t.brandSoftForeground), say("soft")).toBeGreaterThanOrEqual(4.5);
        for (const surface of Object.values(APPEARANCE_SURFACES[mode])) {
          expect(contrastRatio(t.primary, surface), say(`fill on ${surface}`)).toBeGreaterThanOrEqual(2.99);
          expect(contrastRatio(t.primaryText, surface), say(`text on ${surface}`)).toBeGreaterThanOrEqual(
            4.5,
          );
          const tint = blend(t.primary, surface, 0.1);
          expect(contrastRatio(t.primaryText, tint), say(`text on its tint`)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("keeps a colour that already works and says when it moved one", () => {
    const blue = accentPalette("#2563eb");
    expect(blue.light.primary).toBe("#2563eb");
    expect(blue.adjusted.light).toBe(false);
    expect(accentPalette("#ffffff").adjusted.light).toBe(true);
    expect(accentPalette("#000000").adjusted.dark).toBe(true);
  });

  it("puts dark text on a light accent instead of turning it brown", () => {
    expect(accentPalette("#facc15").dark).toMatchObject({ primary: "#facc15", primaryForeground: "#18181b" });
  });
});
