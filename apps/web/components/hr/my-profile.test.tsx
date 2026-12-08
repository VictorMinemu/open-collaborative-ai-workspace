import { HR_PROFILE_PRESET_A, type HrProfileView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MyHrNavView } from "./my-hr-nav";
import {
  COUNTRY_CODES,
  NO_FIELDS_LINE,
  NO_PROFILE_RECORD_LINE,
  PENDING_LINE,
  ProfileFormView,
  type ProfileFormViewProps,
  ProfileNoRecordView,
  pendingDecision,
  profileBody,
  profilePut,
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
  currentVersionId: ID(10),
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

describe("a field keyed like an Object.prototype member (review WR-08)", () => {
  // A field list stored before the contracts refused such keys still renders and saves: values are own strings only.
  const legacy: HrProfileView = {
    ...view,
    fields: [{ key: "constructor", label: "Constructor", kind: "text", required: false }],
    values: {},
  };

  it("the save body sends an empty string, never the prototype's function", () => {
    expect(profileBody(legacy, {})).toEqual({ constructor: "" });
    expect(profileBody(view, { legal_name: "Lina Sol" }).legal_name).toBe("Lina Sol");
  });

  it("the form renders the field empty", () => {
    const html = render({ view: legacy, draft: {} });
    expect(html).not.toContain("function Object");
  });
});

describe("the save names the version its draft was loaded from (review WR-04)", () => {
  it("sends the draft's version, not the view's newer one", () => {
    const newer: HrProfileView = { ...view, currentVersionId: ID(11) };
    expect(profilePut(newer, { legal_name: "Lina Sol" }, ID(10))).toEqual({
      values: profileBody(newer, { legal_name: "Lina Sol" }),
      baseVersionId: ID(10),
    });
    expect(profilePut(view, {}, null).baseVersionId).toBeNull();
  });
});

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

describe("the HR agent's waiting summary (Task 2)", () => {
  const HASH = "a".repeat(64);
  const pending = {
    approvalId: ID(30),
    actionHash: HASH,
    values: { legal_name: "Lina Sol", phone: "+34 600 000 000" },
    createdAt: "2026-12-08T09:00:00.000Z",
  };
  const withPending = render({ view: { ...view, pending } });

  it("sits above the form with the label: value pairs and two answers", () => {
    const t = text(withPending);
    expect(PENDING_LINE).toBe("The HR agent prepared this summary from your chat. Is it right?");
    expect(t).toContain(PENDING_LINE);
    expect(t).toContain("Full legal name: Lina Sol");
    expect(t).toContain("Phone: +34 600 000 000");
    expect(withPending.indexOf("hr-profile-pending")).toBeLessThan(withPending.indexOf("<form"));
    const buttons = [...withPending.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((x) =>
      text(x[1] ?? ""),
    );
    expect(buttons).toEqual(["Confirm", "Something's wrong", "Save"]);
  });

  it("decides the pending request with its own approval id and hash", () => {
    expect(pendingDecision(pending, "approved")).toEqual({
      id: ID(30),
      outcome: "approved",
      actionHash: HASH,
    });
    expect(pendingDecision(pending, "denied")).toEqual({ id: ID(30), outcome: "denied", actionHash: HASH });
  });

  it("disables both answers while one is in flight", () => {
    const busy = render({ view: { ...view, pending }, deciding: true });
    const box = busy.slice(busy.indexOf("hr-profile-pending"), busy.indexOf("<form"));
    expect(box.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  });

  it("shows no box without a pending summary", () => {
    expect(render()).not.toContain("hr-profile-pending");
  });
});

describe("the history in words (Task 2)", () => {
  const at = "2026-12-08T10:12:00.000Z";
  const versions: HrProfileView["versions"] = [
    {
      id: ID(41),
      via: "agent",
      state: "confirmed",
      by: { userId: ID(2), agentId: ID(9), label: "Lina Sol" },
      createdAt: at,
    },
    {
      id: ID(42),
      via: "manager",
      state: "confirmed",
      by: { userId: ID(3), agentId: null, label: "Ada Ruiz" },
      createdAt: at,
    },
    {
      id: ID(43),
      via: "panel",
      state: "confirmed",
      by: { userId: ID(2), agentId: null, label: "Lina Sol" },
      createdAt: at,
    },
    {
      id: ID(44),
      via: "import",
      state: "confirmed",
      by: { userId: null, agentId: null, label: "Excel import" },
      createdAt: at,
    },
  ];
  const own = render({ view: { ...view, values: { phone: "+34 600 000 000" }, versions } });

  it("says who and how for the person", () => {
    const t = text(own);
    expect(t).toContain("HR agent summary you confirmed · 8 Dec 2026 10:12");
    expect(t).toContain("Ada Ruiz · edited by an HR manager · 8 Dec 2026 10:12");
    expect(t).toContain("Lina Sol · from the panel · 8 Dec 2026 10:12");
    expect(t).toContain("Excel import · imported · 8 Dec 2026 10:12");
  });

  it("names the person who confirmed for a manager", () => {
    const t = text(render({ view: { ...view, versions }, mode: "manager" }));
    expect(t).toContain("Lina Sol · confirmed from the HR agent's summary · 8 Dec 2026 10:12");
  });

  it("never shows a value", () => {
    const history = own.slice(own.indexOf('data-testid="hr-profile-history"'));
    expect(history).not.toContain("600 000 000");
  });
});
