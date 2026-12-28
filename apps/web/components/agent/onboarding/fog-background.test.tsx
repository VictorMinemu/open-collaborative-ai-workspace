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

  it("renders the band variant (Phase 34 link card) with three clouds, static when motion is off", () => {
    const html = renderToStaticMarkup(<FogBackground variant="band" motion="off" />);
    expect(html).toContain('data-variant="band"');
    expect(html).toContain('data-motion="off"');
    expect(html).toContain('aria-hidden="true"');
    expect(clouds(html)).toEqual(["indigo", "violet", "blue"]);
    expect(html.replace(/<[^>]+>/g, "")).toBe("");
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

  it("stays within the 3 KB budget plus Phase 34's 0.6 KB band", () => {
    // 33 UI-SPEC § 2.4: 3 KB for the hero, subtle and orb. 34 UI-SPEC § 1.2 / Design System: the band adds ≤ 0.6 KB.
    const bytes = Buffer.byteLength(fogBlock(), "utf8");
    const band = Buffer.byteLength(bandRules(), "utf8");
    expect(band, `the band rules are ${band} bytes`).toBeLessThanOrEqual(614);
    expect(bytes - band, `the fog block without the band is ${bytes - band} bytes`).toBeLessThanOrEqual(3072);
  });
});

/** The band variant's rules inside the fog block (every rule whose selector names it, with its body). */
function bandRules(): string {
  return [...fogBlock().matchAll(/\.ocw-fog\[data-variant="band"\][^{]*\{[^}]*\}\n?/g)]
    .map((m) => m[0])
    .join("");
}

describe("the band variant (34 UI-SPEC § 1.2)", () => {
  const rule = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = fogBlock().match(new RegExp(`${escaped} \\{([^}]*)\\}`));
    if (!m) throw new Error(`no ${selector} rule in the fog block`);
    return m[1] as string;
  };

  it("declares --fog-band at 0.55 in light and 0.6 in dark", () => {
    expect(block(":root")).toMatch(/--fog-band:\s*0\.55;/);
    expect(block(".dark")).toMatch(/--fog-band:\s*0\.6;/);
  });

  it("masks the band towards the bottom and fades its clouds by the token", () => {
    expect(rule('.ocw-fog[data-variant="band"]')).toMatch(
      /mask-image: linear-gradient\(to bottom, #000 35%, transparent\);/,
    );
    expect(rule('.ocw-fog[data-variant="band"] .ocw-fog__layer')).toMatch(/opacity: var\(--fog-band\);/);
  });

  it("places the three clouds with the UI-SPEC geometry", () => {
    const indigo = rule('.ocw-fog[data-variant="band"] [data-cloud="indigo"]');
    expect(indigo).toMatch(/top: -140%;/);
    expect(indigo).toMatch(/left: -10%;/);
    expect(indigo).toMatch(/width: max\(45%, 12rem\);/);
    const violet = rule('.ocw-fog[data-variant="band"] [data-cloud="violet"]');
    expect(violet).toMatch(/top: -160%;/);
    expect(violet).toMatch(/right: -8%;/);
    expect(violet).toMatch(/width: max\(40%, 11rem\);/);
    const blue = rule('.ocw-fog[data-variant="band"] [data-cloud="blue"]');
    expect(blue).toMatch(/top: -120%;/);
    expect(blue).toMatch(/left: 38%;/);
    expect(blue).toMatch(/width: max\(35%, 10rem\);/);
  });

  it("is hidden under forced colours by the shared rule", () => {
    expect(fogBlock()).toMatch(/@media print, \(forced-colors: active\) \{\s*\.ocw-fog \{\s*display: none;/);
  });
});
