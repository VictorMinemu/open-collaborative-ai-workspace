import { z } from "zod";

/**
 * How the app looks for a person (ADR-0163). Each value has three layers: the person's own, the company's default and
 * the app's. Null means "not chosen here", so the next layer decides; with nothing chosen anywhere the app looks as it
 * always did.
 */

export const APPEARANCE_THEMES = ["light", "dark", "system"] as const;
/** Typefaces served by the app itself, never by another site. `system` is the computer's own. */
export const APPEARANCE_FONTS = ["geist", "inter", "atkinson", "nunito", "source_serif", "system"] as const;
export const APPEARANCE_TEXT_SIZES = ["small", "default", "large", "extra_large"] as const;
/** `standard` keeps each kind of chat as it is: channels in one column, the person's prompts to an agent on the right. */
export const APPEARANCE_CHAT_STYLES = [
  "standard",
  "column",
  "column_bubbles",
  "sides",
  "sides_bubbles",
] as const;
/** `auto` keeps the clock each place already uses. */
export const APPEARANCE_CLOCKS = ["auto", "h12", "h24"] as const;

/** One sRGB colour as data: never a CSS name, function or variable. Stored lower case. */
export const ACCENT_PATTERN = /^#[0-9a-f]{6}$/;
export const AccentColor = z.string().toLowerCase().regex(ACCENT_PATTERN, "Use a color such as #2563eb");

/** The app's own accent as a colour a person can pick back when their company chose another. */
export const APP_ACCENT = "#524ce3";

/** Colours offered as they are; any other `#rrggbb` is welcome too. */
export const ACCENT_PRESETS = [
  { id: "violet", label: "Violet", value: APP_ACCENT },
  { id: "blue", label: "Blue", value: "#2563eb" },
  { id: "teal", label: "Teal", value: "#0f766e" },
  { id: "green", label: "Green", value: "#15803d" },
  { id: "amber", label: "Amber", value: "#b45309" },
  { id: "red", label: "Red", value: "#dc2626" },
  { id: "pink", label: "Pink", value: "#be185d" },
  { id: "slate", label: "Slate", value: "#475569" },
] as const;

/** What one layer chose. */
export const AppearanceChoice = z.strictObject({
  theme: z.enum(APPEARANCE_THEMES).nullable(),
  accent: AccentColor.nullable(),
  font: z.enum(APPEARANCE_FONTS).nullable(),
  textSize: z.enum(APPEARANCE_TEXT_SIZES).nullable(),
  chatStyle: z.enum(APPEARANCE_CHAT_STYLES).nullable(),
  clock: z.enum(APPEARANCE_CLOCKS).nullable(),
});
export type AppearanceChoice = z.infer<typeof AppearanceChoice>;

/** A change: only the keys sent move, null gives a value back to the next layer. */
export const AppearanceUpdate = AppearanceChoice.partial().refine((v) => Object.keys(v).length > 0, {
  message: "Nothing to change",
});
export type AppearanceUpdate = z.infer<typeof AppearanceUpdate>;

export const EMPTY_APPEARANCE: Readonly<AppearanceChoice> = Object.freeze({
  theme: null,
  accent: null,
  font: null,
  textSize: null,
  chatStyle: null,
  clock: null,
});

/**
 * `MeResponse.appearance`: both layers, so the settings page can say what a value falls back to. A newer server may
 * know values this client does not: those read as not chosen instead of failing the whole `/me`.
 */
const tolerant = z.object({
  theme: AppearanceChoice.shape.theme.catch(null),
  accent: AppearanceChoice.shape.accent.catch(null),
  font: AppearanceChoice.shape.font.catch(null),
  textSize: AppearanceChoice.shape.textSize.catch(null),
  chatStyle: AppearanceChoice.shape.chatStyle.catch(null),
  clock: AppearanceChoice.shape.clock.catch(null),
});
export const MyAppearance = z.object({ person: tolerant, company: tolerant });
export type MyAppearance = z.infer<typeof MyAppearance>;

/** `GET` and `PUT /organization/appearance` (admins): the company's defaults. */
export const CompanyAppearance = AppearanceChoice;
export type CompanyAppearance = AppearanceChoice;

/** What the app paints. `accent: null` is the app's own accent. */
export interface ResolvedAppearance {
  theme: (typeof APPEARANCE_THEMES)[number];
  accent: string | null;
  font: (typeof APPEARANCE_FONTS)[number];
  textSize: (typeof APPEARANCE_TEXT_SIZES)[number];
  chatStyle: (typeof APPEARANCE_CHAT_STYLES)[number];
  clock: (typeof APPEARANCE_CLOCKS)[number];
}

/** The app as it is for someone who chose nothing, in a company that chose nothing. */
export const DEFAULT_APPEARANCE: Readonly<ResolvedAppearance> = Object.freeze({
  theme: "system",
  accent: null,
  font: "geist",
  textSize: "default",
  chatStyle: "standard",
  clock: "auto",
});

/** The person's value, else the company's, else the app's; a missing layer (an older server) chose nothing. */
export function resolveAppearance(
  person?: Partial<AppearanceChoice> | null,
  company?: Partial<AppearanceChoice> | null,
): ResolvedAppearance {
  const pick = <K extends keyof ResolvedAppearance>(key: K): ResolvedAppearance[K] =>
    (person?.[key] ?? company?.[key] ?? DEFAULT_APPEARANCE[key]) as ResolvedAppearance[K];
  return {
    theme: pick("theme"),
    accent: pick("accent"),
    font: pick("font"),
    textSize: pick("textSize"),
    chatStyle: pick("chatStyle"),
    clock: pick("clock"),
  };
}
