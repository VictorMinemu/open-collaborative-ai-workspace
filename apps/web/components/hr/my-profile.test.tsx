import { HR_PROFILE_PRESET_A, type HrProfileView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MyHrNavView } from "./my-hr-nav";
import {
  COUNTRY_CODES,
  NO_FIELDS_LINE,
  NO_PROFILE_RECORD_LINE,
  ProfileFormView,
  type ProfileFormViewProps,
  ProfileNoRecordView,
} from "./my-profile";

/**
 * 07.21-11 (D-21, D-22, D-28, PD-14): My HR › Profile renders `GET /hr/me/profile` as one plain form. State, missing
 * labels and field errors come from the API; the browser only shows them.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const view: HrProfileView = {
  personId: ID(1),
  displayName: "Lina Sol",
  fields: HR_PROFILE_PRESET_A,
  values: { legal_name: "Lina Sol" },
  state: "incomplete",
  missing: ["ID document number", "Address", "Country", "Phone", "Birth date"],
  updatedAt: "2026-12-08T10:12:00.000Z",
  updatedVia: "panel",
  pending: null,
  canEdit: true,
  versions: [
    {
      id: ID(10),
      via: "panel",
      state: "confirmed",
      by: { userId: ID(2), agentId: null, label: "Lina Sol" },
      createdAt: "2026-12-08T10:12:00.000Z",
    },
  ],
};

const noop = () => {};
const base: ProfileFormViewProps = {
  view,
  draft: { ...view.values },
  errors: [],
  onChange: noop,
  onSave: noop,
  saving: false,
  onDecide: noop,
  deciding: false,
  timeZone: "UTC",
};

const render = (p: Partial<ProfileFormViewProps> = {}) =>
  renderToStaticMarkup(<ProfileFormView {...base} {...p} />);

describe("MyHrNav", () => {
  it("lists Pay, My time, My time off and Profile, the current one marked", () => {
    const m = renderToStaticMarkup(<MyHrNavView hasRecord pathname="/hr/me/profile" />);
    const links = [...m.matchAll(/<a[^>]*>([^<]*)<\/a>/g)].map((x) => x[1]);
    expect(links).toEqual(["Pay", "My time", "My time off", "Profile"]);
    expect(m).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/hr\/me\/profile"[^>]*>Profile<\/a>/);
    expect(m.match(/aria-current="page"/g)).toHaveLength(1);
  });
});

describe("ProfileFormView", () => {
  it("renders one labelled control per field, by kind", () => {
    const m = render();
    expect(labelFor(m, "hr-profile-legal_name")).toBe("Full legal name (required)");
    expect(labelFor(m, "hr-profile-emergency_contact")).toBe("Emergency contact (name and phone)");
    expect(m).toMatch(/<input[^>]*id="hr-profile-legal_name"[^>]*value="Lina Sol"/);
    expect(m).toMatch(/<textarea[^>]*id="hr-profile-address"/);
    expect(m).toMatch(/<textarea[^>]*id="hr-profile-emergency_contact"/);
    expect(m).toMatch(
      /<input[^>]*type="date"[^>]*id="hr-profile-birth_date"|id="hr-profile-birth_date"[^>]*type="date"/,
    );
    expect(m).toMatch(/<input[^>]*type="tel"[^>]*id="hr-profile-phone"|id="hr-profile-phone"[^>]*type="tel"/);
    expect(m).toMatch(/<select[^>]*id="hr-profile-country"/);
    expect(m.match(/<(?:input|select|textarea)[^>]*id="hr-profile-/g)).toHaveLength(7);
  });

  it("lists every ISO country with its English name", () => {
    expect(COUNTRY_CODES).toHaveLength(249);
    const m = render();
    expect(m).toContain('<option value="ES">Spain</option>');
    expect(m).toContain('<option value="MX">Mexico</option>');
    expect(m).toMatch(/<option value="" selected="">Choose a country<\/option>/);
  });

  it("shows the API's state: what is missing", () => {
    const m = render();
    expect(text(m)).toContain("Missing: ID document number, Address, Country, Phone, Birth date");
  });

  it("shows Complete with a check", () => {
    const m = render({ view: { ...view, state: "complete", missing: [] } });
    expect(m).toMatch(/data-testid="hr-profile-status"[\s\S]*?<svg[\s\S]*?Complete/);
    expect(text(m)).not.toContain("Missing:");
  });

  it("has one primary button, Save", () => {
    const buttons = [...render().matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((x) => text(x[1] ?? ""));
    expect(buttons).toEqual(["Save"]);
    expect(render()).toMatch(/<button[^>]*type="submit"[^>]*class="[^"]*h-11/);
  });

  it("shows an API field error on its field in a plain sentence", () => {
    const m = render({ errors: [{ key: "phone", code: "phone_invalid" }] });
    expect(m).toMatch(
      /<input[^>]*aria-invalid="true"[^>]*id="hr-profile-phone"|id="hr-profile-phone"[^>]*aria-invalid="true"/,
    );
    expect(m).toMatch(/role="alert"[^>]*>Use digits, spaces and an optional \+ \(6 to 24 characters\)\./);
    expect(m.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it("says plainly when nothing is configured, with no form", () => {
    const m = render({
      view: { ...view, fields: [], values: {}, state: "no_fields", missing: [], canEdit: false },
    });
    expect(text(m)).toContain(NO_FIELDS_LINE);
    expect(NO_FIELDS_LINE).toBe("Your organization has not set up profile fields yet.");
    expect(m).not.toContain("<form");
  });

  it("lays the history out as Who, How, When", () => {
    const m = render();
    const heads = [...m.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((x) => x[1]);
    expect(heads).toEqual(["Who", "How", "When"]);
    expect(text(m)).toContain("Lina Sol · from the panel · 8 Dec 2026 10:12");
  });

  it("without an HR record: one plain sentence", () => {
    expect(text(renderToStaticMarkup(<ProfileNoRecordView />))).toContain(NO_PROFILE_RECORD_LINE);
  });
});
