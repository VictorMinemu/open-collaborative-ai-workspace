import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Phase 34 (UI-SPEC § Color, "Contrast"): every text pair the personal WhatsApp surfaces use, recomputed from the
 * tokens. A pure proof like `fog-contrast.test.ts` (33): the app tokens come from `globals.css` (`:root` for light,
 * `.dark` over it for dark), the status-pill colours from the pinned Tailwind `theme.css`; `oklch()` is converted to
 * sRGB, translucent fills are composited over `--card` in gamma-encoded sRGB, and the WCAG 2.x ratio is taken. Text
 * pairs need 4.5:1, non-text pairs (checked controls, focus ring) 3:1. Never lower a threshold: change the token.
 */

const css = readFileSync(join(__dirname, "../../../app/globals.css"), "utf8");
const tailwind = readFileSync(
  createRequire(join(__dirname, "../../../package.json")).resolve("tailwindcss/theme.css"),
  "utf8",
);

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

const PALETTE = tokens(tailwind);
const ROOT = tokens(block(":root"));
const THEMES = { light: ROOT, dark: { ...ROOT, ...tokens(block(".dark")) } } as const;
type Theme = keyof typeof THEMES;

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

/** An app token (`--name`) for a theme, or a Tailwind palette colour (`amber-800`). */
function color(theme: Theme, name: string): Rgba {
  const value = /^[a-z]+-\d{2,3}$/.test(name) ? PALETTE[`color-${name}`] : THEMES[theme][name];
  if (!value) throw new Error(`${name} not declared (${theme})`);
  const ref = value.match(/^var\(--([\w-]+)\)$/);
  if (ref) return color(theme, ref[1] as string);
  const ok = value.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (!ok) throw new Error(`unsupported colour value for ${name}: ${value}`);
  const L = Number(ok[1]) / (ok[2] ? 100 : 1);
  return fromOklch(L, Number(ok[3]), Number(ok[4]));
}

/** `top` painted over `under` (source-over, gamma-encoded sRGB); `under` must be opaque. */
function over(top: Rgba, under: Rgba): Rgba {
  const mix = (t: number, u: number) => t * top.a + u * (1 - top.a);
  return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), a: 1 };
}

const luminance = (c: Rgba) => 0.2126 * decode(c.r) + 0.7152 * decode(c.g) + 0.0722 * decode(c.b);

function ratio(text: Rgba, surface: Rgba): number {
  const x = luminance(over(text, surface));
  const y = luminance(surface);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** A surface: a colour name, optionally at an alpha over `--card` (`primary/10` → `["primary", 0.1]`). */
type Surface = string | readonly [string, number];
function surface(theme: Theme, s: Surface): Rgba {
  const card = color(theme, "card");
  if (typeof s === "string") return over(color(theme, s), card);
  return over({ ...color(theme, s[0]), a: s[1] }, card);
}

type Pair = { text: string; on: Surface };
type Row = { name: string; light: Pair; dark: Pair; spec: { light: number; dark: number }; min: number };

const same = (text: string, on: Surface) => ({ light: { text, on }, dark: { text, on } });

/** The UI-SPEC contrast table, row for row, with the ratio it records. */
const ROWS: Row[] = [
  {
    name: "--foreground on card",
    ...same("foreground", "card"),
    spec: { light: 17.73, dark: 16.6 },
    min: 4.5,
  },
  {
    name: "--muted-foreground on card (hints, meta)",
    ...same("muted-foreground", "card"),
    spec: { light: 5.53, dark: 6.46 },
    min: 4.5,
  },
  {
    name: "--muted-foreground on --muted (risk box, plates)",
    ...same("muted-foreground", "muted"),
    spec: { light: 5.02, dark: 5.78 },
    min: 4.5,
  },
  {
    name: "--foreground on --muted (code plate, chips)",
    ...same("foreground", "muted"),
    spec: { light: 16.11, dark: 14.85 },
    min: 4.5,
  },
  {
    name: "--primary-text on card (links)",
    ...same("primary-text", "card"),
    spec: { light: 5.99, dark: 5.26 },
    min: 4.5,
  },
  {
    name: "--primary-foreground on --primary (primary buttons)",
    ...same("primary-foreground", "primary"),
    spec: { light: 5.73, dark: 4.7 },
    min: 4.5,
  },
  {
    name: "Suggested chip: --primary-text on primary/10",
    ...same("primary-text", ["primary", 0.1]),
    spec: { light: 5.18, dark: 4.83 },
    min: 4.5,
  },
  {
    name: "--destructive-text on card (Disconnect, errors)",
    ...same("destructive-text", "card"),
    spec: { light: 6.42, dark: 5.45 },
    min: 4.5,
  },
  {
    name: "--destructive-foreground on --destructive (purge buttons)",
    ...same("destructive-foreground", "destructive"),
    // The UI-SPEC table records 5.02 for dark; the dark tokens measure 4.94 (still above 4.5).
    spec: { light: 4.56, dark: 4.94 },
    min: 4.5,
  },
  {
    name: "Pending pill",
    light: { text: "amber-800", on: "amber-100" },
    dark: { text: "amber-300", on: ["amber-400", 0.15] },
    spec: { light: 6.41, dark: 9.57 },
    min: 4.5,
  },
  {
    name: "Succeeded pill",
    light: { text: "emerald-800", on: "emerald-100" },
    dark: { text: "emerald-300", on: ["emerald-400", 0.15] },
    spec: { light: 6.68, dark: 9.44 },
    min: 4.5,
  },
  {
    name: "Failed pill",
    light: { text: "red-800", on: "red-100" },
    dark: { text: "red-300", on: ["red-400", 0.15] },
    spec: { light: 6.86, dark: 7.98 },
    min: 4.5,
  },
  {
    // The UI-SPEC prose quotes --primary-text's 5.26 for dark; a checked control paints the --primary fill: 3.85.
    name: "Checked control: --primary on card (non-text)",
    ...same("primary", "card"),
    spec: { light: 5.99, dark: 3.85 },
    min: 3,
  },
  {
    name: "Focus ring: --ring on card (non-text)",
    ...same("ring", "card"),
    spec: { light: 5.99, dark: 5.26 },
    min: 3,
  },
];

const fmt = (n: number) => `${n.toFixed(2)}:1`;

describe("the personal WhatsApp contrast table (UI-SPEC § Color)", () => {
  for (const row of ROWS) {
    for (const theme of ["light", "dark"] as const) {
      it(`${row.name} (${theme}) is at least ${row.min}:1`, () => {
        const pair = row[theme];
        const r = ratio(color(theme, pair.text), surface(theme, pair.on));
        expect(r, `${row.name}, ${theme}: ${fmt(r)}`).toBeGreaterThanOrEqual(row.min);
        // The recorded value, so the table and the tokens cannot drift apart unnoticed.
        expect(
          Math.abs(r - row.spec[theme]),
          `${row.name}, ${theme}: ${fmt(r)} vs ${row.spec[theme]}`,
        ).toBeLessThan(0.06);
      });
    }
  }

  it("keeps QR modules black on the white plate at 21:1 in both themes (the plate never follows the theme)", () => {
    expect(ratio(fromOklch(0, 0, 0), fromOklch(1, 0, 0))).toBeCloseTo(21, 1);
  });
});

describe("the colour maths", () => {
  it("matches known WCAG ratios and compositing", () => {
    const white = fromOklch(1, 0, 0);
    const black = fromOklch(0, 0, 0);
    expect(ratio(black, white)).toBeCloseTo(21, 1);
    expect(ratio(white, white)).toBe(1);
    expect(over({ ...black, a: 0.5 }, white).r).toBeCloseTo(0.5, 3);
    // Tailwind zinc-500 (#71717a) measures 4.83:1 on white from its hex.
    expect(ratio(color("light", "zinc-500"), white)).toBeCloseTo(4.83, 1);
  });
});
