import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clockFormat, cronText, dateTimeText, setClock, timeText, wallTimeText, watchText } from "./clock";

/** ADR-0163: one place decides how a time of day is written, and nothing in the web writes one by itself. */

const at = new Date(2026, 11, 28, 17, 5, 9);
const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, " ");

afterEach(() => setClock("auto"));

describe("the person's clock", () => {
  it("auto changes nothing: every place keeps the clock it had", () => {
    for (const [locale, options] of [
      ["en", { hour: "numeric", minute: "2-digit" }],
      ["en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }],
      ["en", { dateStyle: "full", timeStyle: "short" }],
      ["es-ES", { dateStyle: "medium", timeStyle: "short" }],
    ] as [string, Intl.DateTimeFormatOptions][]) {
      expect(clockFormat(locale, options).format(at)).toBe(
        new Intl.DateTimeFormat(locale, options).format(at),
      );
      expect(dateTimeText(at, locale, options)).toBe(at.toLocaleString(locale, options));
    }
    expect(dateTimeText(at)).toBe(at.toLocaleString());
    expect(timeText(at)).toBe(at.toLocaleTimeString());
    expect(wallTimeText("9:00")).toBe("9:00");
    expect(cronText("30 17 * * 1-5")).toBe("Weekdays at 5:30 PM");
  });

  it("24 hours and 12 hours win over what each place asked for, and a kept formatter follows", () => {
    const channel = clockFormat("en", { hour: "numeric", minute: "2-digit" });
    const workZone = clockFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const full = clockFormat("en", { dateStyle: "medium", timeStyle: "short" });
    setClock("h24");
    expect([channel, workZone, full].map((f) => plain(f.format(at)))).toEqual([
      "17:05",
      "17:05",
      "Dec 28, 2026, 17:05",
    ]);
    expect(plain(dateTimeText(at, "en-US"))).toBe("12/28/2026, 17:05:09");
    expect(wallTimeText("9:00")).toBe("09:00");
    expect(cronText("30 17 * * 1-5")).toBe("Weekdays at 17:30");
    expect(cronText("0 9-18 * * *")).toBe("Every hour from 09:00 to 18:00");
    expect(watchText({ alertsPerDay: 5, summaryAt: "08:30", quiet: { from: "21:00", to: "08:00" } })).toBe(
      "Up to 5 alerts a day · summary at 08:30 · quiet 21:00 to 08:00",
    );
    setClock("h12");
    expect([channel, workZone, full].map((f) => plain(f.format(at)))).toEqual([
      "5:05 PM",
      "5:05 PM",
      "Dec 28, 2026, 5:05 PM",
    ]);
    expect(plain(timeText(at, "en-US"))).toBe("5:05:09 PM");
    expect(["00:15", "9:00", "12:30", "18:40", "--:--"].map(wallTimeText)).toEqual([
      "12:15 AM",
      "9:00 AM",
      "12:30 PM",
      "6:40 PM",
      "--:--",
    ]);
  });

  it("midnight is 00:00 and 12:00 AM, never 24:00", () => {
    const f = clockFormat("en-US", { hour: "2-digit", minute: "2-digit" });
    const midnight = new Date(2026, 0, 1, 0, 0);
    setClock("h24");
    expect(plain(f.format(midnight))).toBe("00:00");
    setClock("h12");
    expect(plain(f.format(midnight))).toBe("12:00 AM");
  });
});

describe("no other formatter of times", () => {
  const web = join(__dirname, "..");
  const files = ["app", "components", "desktop", "hooks", "lib"].flatMap((dir) =>
    readdirSync(join(web, dir), { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && /\.tsx?$/.test(f.name) && !/\.test\.|test-util/.test(f.name))
      .map((f) => join(f.parentPath, f.name)),
  );
  /** `lib/clock.ts` is the one place; `agent/time.ts` reads the parts of a wall clock to calculate with them. */
  const ALLOWED = new Set(["lib/clock.ts", "components/agent/time.ts"]);

  /** The text of the call whose `(` is at `open`. */
  const call = (source: string, open: number) => {
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === "(") depth += 1;
      if (source[i] === ")") depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
    return source.slice(open);
  };

  it("finds the web's files", () => expect(files.length).toBeGreaterThan(500));

  it("every time of day goes through lib/clock", () => {
    const found: string[] = [];
    for (const file of files) {
      const name = relative(web, file).replaceAll("\\", "/");
      if (ALLOWED.has(name)) continue;
      const source = readFileSync(file, "utf8");
      const refuse = (index: number, why: string) =>
        found.push(`${name}:${source.slice(0, index).split("\n").length} ${why}`);
      for (const m of source.matchAll(/\.toLocaleTimeString\(/g)) refuse(m.index, "use timeText");
      for (const m of source.matchAll(/(?:Intl\.DateTimeFormat|\.toLocaleString|\.toLocaleDateString)\(/g)) {
        const text = call(source, m.index + m[0].length - 1);
        if (/\b(hour|hour12|hourCycle|timeStyle)\b/.test(text))
          refuse(m.index, "use clockFormat or dateTimeText");
      }
      for (const m of source.matchAll(/new Date\([^\n]*?\)\.toLocaleString\(/g))
        refuse(m.index, "use dateTimeText");
    }
    expect(found).toEqual([]);
  });
});
