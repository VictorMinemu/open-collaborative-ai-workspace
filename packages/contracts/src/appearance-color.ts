/**
 * The accent colour of a person or a company (ADR-0163), derived in code from one `#rrggbb`. The value a person types
 * never reaches a stylesheet: it is parsed to numbers here, and every colour the app paints is computed from them and
 * written back as `#rrggbb`. Lightness moves until the contrast is reached; hue and chroma stay as close as sRGB allows.
 */

type Rgb = readonly [number, number, number];
interface Oklch {
  l: number;
  c: number;
  h: number;
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

function parseHex(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const toHex = (rgb: Rgb) =>
  "#" +
  rgb
    .map((v) =>
      Math.round(Math.min(1, Math.max(0, v)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");

function toOklch(rgb: Rgb): Oklch {
  const [r, g, b] = rgb.map(toLinear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    c: Math.hypot(a, bb),
    h: Math.atan2(bb, a),
  };
}

function linearOf({ l, c, h }: Oklch): Rgb {
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
}

/** The nearest sRGB colour of the same lightness and hue: chroma gives way, never the lightness the contrast needs. */
function hexOf(color: Oklch): string {
  const fits = (rgb: Rgb) => rgb.every((v) => v >= -0.0005 && v <= 1.0005);
  let c = color.c;
  if (!fits(linearOf(color))) {
    let low = 0;
    let high = color.c;
    for (let i = 0; i < 18; i += 1) {
      c = (low + high) / 2;
      if (fits(linearOf({ ...color, c }))) low = c;
      else high = c;
    }
    c = low;
  }
  return toHex(linearOf({ ...color, c }).map((v) => toGamma(Math.min(1, Math.max(0, v)))) as unknown as Rgb);
}

function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `amount` of `top` over `base`, as the browser composites a translucent fill. */
export function blend(top: string, base: string, amount: number): string {
  const t = parseHex(top);
  const b = parseHex(base);
  return toHex([0, 1, 2].map((i) => (t[i] ?? 0) * amount + (b[i] ?? 0) * (1 - amount)) as unknown as Rgb);
}

/** The surfaces text and fills sit on, the sRGB values of `--background`, `--muted`, … in `globals.css` (tested there). */
export const APPEARANCE_SURFACES = {
  light: { background: "#ffffff", card: "#ffffff", sidebar: "#f9f9fb", muted: "#f4f4f5" },
  dark: { background: "#0c0c0e", card: "#121215", sidebar: "#070709", muted: "#1d1d20" },
} as const;

const WHITE = "#fafafa";
const INK = "#18181b";

/** The nine colours one mode paints with an accent. */
export interface AccentTokens {
  /** Fills: primary buttons, badges, switches. */
  primary: string;
  /** Text and icons on a fill. */
  primaryForeground: string;
  /** Links, labels and icons in the accent, and the focus ring. */
  primaryText: string;
  brandSoft: string;
  brandSoftForeground: string;
}

export interface AccentPalette {
  light: AccentTokens;
  dark: AccentTokens;
  /** The fill of a mode is not the colour that was picked: it was moved so it can be read. */
  adjusted: { light: boolean; dark: boolean };
}

const STEP = 0.004;

/** The first colour from `from` towards `to` lightness that passes, or the last one tried. */
function walk(from: Oklch, to: number, passes: (hex: string) => boolean): string {
  const step = to < from.l ? -STEP : STEP;
  let last = hexOf(from);
  if (passes(last)) return last;
  for (let l = from.l + step; step < 0 ? l >= to : l <= to; l += step) {
    last = hexOf({ ...from, l });
    if (passes(last)) return last;
  }
  return last;
}

function tokens(hex: string, mode: "light" | "dark"): AccentTokens {
  const base = toOklch(parseHex(hex));
  const surface = Object.values(APPEARANCE_SURFACES[mode]);
  const away = mode === "light" ? 0 : 1;
  const against = (ratio: number, ...others: string[]) => {
    return (c: string) => [...surface, ...others].every((s) => contrastRatio(c, s) >= ratio);
  };

  // A fill first stands out from every surface (3:1), then carries white text, or dark text where white would need a
  // visibly different colour (yellow, lime, light orange).
  const visible = walk(base, away, against(3));
  const visibleLch = toOklch(parseHex(visible));
  const white = walk(visibleLch, 0, (c) => contrastRatio(WHITE, c) >= 4.5);
  const whiteWorks =
    contrastRatio(WHITE, white) >= 4.5 &&
    against(3)(white) &&
    visibleLch.l - toOklch(parseHex(white)).l <= 0.1;
  const primary = whiteWorks ? white : walk(visibleLch, 1, (c) => contrastRatio(INK, c) >= 4.5);
  const primaryForeground = whiteWorks ? WHITE : INK;

  const soft: Oklch =
    mode === "light"
      ? { l: 0.95, c: Math.min(base.c, 0.035), h: base.h }
      : { l: 0.29, c: Math.min(base.c, 0.07), h: base.h };
  const brandSoft = hexOf(soft);
  // Text in the accent also sits on its own tint (`bg-primary/10`) and on the soft surface.
  const tints = surface.map((s) => blend(primary, s, 0.1));
  const primaryText = walk(base, away, against(4.5, ...tints));
  const brandSoftForeground = walk(
    { ...toOklch(parseHex(primaryText)), l: mode === "light" ? 0.45 : 0.82 },
    away,
    (c) => contrastRatio(c, brandSoft) >= 4.5,
  );
  return { primary, primaryForeground, primaryText, brandSoft, brandSoftForeground };
}

/** Every colour the app paints for an accent, in both modes, each one readable. `hex` is a checked `#rrggbb`. */
export function accentPalette(hex: string): AccentPalette {
  const light = tokens(hex, "light");
  const dark = tokens(hex, "dark");
  const picked = hex.toLowerCase();
  // One step of rounding is not a change anybody sees.
  const moved = (fill: string) => Math.abs(toOklch(parseHex(fill)).l - toOklch(parseHex(picked)).l) > 0.01;
  return { light, dark, adjusted: { light: moved(light.primary), dark: moved(dark.primary) } };
}
