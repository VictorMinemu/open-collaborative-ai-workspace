import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TourCoachmark, type TourCoachmarkProps } from "./tour-coachmark";
import type { TourStep } from "./tour-steps";

/**
 * Phase 35-08 (D-08, D-15; UI-SPEC § 4.3, § 4.4): the coachmark's anatomy, static markup in node. The card renders in
 * the page and in the nav drawer; the popover form is Base UI's portal (nothing renders on the server), so its anatomy,
 * which is the same `CoachmarkBody`, is proven in e2e/tests/guided-tour.spec.ts.
 */
const STEP: TourStep = {
  id: "pending",
  anchor: "agent-entry-approvals",
  anchors: ["agent-entry-approvals"],
  side: "right",
  drawer: true,
  title: "Pending",
  body: "Decisions waiting for you.",
};

function render(props: Partial<TourCoachmarkProps> = {}): string {
  return renderToStaticMarkup(
    <TourCoachmark step={STEP} index={1} total={7} lang="en" form="card" onAction={() => {}} {...props} />,
  );
}

/** The opening tag of the element carrying `attr`. */
function tagWith(html: string, attr: string): string {
  const at = html.indexOf(attr);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", at) + 1);
}

/** Visible text: tags stripped, `aria-hidden` icons dropped. */
function text(html: string): string {
  return html
    .replace(/<svg[\s\S]*?<\/svg>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("TourCoachmark card", () => {
  it("is a modal dialog named by its title and described by its body", () => {
    const html = render();
    const dialog = tagWith(html, 'role="dialog"');
    expect(dialog).toContain('aria-modal="true"');
    expect(dialog).toContain('data-testid="tour-coachmark"');
    expect(dialog).toContain('data-step="pending"');
    expect(dialog).toContain('data-form="card"');
    const title = /aria-labelledby="([^"]+)"/.exec(dialog)?.[1];
    const body = /aria-describedby="([^"]+)"/.exec(dialog)?.[1];
    expect(title).toBeTruthy();
    expect(body).toBeTruthy();
    expect(html).toMatch(new RegExp(`<h2 id="${title}"[^>]*>Pending</h2>`));
    expect(html).toMatch(new RegExp(`<p id="${body}"[^>]*>Decisions waiting for you.</p>`));
  });

  it("reads '2 of 7' and offers Skip, Back and Next", () => {
    const html = render();
    expect(text(html)).toBe("2 of 7 Pending Decisions waiting for you. Skip tour Back Next");
    expect(html).toContain('data-testid="tour-skip"');
    expect(html).toContain('data-testid="tour-back"');
    expect(html).toContain('data-testid="tour-next"');
  });

  it("renders no Back on step 1", () => {
    const html = render({ index: 0 });
    expect(html).not.toContain('data-testid="tour-back"');
    expect(text(html)).toMatch(/^1 of 7 /);
  });

  it("renders Done and no Skip on the last step", () => {
    const html = render({ index: 6 });
    expect(html).toContain('data-testid="tour-done"');
    expect(html).not.toContain('data-testid="tour-next"');
    expect(html).not.toContain('data-testid="tour-skip"');
    expect(text(html)).toMatch(/Back Done$/);
  });

  it("in the drawer, Back is icon-only with an accessible name and the card sits in the drawer", () => {
    const html = render({ inDrawer: true });
    const back = tagWith(html, 'data-testid="tour-back"');
    expect(back).toContain('aria-label="Back"');
    expect(text(html)).toBe("2 of 7 Pending Decisions waiting for you. Skip tour Next");
    const dialog = tagWith(html, 'role="dialog"');
    expect(dialog).toContain("absolute");
    expect(dialog).not.toContain("fixed");
  });

  it("in the page, the card is fixed at the bottom with rounded top corners", () => {
    const dialog = tagWith(render({ inDrawer: false }), 'role="dialog"');
    expect(dialog).toContain("fixed");
    expect(dialog).toContain("bottom-0");
    expect(dialog).toContain("rounded-t-3xl");
    expect(dialog).toContain('data-placement="bottom"');
  });

  it("the top variant moves to the top of its container with rounded bottom corners", () => {
    const dialog = tagWith(render({ placement: "top" }), 'role="dialog"');
    expect(dialog).toContain("top-0");
    expect(dialog).toContain("rounded-b-3xl");
    expect(dialog).toContain("pt-[max(20px,env(safe-area-inset-top))]");
    expect(dialog).not.toContain("bottom-0");
    expect(dialog).not.toContain("rounded-t-3xl");
    expect(dialog).toContain('data-placement="top"');
  });

  it("speaks Spanish", () => {
    const html = render({ lang: "es" });
    expect(text(html)).toBe("2 de 7 Pending Decisions waiting for you. Saltar tutorial Atrás Siguiente");
    expect(text(render({ lang: "es", index: 6 }))).toMatch(/Atrás Listo$/);
    expect(tagWith(render({ lang: "es", inDrawer: true }), 'data-testid="tour-back"')).toContain(
      'aria-label="Atrás"',
    );
  });

  it("moves only by opacity and translate, under motion-safe, and leaves inert and invisible", () => {
    const dialog = tagWith(render(), 'role="dialog"');
    expect(dialog).not.toMatch(/transition-all|transition-\[width|transition-\[height/);
    expect(dialog).toContain("motion-safe:starting:translate-y-full");
    const leaving = tagWith(render({ leaving: true }), 'role="dialog"');
    expect(leaving).toContain("opacity-0");
    expect(leaving).toContain("inert");
    const fade = tagWith(render({ entrance: "fade" }), 'role="dialog"');
    expect(fade).toContain("motion-safe:starting:opacity-0");
    expect(fade).not.toContain("starting:translate-y-full");
  });
});
