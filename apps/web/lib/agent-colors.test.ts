import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_COLORS } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { AGENT_COLOR_VALUES, agentColorVar, agentSoftVar } from "./agent-colors";

/**
 * The agent palette (07.23 D-08, UI-SPEC § 3.3, A2): every solid is readable on the surfaces it sits on in its theme,
 * and the swatch check mark reads on every swatch. The contrast is computed from the declared oklch values (oklch →
 * linear sRGB, clipped to the gamut → WCAG relative luminance), and the base tokens come from a parsed copy of
 * `globals.css`, so a drift in either the CSS or the table fails here.
 */

const css = readFileSync(join(__dirname, "../app/globals.css"), "utf8");

/** The declarations of the first rule whose selector is exactly `selector` (these blocks have no nested braces). */
function block(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = css.search(new RegExp(`(^|\\n)${escaped} \\{`));
  if (start < 0) throw new Error(`no ${selector} block in globals.css`);
  const open = css.indexOf("{", start);
  return css.slice(open + 1, css.indexOf("}", open));
}

function token(decls: string, name: string): string {
  const m = decls.match(new RegExp(`(?:^|[\\s;])--${name}:\\s*([^;]+);`));
  if (!m?.[1]) throw new Error(`--${name} not declared`);
  return m[1].trim();
}

type Oklch = readonly [number, number, number];

function parseOklch(value: string): Oklch {
  const m = value.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (!m) throw new Error(`not a plain oklch() value: ${value}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** WCAG 2 relative luminance of an oklch colour (Björn Ottosson's OKLab matrices; out-of-gamut channels clipped). */
function luminance([L, C, H]: Oklch): number {
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (v: number) => Math.min(1, Math.max(0, v));
  const r = clip(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  const g = clip(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  const bl = clip(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function contrast(x: Oklch, y: Oklch): number {
  const a = luminance(x);
  const b = luminance(y);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const THEMES = { light: block(":root"), dark: block(".dark") } as const;
const WHITE: Oklch = [1, 0, 0];

describe("the colour maths", () => {
  it("matches known WCAG ratios", () => {
    expect(contrast(WHITE, [0, 0, 0])).toBeCloseTo(21, 1);
    expect(contrast(WHITE, WHITE)).toBe(1);
    // Tailwind indigo-600 (#4f46e5) on white measures 6.29:1 from its hex; the spec's oklch rounding lands close.
    const indigo = contrast(parseOklch(AGENT_COLOR_VALUES.light.indigo), WHITE);
    expect(indigo).toBeGreaterThan(6.1);
    expect(indigo).toBeLessThan(6.6);
  });
});

describe("the eight agent colours (UI-SPEC § 3.3)", () => {
  it("declares the contract's eight keys, in order, in both themes", () => {
    for (const theme of ["light", "dark"] as const) {
      expect(Object.keys(AGENT_COLOR_VALUES[theme])).toEqual([...AGENT_COLORS]);
    }
  });

  it("the CSS declares exactly the table's values, the soft mixes and the Tailwind mappings", () => {
    const mix = { light: "14%", dark: "22%" } as const;
    for (const theme of ["light", "dark"] as const) {
      for (const key of AGENT_COLORS) {
        expect(token(THEMES[theme], `agent-${key}`)).toBe(AGENT_COLOR_VALUES[theme][key]);
        expect(token(THEMES[theme], `agent-${key}-soft`)).toBe(
          `color-mix(in oklch, var(--agent-${key}) ${mix[theme]}, transparent)`,
        );
      }
    }
    const tw = block("@theme inline");
    for (const key of AGENT_COLORS) {
      expect(token(tw, `color-agent-${key}`)).toBe(`var(--agent-${key})`);
      expect(token(tw, `color-agent-${key}-soft`)).toBe(`var(--agent-${key}-soft)`);
    }
  });

  for (const theme of ["light", "dark"] as const) {
    for (const surface of ["background", "card", "sidebar"] as const) {
      it(`every ${theme} solid is at least 4.5:1 on --${surface}`, () => {
        const base = parseOklch(token(THEMES[theme], surface));
        for (const key of AGENT_COLORS) {
          const ratio = contrast(parseOklch(AGENT_COLOR_VALUES[theme][key]), base);
          expect(ratio, `${theme} ${key} on --${surface}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }

  it("the swatch check reads on every swatch: white in light, --background in dark", () => {
    const darkBg = parseOklch(token(THEMES.dark, "background"));
    for (const key of AGENT_COLORS) {
      const light = contrast(parseOklch(AGENT_COLOR_VALUES.light[key]), WHITE);
      const dark = contrast(parseOklch(AGENT_COLOR_VALUES.dark[key]), darkBg);
      expect(light, `white on light ${key}: ${light.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      expect(dark, `--background on dark ${key}: ${dark.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the CSS says what the colours are for", () => {
    expect(css).toContain("07.23 D-08 agent identity colours: categorical, never text");
  });
});

describe("agentColorVar / agentSoftVar", () => {
  it("name the theme variables", () => {
    expect(agentColorVar("rose")).toBe("var(--agent-rose)");
    expect(agentSoftVar("rose")).toBe("var(--agent-rose-soft)");
  });
});
