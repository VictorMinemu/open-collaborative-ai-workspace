import type { Said } from "../approval";

/**
 * ADR-0161: how a person writes the values of a setting. A change runs on their words alone only when each value it
 * sets can be found in what they wrote or in a draft they were shown. These are ways to write one value, never phrases:
 * whether the person asked for the change is the model's judgement (ADR-0150), and so is a choice such as on or off,
 * which no text proves. A value written in some other way only costs a card.
 */

/** Months are written in these languages, by the runtime's own names. */
const LOCALES = ["es", "en", "ca", "gl", "eu", "pt", "fr", "it", "de"];
const YEAR_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

const pad = (n: number) => String(n).padStart(2, "0");

const monthNames = (month: number): string[] => [
  ...new Set(
    LOCALES.flatMap((locale) =>
      (["long", "short"] as const).map((style) =>
        new Intl.DateTimeFormat(locale, { month: style, timeZone: "UTC" }).format(
          new Date(Date.UTC(2024, month - 1, 1)),
        ),
      ),
    ),
  ),
];

/** "None" is a choice, so nothing can be looked for. Zero is a figure. */
export const saidNumber = (value: number | string | null): Said => (value === null ? [] : [[String(value)]]);

export const saidMonth = (month: number): Said => [[String(month), ...monthNames(month)]];

/** A text of the person's: every line of it. */
export const saidText = (value: string | null): Said =>
  (value ?? "")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => [line]);

/** "Europe/Madrid" is said "Madrid". */
export const saidZone = (zone: string): Said => [[zone, zone.split("/").at(-1) ?? zone]];

function clock(hour: number, minute: number): string[] {
  const twelve = hour % 12 || 12;
  const half = hour < 12 ? "am" : "pm";
  return minute === 0
    ? [
        `${hour}`,
        `${hour}:00`,
        `${pad(hour)}:00`,
        `${hour}h`,
        `${twelve}`,
        `${twelve}:00`,
        `${twelve}${half}`,
      ]
    : [`${hour}:${pad(minute)}`, `${pad(hour)}:${pad(minute)}`, `${twelve}:${pad(minute)}`];
}

/** `HH:MM`. */
export function saidTime(time: string): Said {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  return [clock(hour, minute)];
}

export function saidMinutes(minutes: number): Said {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [
    [
      `${minutes}`,
      `${minutes}min`,
      ...(rest === 0 ? [`${hours}`, `${hours}h`] : [`${hours}:${pad(rest)}`, `${hours}h ${rest}`]),
      ...(rest === 30 ? [`${hours}.5`] : []),
    ],
  ];
}

/** `YYYY-MM-DD`. The year too, unless it is the next time that day comes. */
export function saidDate(date: string, now = new Date()): Said {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const ahead = Date.UTC(year, month - 1, day) - Date.parse(now.toISOString().slice(0, 10));
  return [
    [
      date,
      `${day}/${month}`,
      `${pad(day)}/${pad(month)}`,
      ...monthNames(month).flatMap((name) => [`${day} ${name}`, `${day} de ${name}`, `${name} ${day}`]),
    ],
    ...(ahead >= 0 && ahead <= YEAR_AHEAD_MS
      ? []
      : [
          [
            String(year),
            date,
            ...[year, pad(year % 100)].flatMap((y) => [
              `${day}/${month}/${y}`,
              `${pad(day)}/${pad(month)}/${y}`,
            ]),
          ],
        ]),
  ];
}
