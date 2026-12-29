import { readFileSync } from "node:fs";
import {
  APP_ACCENT,
  APPEARANCE_SURFACES,
  accentPalette,
  DEFAULT_APPEARANCE,
  EMPTY_APPEARANCE,
  type MyAppearance,
} from "@ocw/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import {
  adoptTheme,
  cachedAppearance,
  keepAppearance,
  lookOf,
  paint,
  paintCachedAppearance,
  paintedOf,
  saveAppearance,
  themeToAdopt,
} from "./appearance";
import { APPEARANCE_BOOT, APPEARANCE_CACHE } from "./appearance-boot";
import { currentClock } from "./clock";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

/** The parts of <html> and of the browser a look touches (the suite has no DOM; the e2e uses a real one). */
const attrs = new Map<string, string>();
const vars = new Map<string, string>();
const classes = new Set<string>();
const kept = new Map<string, string>();
const root = {
  setAttribute: (k: string, v: string) => attrs.set(k, v),
  removeAttribute: (k: string) => attrs.delete(k),
  classList: { toggle: (k: string, on: boolean) => (on ? classes.add(k) : classes.delete(k)) },
  style: {
    setProperty: (k: string, v: string) => vars.set(k, v),
    removeProperty: (k: string) => vars.delete(k),
  },
};
vi.stubGlobal("document", { documentElement: root });
vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
vi.stubGlobal("localStorage", {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => kept.set(k, v),
  removeItem: (k: string) => kept.delete(k),
});
const page = () => ({ attrs: Object.fromEntries(attrs), vars: Object.fromEntries(vars) });
const own = (
  person: Partial<MyAppearance["person"]> = {},
  company: Partial<MyAppearance["person"]> = {},
) => ({
  person: { ...EMPTY_APPEARANCE, ...person },
  company: { ...EMPTY_APPEARANCE, ...company },
});
const CHOSEN = {
  ...DEFAULT_APPEARANCE,
  theme: "dark",
  accent: "#0f766e",
  font: "atkinson",
  textSize: "large",
  chatStyle: "sides_bubbles",
  clock: "h24",
} as const;

beforeEach(() => {
  for (const store of [attrs, vars, classes, kept]) store.clear();
});

describe("how the app looks on the page (ADR-0163)", () => {
  it("nothing chosen leaves the page exactly as the app is", () => {
    expect(paintedOf(DEFAULT_APPEARANCE)).toEqual({ theme: "system", clock: "auto", attrs: {}, vars: {} });
    expect(paintedOf(lookOf(undefined))).toEqual(paintedOf(DEFAULT_APPEARANCE));
    paint(paintedOf(DEFAULT_APPEARANCE));
    expect(page()).toEqual({ attrs: {}, vars: {} });
  });

  it("paints every choice, and going back leaves nothing behind", () => {
    paint(paintedOf(CHOSEN));
    expect(page().attrs).toEqual({
      "data-font": "atkinson",
      "data-text-size": "large",
      "data-accent": "",
      "data-chat-side": "sides",
      "data-chat-bubbles": "on",
    });
    expect(vars.get("--ocw-l-primary")).toBe(accentPalette("#0f766e").light.primary);
    expect(currentClock()).toBe("h24");
    paint(paintedOf(DEFAULT_APPEARANCE));
    expect(page()).toEqual({ attrs: {}, vars: {} });
    expect(currentClock()).toBe("auto");
  });

  it("someone may keep the app's own violet over the company's color", () => {
    const look = lookOf(own({ accent: APP_ACCENT }, { accent: "#0f766e" }));
    expect(look.accent).toBe(APP_ACCENT);
    expect(paintedOf(look).attrs).toEqual({});
  });

  it("the script of the first frame paints the same as the app", () => {
    const painted = paintedOf(CHOSEN);
    keepAppearance(painted);
    new Function(APPEARANCE_BOOT)();
    const booted = page();
    attrs.clear();
    vars.clear();
    paint(painted);
    expect(page()).toEqual(booted);
    expect(vars.size).toBe(10);
  });

  it("the script never sets anything else, whatever this browser kept", () => {
    localStorage.setItem(
      APPEARANCE_CACHE,
      JSON.stringify({ attrs: { onclick: "x()", "data-font": "inter" }, vars: { background: "red" } }),
    );
    new Function(APPEARANCE_BOOT)();
    expect(page()).toEqual({ attrs: { "data-font": "inter" }, vars: {} });
    localStorage.setItem(APPEARANCE_CACHE, "{broken");
    expect(() => new Function(APPEARANCE_BOOT)()).not.toThrow();
    expect(cachedAppearance()).toBeNull();
  });

  it("the installed app paints the last look and its theme before the first frame", () => {
    keepAppearance(paintedOf(CHOSEN));
    localStorage.setItem("theme", "dark");
    paintCachedAppearance();
    expect(classes.has("dark")).toBe(true);
    expect(attrs.get("data-font")).toBe("atkinson");
  });

  it("the theme chosen before looks were kept on the server is taken over once", () => {
    expect(themeToAdopt(own())).toBeNull();
    localStorage.setItem("theme", "dark");
    expect(themeToAdopt(own())).toBe("dark");
    expect(themeToAdopt(own({ theme: "light" }))).toBeNull();
    keepAppearance(paintedOf(DEFAULT_APPEARANCE));
    expect(themeToAdopt(own())).toBeNull();
  });

  describe("taking it over", () => {
    const save = (adopting: boolean, theme: "dark" | null) => {
      const observer = new MutationObserver(new QueryClient(), saveAppearance(new QueryClient(), adopting));
      return observer.mutate({ theme }).catch(() => undefined);
    };
    beforeEach(() => {
      localStorage.setItem("theme", "dark");
      adoptTheme("dark");
      keepAppearance(paintedOf({ ...DEFAULT_APPEARANCE, theme: "dark" }));
      vi.mocked(toast.error).mockClear();
    });

    it("is kept until the server has it: a refused or cut save loses nothing and says nothing", async () => {
      expect(themeToAdopt(own())).toBe("dark");
      const put = vi.spyOn(api, "put").mockRejectedValue(new Error("restarting"));
      await save(true, "dark");
      expect(themeToAdopt(own())).toBe("dark");
      expect(toast.error).not.toHaveBeenCalled();
      put.mockResolvedValue({});
      await save(true, "dark");
      expect(themeToAdopt(own())).toBeNull();
    });

    it("ends when the person chooses, even to follow the company", async () => {
      vi.spyOn(api, "put").mockResolvedValue({});
      await save(false, null);
      expect(themeToAdopt(own())).toBeNull();
    });
  });
});

describe("the surfaces the contrast is checked against", () => {
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const block = { light: css.indexOf(":root {"), dark: css.indexOf("\n.dark {") };

  /** The `#rrggbb` a browser paints for an `oklch(l c h)` token. */
  function hex(token: string, mode: "light" | "dark"): string {
    const m = css
      .slice(block[mode])
      .match(new RegExp(`--${token}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`)) as RegExpMatchArray;
    const [l, c, h] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
    const a = c * Math.cos(h);
    const b = c * Math.sin(h);
    const [L, M, S] = [
      (l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
      (l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
      (l - 0.0894841775 * a - 1.291485548 * b) ** 3,
    ];
    const rgb = [
      4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
      -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
      -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
    ].map((v) => {
      const x = Math.min(1, Math.max(0, v));
      return Math.round((x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055) * 255);
    });
    return `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  }

  /** The largest difference of a channel; 1 is rounding. */
  const apart = (a: string, b: string) =>
    Math.max(
      ...[1, 3, 5].map((i) =>
        Math.abs(Number.parseInt(a.slice(i, i + 2), 16) - Number.parseInt(b.slice(i, i + 2), 16)),
      ),
    );

  it("are the ones of globals.css", () => {
    for (const mode of ["light", "dark"] as const) {
      for (const [token, value] of Object.entries(APPEARANCE_SURFACES[mode]))
        expect(apart(hex(token, mode), value), `${mode} ${token}`).toBeLessThanOrEqual(1);
    }
    expect(hex("primary", "light")).toBe(APP_ACCENT);
  });
});
