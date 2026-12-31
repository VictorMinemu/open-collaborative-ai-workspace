import type { ITheme } from "@xterm/xterm";

/**
 * The terminal's colours: the page's own background, text and accent, and sixteen that read on each. What a program
 * paints below 4.5:1 is adjusted by xterm (`minimumContrastRatio`).
 */

const LIGHT: ITheme = {
  black: "#24292f",
  red: "#b42318",
  green: "#1a7f37",
  yellow: "#8a5a00",
  blue: "#1d5fd1",
  magenta: "#8639c7",
  cyan: "#0b7285",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#c9372c",
  brightGreen: "#22863a",
  brightYellow: "#9a6700",
  brightBlue: "#2f6fde",
  brightMagenta: "#9b51d6",
  brightCyan: "#13808f",
  brightWhite: "#8c959f",
};
const DARK: ITheme = {
  black: "#3b3f46",
  red: "#ff7b72",
  green: "#5bd07a",
  yellow: "#e3b341",
  blue: "#79b0ff",
  magenta: "#d2a8ff",
  cyan: "#56d4dd",
  white: "#c9d1d9",
  brightBlack: "#8b949e",
  brightRed: "#ffa198",
  brightGreen: "#7ee2a0",
  brightYellow: "#f2cc60",
  brightBlue: "#a5cbff",
  brightMagenta: "#e2c5ff",
  brightCyan: "#8be9f0",
  brightWhite: "#ffffff",
};

/** Any CSS colour as the hex xterm reads. The page's are `oklch`. */
function hex(color: string, fallback: string): string {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx) return fallback;
  ctx.canvas.width = ctx.canvas.height = 1;
  ctx.fillStyle = fallback;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

export function terminalTheme(): ITheme {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const dark = root.classList.contains("dark");
  const of = (name: string, fallback: string) => hex(css.getPropertyValue(name).trim() || fallback, fallback);
  const background = of("--background", dark ? "#18181b" : "#ffffff");
  const foreground = of("--foreground", dark ? "#f4f4f5" : "#27272a");
  const primary = of("--primary", "#6d5ef0");
  return {
    ...(dark ? DARK : LIGHT),
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: `${primary}55`,
    selectionInactiveBackground: `${primary}33`,
    scrollbarSliderBackground: `${foreground}26`,
    scrollbarSliderHoverBackground: `${foreground}40`,
    scrollbarSliderActiveBackground: `${foreground}59`,
  };
}
