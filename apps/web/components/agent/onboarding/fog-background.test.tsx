import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FogBackground } from "./fog-background";

/**
 * Phase 33 D-01 (UI-SPEC § 2): the fog's markup, rendered to static markup in node, and the CSS it relies on, read
 * from `globals.css` as text. The property rules (transform/opacity only, no filter) are `fog-motion.test.ts`'s; the
 * contrast of the tokens is `fog-contrast.test.ts`'s.
 */

const css = readFileSync(join(__dirname, "../../../app/globals.css"), "utf8");

/** The marked fog block, markers included. */
function fogBlock(): string {
  const start = css.indexOf("/* ocw-fog:start */");
  const end = css.indexOf("/* ocw-fog:end */");
  if (start < 0 || end < start) throw new Error("no ocw-fog:start / ocw-fog:end block in globals.css");
  return css.slice(start, end + "/* ocw-fog:end */".length);
}

/** The declarations of the first rule whose selector is exactly `selector` (these token blocks have no nested braces). */
function block(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = css.search(new RegExp(`(^|\\n)${escaped} \\{`));
  if (start < 0) throw new Error(`no ${selector} block in globals.css`);
  const open = css.indexOf("{", start);
  return css.slice(open + 1, css.indexOf("}", open));
}

const clouds = (html: string) =>
  [...html.matchAll(/class="ocw-fog__layer" data-cloud="(\w+)"/g)].map((m) => m[1]);

describe("FogBackground markup (UI-SPEC § 2.2)", () => {
  it("renders the hero box with four clouds in order, hidden from assistive tech", () => {
    const html = renderToStaticMarkup(<FogBackground variant="hero" />);
    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain('class="ocw-fog"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-testid="fog-background"');
    expect(html).toContain('data-variant="hero"');
    expect(html).toContain('data-motion="on"');
    expect(html).not.toContain("data-leaving");
    expect(clouds(html)).toEqual(["indigo", "violet", "blue", "warm"]);
  });

  it("renders three clouds (no warm) for the subtle variant", () => {
    const html = renderToStaticMarkup(<FogBackground variant="subtle" />);
    expect(html).toContain('data-variant="subtle"');
    expect(clouds(html)).toEqual(["indigo", "violet", "blue"]);
  });

  it("carries motion off, leaving and a merged class name", () => {
    const html = renderToStaticMarkup(
      <FogBackground variant="subtle" motion="off" leaving className="absolute inset-0 -z-10" />,
    );
    expect(html).toContain('data-motion="off"');
    expect(html).toContain('data-leaving=""');
    expect(html).toContain('class="ocw-fog absolute inset-0 -z-10"');
  });

  it("carries no text and nothing focusable", () => {
    const html = renderToStaticMarkup(<FogBackground variant="hero" />);
    expect(html.replace(/<[^>]+>/g, "")).toBe("");
    expect(html).not.toMatch(/tabindex|<button|<a /);
  });
});

describe("the fog tokens and block in globals.css (UI-SPEC § 2.1 – § 2.4)", () => {
  const names = ["fog-indigo", "fog-violet", "fog-blue", "fog-warm", "fog-panel", "fog-subtle"];

  it("declares the six --fog-* tokens in :root and in .dark", () => {
    for (const selector of [":root", ".dark"]) {
      const decls = block(selector);
      for (const name of names)
        expect(decls, `${selector} --${name}`).toMatch(new RegExp(`--${name}:\\s*[^;]+;`));
    }
  });

  it("places the marked block after the .wz-shimmer reduced-motion block", () => {
    const shimmer = css.indexOf("@keyframes wz-shimmer");
    const shimmerReduced = css.indexOf("@media (prefers-reduced-motion: reduce)", shimmer);
    expect(shimmerReduced).toBeGreaterThan(0);
    expect(css.indexOf("/* ocw-fog:start */")).toBeGreaterThan(shimmerReduced);
  });

  it("defines the six keyframes, the four loop durations and the stop states", () => {
    const fog = fogBlock();
    for (const k of ["ocw-fog-in", "ocw-fog-a", "ocw-fog-b", "ocw-fog-c", "ocw-fog-d", "ocw-fog-out"]) {
      expect(fog, k).toContain(`@keyframes ${k} {`);
    }
    for (const d of ["32s", "38s", "26s", "22s"]) expect(fog, d).toContain(` ${d} `);
    expect(fog).toContain("1.2s ease-out both");
    expect(fog).toContain("will-change: transform");
    expect(fog).toMatch(/\[data-motion="off"\][^{]*\{[^}]*animation-play-state: paused/);
    expect(fog).toMatch(/\[data-leaving\][^{]*\{[^}]*ocw-fog-out/);
    expect(fog).toContain("@media (prefers-reduced-motion: reduce)");
    expect(fog).toContain("forced-colors: active");
    expect(fog).toMatch(/@media[^{]*print/);
    expect(fog).toContain(".ocw-fog-orb {");
    expect(fog).toContain("@media (prefers-reduced-transparency: reduce)");
    expect(fog).toMatch(/\[data-fog-stage\] \.glass-primary \{\s*backdrop-filter: none;\s*\}/);
  });

  it("stays within the 3 KB budget", () => {
    const bytes = Buffer.byteLength(fogBlock(), "utf8");
    expect(bytes, `the marked fog block is ${bytes} bytes`).toBeLessThanOrEqual(3072);
  });
});
