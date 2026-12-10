import {
  DEFAULT_WORK_ZONE_USER_PREFERENCES,
  PERMISSION_MODE_HINTS,
  PERMISSION_MODE_LABELS,
  type WorkZoneUserPreferences,
} from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PERMISSION_MODES } from "@/components/work-zone/meta";
import { ApiRequestError } from "@/lib/api";
import { lastUsedLine, PreferencesLoadError, WorkZonePreferencesForm } from "./work-zone-preferences-card";

/**
 * Settings › Work Zone (07.13.1.1.3 D-05, ADR-0050): the member's own start preference. Static markup in node: the
 * radiogroup, its order and hints, the Full access warning, the remember switch and its "Last used" line, 44 px rows.
 */

const prefs = (p: Partial<WorkZoneUserPreferences> = {}): WorkZoneUserPreferences => ({
  ...DEFAULT_WORK_ZONE_USER_PREFERENCES,
  ...p,
});

const render = (saved: WorkZoneUserPreferences) =>
  renderToStaticMarkup(<WorkZonePreferencesForm saved={saved} onChange={async () => saved} />);

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const tagOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`))?.[0];

/** The markup of one element by testid, up to its matching close (rows are buttons, never nested). */
const elementOf = (html: string, id: string) =>
  html.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>[\\s\\S]*?</button>`))?.[0] ?? "";

/** Full access in Settings: the mode's one hint (07.22 D-11) plus what still decides it (D-05). */
const FULL_ACCESS_HINT = `${PERMISSION_MODE_HINTS.fullAccess} Your organization and each device must still allow it.`;

describe("WorkZonePreferencesForm", () => {
  it("offers the five modes in the composer's order, named and hinted, Ask first checked by default", () => {
    const html = render(prefs());
    expect(html).toMatch(
      /role="radiogroup"[^>]*aria-label="Default permission mode"|aria-label="Default permission mode"[^>]*role="radiogroup"/,
    );
    const order = [...html.matchAll(/data-testid="wz-prefs-mode-([a-zA-Z]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["default", "acceptEdits", "auto", "fullAccess", "plan"]);
    expect(tagOf(html, "wz-prefs-mode-default")).toContain('aria-checked="true"');
    for (const v of ["acceptEdits", "auto", "fullAccess", "plan"])
      expect(tagOf(html, `wz-prefs-mode-${v}`)).toContain('aria-checked="false"');
    for (const m of PERMISSION_MODES) {
      const row = text(elementOf(html, `wz-prefs-mode-${m.value}`));
      // 07.22 D-11: each row opens with the plain name from the one contracts map, then its hint.
      expect(row.startsWith(PERMISSION_MODE_LABELS[m.value])).toBe(true);
      expect(row).toContain(m.hint);
    }
    for (const name of ["Ask first", "Edit without asking", "Automatic", "Full access", "Plan only"])
      expect(text(html)).toContain(name);
    expect(text(html)).not.toMatch(/Supervised|Auto-accept edits/);
  });

  it("words Full access in the warning tone with what still decides it", () => {
    const row = elementOf(render(prefs()), "wz-prefs-mode-fullAccess");
    expect(text(row)).toContain(FULL_ACCESS_HINT);
    expect(text(row)).not.toContain("Commands and edits run without prompts.");
    expect(row).toMatch(/text-amber-/);
  });

  it('names the remember switch, checked by default, with "Not used yet"', () => {
    const html = render(prefs());
    const sw = tagOf(html, "wz-prefs-remember") ?? "";
    expect(sw).toContain('aria-label="Start in the last mode I used"');
    expect(sw).toContain('aria-checked="true"');
    expect(text(html)).toContain("Start in the last mode I used");
    expect(text(html.match(/<[a-z]+[^>]*data-testid="wz-prefs-last-used"[^>]*>[^<]*/)?.[0] ?? "")).toBe(
      "Not used yet",
    );
  });

  it('reads "Last used: Automatic" once a mode was used', () => {
    const html = render(prefs({ lastPermissionMode: "auto" }));
    expect(text(html.match(/<[a-z]+[^>]*data-testid="wz-prefs-last-used"[^>]*>[^<]*/)?.[0] ?? "")).toBe(
      "Last used: Automatic",
    );
  });

  it("shows what was saved: Full access checked, remember off", () => {
    const html = render(prefs({ defaultPermissionMode: "fullAccess", rememberLastMode: false }));
    expect(tagOf(html, "wz-prefs-mode-fullAccess")).toContain('aria-checked="true"');
    expect(tagOf(html, "wz-prefs-mode-default")).toContain('aria-checked="false"');
    expect(tagOf(html, "wz-prefs-remember")).toContain('aria-checked="false"');
  });

  it("keeps every radio row and the switch row at least 44 px tall", () => {
    const html = render(prefs());
    for (const m of PERMISSION_MODES) expect(tagOf(html, `wz-prefs-mode-${m.value}`)).toContain("min-h-11");
    expect(tagOf(html, "wz-prefs-remember-row")).toContain("min-h-11");
  });
});

/** Review IN-04: a load error says what happened and offers Try again; a role that can't start sessions is told so. */
describe("PreferencesLoadError", () => {
  const renderError = (error: unknown) =>
    renderToStaticMarkup(<PreferencesLoadError error={error} onRetry={() => {}} retrying={false} />);

  it("a role without work_session.create reads a plain sentence, no raw 403 and no retry", () => {
    const html = renderError(new ApiRequestError(403, "forbidden", "Forbidden: work_session.create"));
    expect(text(html)).toBe(
      "Your role can't start Work Zone sessions, so there's no start mode to set here.",
    );
    expect(html).toContain('data-testid="wz-prefs-forbidden"');
    expect(html).not.toContain("Try again");
  });

  it("any other failure names what failed and offers Try again", () => {
    for (const error of [new ApiRequestError(0, "network", "Failed to fetch"), new Error("boom")]) {
      const html = renderError(error);
      expect(text(html)).toContain("Couldn't load your Work Zone preferences");
      expect(text(html)).toContain("Try again");
    }
  });
});

describe("lastUsedLine", () => {
  it("names the last mode, or says none was used", () => {
    expect(lastUsedLine(prefs())).toBe("Not used yet");
    expect(lastUsedLine(prefs({ lastPermissionMode: "auto" }))).toBe("Last used: Automatic");
    expect(lastUsedLine(prefs({ lastPermissionMode: "fullAccess" }))).toBe("Last used: Full access");
  });
});
