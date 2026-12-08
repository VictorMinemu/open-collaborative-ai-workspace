import { HR_PROFILE_PRESET_A, type HrProfileField } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  addField,
  fieldKeyOf,
  fieldsProblem,
  moveField,
  ProfileFieldsCardView,
  type ProfileFieldsCardViewProps,
} from "./profile-fields-card";

/** 07.21-11 (D-21, PD-14): Settings › Profile fields, plain buttons (no drag-and-drop); the API validates again. */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    attrs: m[1] ?? "",
    text: text(m[2] ?? ""),
  }));

const noop = () => {};
const base: ProfileFieldsCardViewProps = {
  draft: HR_PROFILE_PRESET_A,
  add: { label: "", kind: "text", required: false },
  dirty: false,
  saving: false,
  error: null,
  onAddChange: noop,
  onAdd: noop,
  onMove: noop,
  onRemove: noop,
  onRequired: noop,
  onUseStandard: noop,
  onSave: noop,
};
const render = (p: Partial<ProfileFieldsCardViewProps> = {}) =>
  renderToStaticMarkup(<ProfileFieldsCardView {...base} {...p} />);

describe("ProfileFieldsCardView", () => {
  it("with no fields: a plain sentence and Use the standard list", () => {
    const m = render({ draft: [] });
    expect(text(m)).toContain("No profile fields yet.");
    expect(buttons(m).map((b) => b.text)).toContain("Use the standard list");
    expect(m).not.toContain("<table");
  });

  it("lists the fields in a table with Label, Type, Required and the read-only key", () => {
    const m = render();
    const heads = [
      ...(m.match(/<thead[\s\S]*?<\/thead>/)?.[0] ?? "").matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g),
    ].map((x) => text(x[1] ?? ""));
    expect(heads).toEqual(["Label", "Type", "Required", "Actions"]);
    expect(m.match(/<tr data-testid="hr-profile-field-row"/g)).toHaveLength(7);
    expect(text(m)).toContain("Full legal name legal_name");
    expect(text(m)).toContain("Long text");
    expect(m).toMatch(/<input[^>]*id="hr-profile-field-required-legal_name"[^>]*checked=""/);
    expect(m).not.toMatch(/<input[^>]*id="hr-profile-field-required-emergency_contact"[^>]*checked=""/);
    expect(labelFor(m, "hr-profile-field-required-legal_name")).toBe("Required: Full legal name");
  });

  it("moves and removes with labelled buttons, 44 px on phones", () => {
    const b = buttons(render());
    const up = b.find((x) => x.attrs.includes('aria-label="Move Full legal name up"'));
    const down = b.find((x) => x.attrs.includes('aria-label="Move Full legal name down"'));
    const lastDown = b.find((x) =>
      x.attrs.includes('aria-label="Move Emergency contact (name and phone) down"'),
    );
    expect(up?.attrs).toContain('disabled=""');
    expect(down?.attrs).not.toContain('disabled=""');
    expect(lastDown?.attrs).toContain('disabled=""');
    expect(b.some((x) => x.attrs.includes('aria-label="Remove Full legal name"'))).toBe(true);
    expect(up?.attrs).toContain("size-11");
  });

  it("has an Add a field row with label, type and required, and the key it will use", () => {
    const m = render({ add: { label: "Emergency phone", kind: "phone", required: true } });
    expect(labelFor(m, "hr-profile-field-label")).toBe("Label");
    expect(labelFor(m, "hr-profile-field-kind")).toBe("Type");
    expect(labelFor(m, "hr-profile-field-new-required")).toBe("Required");
    expect(m).toMatch(/<option value="phone" selected="">Phone<\/option>/);
    expect(text(m)).toContain("Key: emergency_phone");
    expect(buttons(m).map((b) => b.text)).toContain("Add field");
  });

  it("has one Save fields button, enabled only when something changed", () => {
    const primary = buttons(render()).filter((b) => b.attrs.includes('type="submit"'));
    expect(primary.map((b) => b.text)).toEqual(["Save fields"]);
    expect(primary[0]?.attrs).toContain('disabled=""');
    const dirty = buttons(render({ dirty: true })).find((b) => b.text === "Save fields");
    expect(dirty?.attrs).not.toContain('disabled=""');
  });

  it("a duplicate key or a 21st field disables Save with a plain reason", () => {
    const dup: HrProfileField[] = [
      ...HR_PROFILE_PRESET_A,
      { key: "phone", label: "Phone", kind: "phone", required: false },
    ];
    const m = render({ draft: dup, dirty: true });
    expect(text(m)).toContain('Two fields use the key "phone". Remove one or change its label.');
    expect(buttons(m).find((b) => b.text === "Save fields")?.attrs).toContain('disabled=""');
    const many = Array.from({ length: 21 }, (_, i) => ({
      key: `field_${i}`,
      label: `Field ${i}`,
      kind: "text" as const,
      required: false,
    }));
    const m21 = render({ draft: many, dirty: true });
    expect(text(m21)).toContain("At most 20 fields. Remove one before saving.");
    expect(buttons(m21).find((b) => b.text === "Save fields")?.attrs).toContain('disabled=""');
  });

  it("shows the API's refusal inline", () => {
    expect(render({ error: "profile field keys must be unique" })).toMatch(
      /role="alert"[^>]*>profile field keys must be unique/,
    );
  });
});

describe("field helpers", () => {
  it("derives a key from a label", () => {
    expect(fieldKeyOf("Emergency phone")).toBe("emergency_phone");
    expect(fieldKeyOf("Número de Seguridad Social")).toBe("numero_de_seguridad_social");
    expect(fieldKeyOf("1st name")).toBe("f_1st_name");
    expect(fieldKeyOf("A")).toBe("a_field");
    expect(fieldKeyOf("!!!")).toBe("field");
    // Review WR-08: never an Object.prototype member, which the API refuses.
    expect(fieldKeyOf("Constructor")).toBe("constructor_field");
    expect(fieldKeyOf("A very long label that keeps going and going")).toHaveLength(32);
    expect(fieldKeyOf("A very long label that keeps going and going")).toMatch(/^[a-z][a-z0-9_]{1,31}$/);
  });

  it("adds a trimmed field, moves and checks the list", () => {
    const added = addField([], { label: "  Shirt size ", kind: "text", required: false });
    expect(added).toEqual([{ key: "shirt_size", label: "Shirt size", kind: "text", required: false }]);
    const moved = moveField(HR_PROFILE_PRESET_A, 1, -1);
    expect(moved.slice(0, 2).map((f) => f.key)).toEqual(["id_number", "legal_name"]);
    expect(moveField(HR_PROFILE_PRESET_A, 0, -1)).toEqual(HR_PROFILE_PRESET_A);
    expect(fieldsProblem(HR_PROFILE_PRESET_A)).toBeNull();
  });
});
