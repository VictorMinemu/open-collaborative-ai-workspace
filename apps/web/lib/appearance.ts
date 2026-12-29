"use client";

import {
  type AccentPalette,
  APP_ACCENT,
  type AppearanceUpdate,
  accentPalette,
  CompanyAppearance,
  MeResponse,
  type MyAppearance,
  type ResolvedAppearance,
  resolveAppearance,
} from "@ocw/contracts";
import {
  mutationOptions,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api, errorMessage } from "./api";
import { APPEARANCE_CACHE } from "./appearance-boot";
import { setClock } from "./clock";
import { pageValue } from "./page-value";
import { queryKeys } from "./queries";

/**
 * How the app looks (ADR-0163), on the page: attributes and `--ocw-*` variables on `<html>`, which `app/appearance.css`
 * reads. Nothing chosen = no attribute and no variable, so the page is the app's own. What was painted last is kept in
 * this browser (`APPEARANCE_CACHE`) and painted again before the first frame, by `APPEARANCE_BOOT` in the browser and by
 * `desktop/main.tsx` in the installed app; the server's answer (`GET /me`) then confirms or corrects it.
 */

/** next-themes' own key: the theme this browser paints. */
const THEME_KEY = "theme";

/** What is on `<html>`. */
export interface Painted {
  theme: ResolvedAppearance["theme"];
  clock: ResolvedAppearance["clock"];
  attrs: Record<string, string>;
  vars: Record<string, string>;
}

const ATTRS = ["data-font", "data-text-size", "data-accent", "data-chat-side", "data-chat-bubbles"] as const;

const ACCENT_VARS: [keyof AccentPalette["light"], string][] = [
  ["primary", "primary"],
  ["primaryForeground", "primary-foreground"],
  ["primaryText", "primary-text"],
  ["brandSoft", "brand-soft"],
  ["brandSoftForeground", "brand-soft-foreground"],
];
const VARS = ACCENT_VARS.flatMap(([, name]) => [`--ocw-l-${name}`, `--ocw-d-${name}`]);

export function paintedOf(look: ResolvedAppearance): Painted {
  const attrs: Record<string, string> = {};
  const vars: Record<string, string> = {};
  if (look.font !== "geist") attrs["data-font"] = look.font;
  if (look.textSize !== "default") attrs["data-text-size"] = look.textSize;
  if (look.chatStyle !== "standard") {
    const [side, bubbles] = look.chatStyle.split("_");
    attrs["data-chat-side"] = side as string;
    attrs["data-chat-bubbles"] = bubbles ? "on" : "off";
  }
  // The app's own accent is the stylesheet's, to the last digit.
  if (look.accent && look.accent !== APP_ACCENT) {
    attrs["data-accent"] = "";
    const palette = accentPalette(look.accent);
    for (const [key, name] of ACCENT_VARS) {
      vars[`--ocw-l-${name}`] = palette.light[key];
      vars[`--ocw-d-${name}`] = palette.dark[key];
    }
  }
  return { theme: look.theme, clock: look.clock, attrs, vars };
}

/** The one-column chats name who speaks (`ChatName`); their layout is all CSS (`app/chat-styles.css`). */
export const chatNames = pageValue(false);

/** Puts exactly this on the page: what is not in it goes away. */
export function paint(painted: Painted, root: HTMLElement = document.documentElement): void {
  for (const name of ATTRS) {
    const value = painted.attrs[name];
    if (value === undefined) root.removeAttribute(name);
    else root.setAttribute(name, value);
  }
  for (const name of VARS) {
    const value = painted.vars[name];
    if (value === undefined) root.style.removeProperty(name);
    else root.style.setProperty(name, value);
  }
  chatNames.set(painted.attrs["data-chat-side"] === "column");
  setClock(painted.clock);
}

const themes: readonly string[] = ["light", "dark", "system"];

/** What this browser painted last, or null (never signed in here since ADR-0163, or no storage). */
export function cachedAppearance(): Painted | null {
  try {
    const value = JSON.parse(localStorage.getItem(APPEARANCE_CACHE) ?? "null") as Painted | null;
    return value && themes.includes(value.theme) && value.attrs && value.vars ? value : null;
  } catch {
    return null;
  }
}

export function keepAppearance(painted: Painted): void {
  try {
    localStorage.setItem(APPEARANCE_CACHE, JSON.stringify(painted));
  } catch {
    // No storage: the page paints after `/me` instead.
  }
}

/** Light or dark on the page, now. next-themes does the same after its next render. */
export function paintTheme(theme: string | null): void {
  const dark =
    theme === "dark" || (theme !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", !dark);
  root.style.colorScheme = dark ? "dark" : "light";
}

/** Before the first frame of the installed app, which has no server-rendered script: the last look and its theme. */
export function paintCachedAppearance(): void {
  const cached = cachedAppearance();
  if (cached) paint(cached);
  let theme: string | null = null;
  try {
    theme = localStorage.getItem(THEME_KEY);
  } catch {
    // As above.
  }
  paintTheme(theme);
}

/** The theme being taken over, until the server has it. Apart from the paint cache, which exists from the first paint. */
const ADOPTING = "ocw.appearance.adopt";

/**
 * The theme this browser chose before looks were kept on the server: taken over once as the person's own, so nobody's
 * page changes colour after the update. Only while nothing was painted here from the server yet, or while the save that
 * takes it over has not succeeded (`adoptTheme`).
 */
export function themeToAdopt(appearance: MyAppearance): ResolvedAppearance["theme"] | null {
  if (appearance.person.theme !== null) return null;
  try {
    const kept =
      localStorage.getItem(ADOPTING) ?? (cachedAppearance() ? null : localStorage.getItem(THEME_KEY));
    return kept && themes.includes(kept) ? (kept as ResolvedAppearance["theme"]) : null;
  } catch {
    return null;
  }
}

/** Remembers the theme being taken over, or (null) that it is done. */
export function adoptTheme(theme: ResolvedAppearance["theme"] | null): void {
  try {
    if (theme) localStorage.setItem(ADOPTING, theme);
    else localStorage.removeItem(ADOPTING);
  } catch {
    // No storage: there was no theme to take over either.
  }
}

export const lookOf = (appearance: MyAppearance | undefined): ResolvedAppearance =>
  resolveAppearance(appearance?.person, appearance?.company);

const SAVE = ["appearance", "save"] as const;

/**
 * Changes the caller's own look: on the page at once, on the server after. Saves run one after another and only the last
 * answer is written back, so quick changes never flicker through older ones. A refused save goes back to the server's.
 * `adopting` is the save nobody asked for (`themeToAdopt`): it fails in silence and the next load tries again.
 */
export function saveAppearance(qc: QueryClient, adopting = false) {
  return mutationOptions({
    mutationKey: SAVE,
    scope: { id: "appearance" },
    mutationFn: (body: AppearanceUpdate) => api.put("/api/v1/me/appearance", { body, schema: MeResponse }),
    onMutate: async (change) => {
      // What the person chooses now wins over what this browser remembered.
      if (!adopting && change.theme !== undefined) adoptTheme(null);
      await qc.cancelQueries({ queryKey: queryKeys.me });
      qc.setQueryData<MeResponse>(queryKeys.me, (me) =>
        me?.appearance
          ? {
              ...me,
              appearance: { ...me.appearance, person: { ...me.appearance.person, ...change } },
            }
          : me,
      );
    },
    onSuccess: (me) => {
      if (adopting) adoptTheme(null);
      if (qc.isMutating({ mutationKey: SAVE }) === 1) qc.setQueryData(queryKeys.me, me);
    },
    onError: (err) => {
      if (!adopting) toast.error(errorMessage(err));
      void qc.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
}

export const useSetAppearance = (adopting = false) => useMutation(saveAppearance(useQueryClient(), adopting));

const COMPANY = ["organization", "appearance"] as const;
const COMPANY_PATH = "/api/v1/organization/appearance";

/** The company's defaults, for the admins who set them. */
export function useCompanyAppearance() {
  return useQuery({
    queryKey: COMPANY,
    queryFn: ({ signal }) => api.get(COMPANY_PATH, { schema: CompanyAppearance, signal }),
  });
}

export function useSetCompanyAppearance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AppearanceUpdate) => api.put(COMPANY_PATH, { body, schema: CompanyAppearance }),
    onSuccess: (company) => {
      qc.setQueryData(COMPANY, company);
      qc.setQueryData<MeResponse>(queryKeys.me, (me) =>
        me?.appearance ? { ...me, appearance: { ...me.appearance, company } } : me,
      );
    },
  });
}
