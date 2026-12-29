import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Phase 33 D-01 (UI-SPEC § 2.5): text over the fog stays legible. A pure proof, no DOM: the tokens are parsed from
 * `globals.css` (`:root` for light, `.dark` over it for dark), `oklch()`, `var()` and `color-mix(in oklch, <c> P%,
 * transparent)` are evaluated to sRGB with an alpha, layers are composited source-over in gamma-encoded sRGB, and the
 * WCAG 2.x ratio is taken. The worst fog under a text is the composite that brings it closest to the text: each cloud
 * alone over `--background`, or every cloud stacked in DOM order. Never lower the 4.5 threshold to pass: lower the
 * offending `--fog-*` alpha in globals.css instead. Every assertion message carries the measured ratio.
 */

const css = readFileSync(join(__dirname, "../../../app/globals.css"), "utf8");

/** The declarations of the first rule whose selector is exactly `selector` (these token blocks have no nested braces). */
function block(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = css.search(new RegExp(`(^|\\n)${escaped} \\{`));
  if (start < 0) throw new Error(`no ${selector} block in globals.css`);
  const open = css.indexOf("{", start);
  return css.slice(open + 1, css.indexOf("}", open));
}

function tokens(decls: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of decls.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    out[m[1] as string] = (m[2] as string).replace(/\s+/g, " ").trim();
  }
  return out;
}

const ROOT = tokens(block(":root"));
const THEMES = { light: ROOT, dark: { ...ROOT, ...tokens(block(".dark")) } } as const;
type Theme = keyof typeof THEMES;

/** A gamma-encoded sRGB colour, channels 0–1, with its alpha. */
type Rgba = { r: number; g: number; b: number; a: number };

const encode = (v: number) => {
  const c = Math.min(1, Math.max(0, v));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
};
const decode = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** oklch → OKLab → linear sRGB (Björn Ottosson's matrices), clipped to the gamut, gamma-encoded. */
function fromOklch(L: number, C: number, H: number, a = 1): Rgba {
  const h = (H * Math.PI) / 180;
  const A = C * Math.cos(h);
  const B = C * Math.sin(h);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return {
    r: encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a,
  };
}

/** Evaluates the subset of CSS colour syntax the tokens use. */
function color(theme: Theme, value: string): Rgba {
  const v = value.trim();
  const ref = v.match(/^var\(--([\w-]+)\)$/);
  if (ref) {
    const resolved = THEMES[theme][ref[1] as string];
    if (!resolved) throw new Error(`--${ref[1]} not declared for ${theme}`);
    return color(theme, resolved);
  }
  const ok = v.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/);
  if (ok) {
    const alpha = ok[4] === undefined ? 1 : Number(ok[4]) / (ok[5] ? 100 : 1);
    return fromOklch(Number(ok[1]), Number(ok[2]), Number(ok[3]), alpha);
  }
  const mix = v.match(/^color-mix\(in oklch, (.+) ([\d.]+)%, transparent\)$/);
  if (mix) {
    const base = color(theme, mix[1] as string);
    return { ...base, a: (base.a * Number(mix[2])) / 100 };
  }
  throw new Error(`unsupported colour value: ${v}`);
}

const token = (theme: Theme, name: string) => color(theme, `var(--${name})`);

/** `top` painted over `under` (source-over, gamma-encoded sRGB); `under` must be opaque. */
function over(top: Rgba, under: Rgba): Rgba {
  const mixc = (t: number, u: number) => t * top.a + u * (1 - top.a);
  return { r: mixc(top.r, under.r), g: mixc(top.g, under.g), b: mixc(top.b, under.b), a: 1 };
}

const withAlpha = (c: Rgba, factor: number): Rgba => ({ ...c, a: c.a * factor });
const luminance = (c: Rgba) => 0.2126 * decode(c.r) + 0.7152 * decode(c.g) + 0.0722 * decode(c.b);

function ratio(text: Rgba, surface: Rgba): number {
  const x = luminance(over(text, surface));
  const y = luminance(surface);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Every fog the text can land on: each cloud alone over the background, and all of them stacked in DOM order. */
function fogComposites(theme: Theme, clouds: readonly string[], strength: number): Rgba[] {
  const bg = token(theme, "background");
  const layers = clouds.map((c) => withAlpha(token(theme, `fog-${c}`), strength));
  return [...layers.map((layer) => over(layer, bg)), layers.reduce((acc, layer) => over(layer, acc), bg)];
}

const HERO = ["indigo", "violet", "blue", "warm"] as const;
const SUBTLE = ["indigo", "violet", "blue"] as const;

/** The lowest ratio of `text` over each surface. */
const worst = (text: Rgba, surfaces: Rgba[]) => Math.min(...surfaces.map((s) => ratio(text, s)));
const fmt = (n: number) => `${n.toFixed(2)}:1`;

const onPanel = (theme: Theme) =>
  fogComposites(theme, HERO, 1).map((fog) => over(token(theme, "fog-panel"), fog));

describe("the colour maths", () => {
  it("matches known WCAG ratios and compositing", () => {
    const white = fromOklch(1, 0, 0);
    const black = fromOklch(0, 0, 0);
    expect(ratio(black, white)).toBeCloseTo(21, 1);
    expect(ratio(white, white)).toBe(1);
    // Half-transparent black over white composites to mid grey (#808080 → 0.502 encoded).
    expect(over({ ...black, a: 0.5 }, white).r).toBeCloseTo(0.5, 3);
    // Tailwind zinc-500 (#71717a = oklch(0.552 0.016 285.938)) measures 4.83:1 on white from its hex.
    expect(ratio(fromOklch(0.552, 0.016, 285.938), white)).toBeCloseTo(4.83, 1);
  });
});

describe("the fog panel (UI-SPEC § 1.2, § 2.5)", () => {
  it("mixes the background at exactly 80 % in both themes", () => {
    for (const theme of ["light", "dark"] as const) {
      const panel = THEMES[theme]["fog-panel"];
      expect(panel, theme).toBe("color-mix(in oklch, var(--background) 80%, transparent)");
      expect(token(theme, "fog-panel").a).toBeCloseTo(0.8, 6);
    }
  });

  for (const theme of ["light", "dark"] as const) {
    for (const text of ["foreground", "muted-foreground", "primary-text"]) {
      it(`keeps --${text} at least 4.5:1 on the panel over the worst hero fog (${theme})`, () => {
        const r = worst(token(theme, text), onPanel(theme));
        expect(r, `--${text} on panel, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe("the CTA fill (UI-SPEC § 1.3, § 2.5)", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`keeps --primary-foreground at least 4.5:1 on the flat --primary fill (${theme})`, () => {
      const r = ratio(token(theme, "primary-foreground"), token(theme, "primary"));
      expect(r, `CTA label, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe("text straight on the fog (UI-SPEC § 2.5, § 3)", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`keeps --muted-foreground at least 4.5:1 on the subtle fog (${theme})`, () => {
      const strength = Number(THEMES[theme]["fog-subtle"]);
      expect(strength, `--fog-subtle (${theme})`).toBeGreaterThan(0);
      const r = worst(token(theme, "muted-foreground"), fogComposites(theme, SUBTLE, strength));
      expect(r, `muted on subtle fog, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("measures muted text straight on the hero fog below 4.5:1 (rule O1: text never sits on the fog)", () => {
    const measured = (["light", "dark"] as const).map((theme) => ({
      theme,
      r: worst(token(theme, "muted-foreground"), fogComposites(theme, HERO, 1)),
    }));
    const label = measured.map(({ theme, r }) => `${theme} ${fmt(r)}`).join(", ");
    expect(Math.min(...measured.map((m) => m.r)), `muted on hero fog: ${label}`).toBeLessThan(4.5);
  });
});

// ---------------------------------------------------------------- Phase 35 (35 UI-SPEC § Color, D-15)

describe("the stage and tour tokens (35 UI-SPEC § Color)", () => {
  it("declares --fog-glow and --tour-scrim with the UI-SPEC values in both themes", () => {
    expect(THEMES.light["fog-glow"]).toBe("color-mix(in oklch, oklch(1 0 0) 55%, transparent)");
    expect(THEMES.dark["fog-glow"]).toBe("color-mix(in oklch, oklch(0.72 0.12 280) 18%, transparent)");
    expect(THEMES.light["tour-scrim"]).toBe("oklch(0.21 0.006 285.885 / 0.5)");
    expect(THEMES.dark["tour-scrim"]).toBe("oklch(0 0 0 / 0.6)");
  });
});

/**
 * The stage's surfaces: the 80 % panel over every hero fog, without the completion glow and with it at its centre
 * (full `--fog-glow`, the most it ever adds). The top bar uses the same panel.
 */
function stagePanels(theme: Theme): Rgba[] {
  const fogs = fogComposites(theme, HERO, 1);
  const glowed = fogs.map((fog) => over(token(theme, "fog-glow"), fog));
  return [...fogs, ...glowed].map((fog) => over(token(theme, "fog-panel"), fog));
}
/** The progress track: `bg-foreground/10` over each stage panel. */
const tracks = (theme: Theme) =>
  stagePanels(theme).map((panel) => over(withAlpha(token(theme, "foreground"), 0.1), panel));

describe("the onboarding stage on the fog, with and without the glow (35 UI-SPEC § Contrast)", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const text of ["foreground", "muted-foreground", "primary-text"]) {
      it(`keeps --${text} at least 4.5:1 on the stage panel (${theme})`, () => {
        const r = worst(token(theme, text), stagePanels(theme));
        expect(r, `--${text} on the stage panel, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(4.5);
      });
    }

    it(`keeps the progress fill --primary-text at least 3:1 against its track (${theme})`, () => {
      const r = worst(token(theme, "primary-text"), tracks(theme));
      expect(r, `progress fill vs track, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(3);
    });
  }

  it("measures dark --primary below 3:1 on the track (why the fill uses --primary-text)", () => {
    const r = worst(token("dark", "primary"), tracks("dark"));
    expect(r, `dark --primary vs track: ${fmt(r)}`).toBeLessThan(3);
  });
});

describe("the guided tour (35 UI-SPEC § Contrast)", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const text of ["foreground", "muted-foreground"]) {
      it(`keeps --${text} at least 4.5:1 on the coachmark's --popover (${theme})`, () => {
        const r = ratio(token(theme, text), token(theme, "popover"));
        expect(r, `--${text} on popover, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(4.5);
      });
    }

    it(`keeps the spotlight ring at least 3:1 against its --background offset (${theme})`, () => {
      const r = ratio(token(theme, "ring"), token(theme, "background"));
      expect(r, `ring vs background, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(3);
    });
  }

  it("measures the light ring below 3:1 on the scrim alone (why the ring has an offset)", () => {
    const scrimmed = over(token("light", "tour-scrim"), token("light", "background"));
    const r = ratio(token("light", "ring"), scrimmed);
    expect(r, `light ring vs scrim: ${fmt(r)}`).toBeLessThan(3);
  });
});
