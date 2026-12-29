import { ACCENT_PRESETS, type AppearanceUpdate, DEFAULT_APPEARANCE, EMPTY_APPEARANCE } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppearanceForm } from "./appearance-form";

/** Settings › Appearance (ADR-0163), as static markup in node; picking and saving are the e2e's (appearance.spec.ts). */

const show = (chosen: AppearanceUpdate = {}, fallback: Partial<typeof DEFAULT_APPEARANCE> = {}) => {
  const html = renderToStaticMarkup(
    <AppearanceForm
      value={{ ...EMPTY_APPEARANCE, ...chosen }}
      fallback={{ ...DEFAULT_APPEARANCE, ...fallback }}
      resetLabel="Use company default"
      onChange={() => {}}
    />,
  );
  const on = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => tag.includes('checked=""'))
    .map((tag) => tag.match(/data-testid="appearance-([^"]+)"/)?.[1]);
  return { html, on };
};

describe("AppearanceForm (ADR-0163)", () => {
  it("shows what is on now: the own choice, else what it falls back to", () => {
    expect(show().on).toEqual([
      "theme-system",
      "accent-violet",
      "font-geist",
      "textSize-default",
      "chatStyle-standard",
      "clock-auto",
    ]);
    const { on, html } = show({ font: "inter" }, { clock: "h24", accent: "#0f766e" });
    expect(on).toEqual([
      "theme-system",
      "accent-teal",
      "font-inter",
      "textSize-default",
      "chatStyle-standard",
      "clock-h24",
    ]);
    // Only a value chosen here can be given back.
    expect(html.match(/data-testid="appearance-[a-zA-Z]+-reset"/g)).toEqual([
      'data-testid="appearance-font-reset"',
    ]);
    expect(html).toContain('aria-label="Font: use company default"');
  });

  it("every group is a radio group named by its heading, and every color says its name", () => {
    const { html } = show();
    for (const title of ["Theme", "Accent color", "Font", "Text size", "Messages", "Time"]) {
      const id = html.match(new RegExp(`<h2 id="([^"]+)"[^>]*>${title}</h2>`))?.[1];
      expect(html).toContain(`role="radiogroup" aria-labelledby="${id}"`);
    }
    for (const { label } of ACCENT_PRESETS) expect(html).toContain(`aria-label="${label}"`);
  });

  it("says when buttons will use another shade so everyone can read them", () => {
    expect(show({ accent: "#ffee00" }).html).toContain("slightly different shade in light mode");
    expect(show({ accent: "#ffee00" }).html).not.toContain("Readable as it is");
  });
});
