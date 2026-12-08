import { describe, expect, it } from "vitest";
import {
  HR_PROFILE_FIELDS_MAX,
  HR_PROFILE_LIMITS,
  HR_PROFILE_PRESET_A,
  HrProfileErrorCode,
  HrProfileField,
  HrProfileFieldKey,
  HrProfileFields,
  HrProfilePut,
  HrProfileState,
  HrProfileValues,
  HrProfileVia,
  HrProfileView,
  missingRequired,
  parseProfileValues,
  profileState,
  profileValueOf,
} from "./profile";

const ID = {
  a: "0197a1b2-0000-7000-8000-000000000001",
  b: "0197a1b2-0000-7000-8000-000000000002",
  c: "0197a1b2-0000-7000-8000-000000000003",
} as const;
const HASH = "a".repeat(64);
const AT = "2031-01-24T08:00:00.000Z";

const field = (key: string) => ({ key, label: `Field ${key}`, kind: "text", required: false });

describe("profile fields (D-21, D-02)", () => {
  it("preset A lists the seven fields in order, all required except the emergency contact", () => {
    expect(HR_PROFILE_PRESET_A.map((f) => [f.key, f.kind, f.required])).toEqual([
      ["legal_name", "text", true],
      ["id_number", "text", true],
      ["address", "textarea", true],
      ["country", "country", true],
      ["phone", "phone", true],
      ["birth_date", "date", true],
      ["emergency_contact", "textarea", false],
    ]);
    expect(HR_PROFILE_PRESET_A.map((f) => f.label)).toEqual([
      "Full legal name",
      "ID document number",
      "Address",
      "Country",
      "Phone",
      "Birth date",
      "Emergency contact (name and phone)",
    ]);
    expect(HrProfileFields.parse(HR_PROFILE_PRESET_A)).toEqual(HR_PROFILE_PRESET_A);
  });

  it("preset A never collects bank data (D-02)", () => {
    for (const f of HR_PROFILE_PRESET_A) {
      expect(f.key).not.toMatch(/iban|bank|swift|account|transfer/i);
      expect(f.label).not.toMatch(/iban|bank|swift|account|transfer/i);
    }
  });

  it("the constants match the hub", () => {
    expect(HR_PROFILE_FIELDS_MAX).toBe(20);
    expect(HR_PROFILE_LIMITS).toEqual({ text: 200, textarea: 1000, valuesBytes: 8192 });
    expect(HrProfileVia.options).toEqual(["panel", "agent", "manager", "import"]);
    expect(HrProfileState.options).toEqual(["no_fields", "not_started", "incomplete", "complete"]);
    expect(HrProfileErrorCode.options).toEqual([
      "unknown_field",
      "too_long",
      "multiline",
      "date_invalid",
      "country_invalid",
      "phone_invalid",
      "invalid",
    ]);
  });

  it("HrProfileFields refuses too many fields, duplicate keys, bad keys, long labels and unknown kinds", () => {
    expect(HrProfileFields.safeParse(Array.from({ length: 20 }, (_, i) => field(`f${i}x`))).success).toBe(
      true,
    );
    expect(HrProfileFields.safeParse(Array.from({ length: 21 }, (_, i) => field(`f${i}x`))).success).toBe(
      false,
    );
    expect(HrProfileFields.safeParse([field("phone"), field("phone")]).success).toBe(false);
    expect(HrProfileFields.safeParse([field("Phone")]).success).toBe(false);
    expect(HrProfileFieldKey.safeParse("p").success).toBe(false);
    expect(HrProfileFieldKey.safeParse("1phone").success).toBe(false);
    expect(HrProfileFieldKey.safeParse(`a${"b".repeat(31)}`).success).toBe(true);
    expect(HrProfileFieldKey.safeParse(`a${"b".repeat(32)}`).success).toBe(false);
    expect(HrProfileField.safeParse({ ...field("phone"), label: "x".repeat(61) }).success).toBe(false);
    expect(HrProfileField.safeParse({ ...field("phone"), label: "   " }).success).toBe(false);
    expect(HrProfileField.parse({ ...field("phone"), label: "  Phone  " }).label).toBe("Phone");
    expect(HrProfileField.safeParse({ ...field("mail"), kind: "email" }).success).toBe(false);
    expect(HrProfileField.safeParse({ ...field("mail"), extra: 1 }).success).toBe(false);
  });
});

describe("a key never names an Object.prototype member (review WR-08)", () => {
  it("constructor is refused as a field key, in a field list and as a value key", () => {
    expect(HrProfileFieldKey.safeParse("constructor").success).toBe(false);
    expect(HrProfileFields.safeParse([field("constructor")]).success).toBe(false);
    expect(HrProfileValues.safeParse({ constructor: "x" }).success).toBe(false);
    expect(HrProfileFieldKey.safeParse("constructor_name").success).toBe(true);
  });

  it("profileValueOf reads own string values only: a missing key is empty, never a prototype member", () => {
    expect(profileValueOf({}, "constructor")).toBe("");
    expect(profileValueOf({}, "tostring")).toBe("");
    expect(profileValueOf({ legal_name: "Lina Sol" }, "legal_name")).toBe("Lina Sol");
    expect(profileValueOf({ legal_name: "Lina Sol" }, "phone")).toBe("");
    expect(profileValueOf({ odd: 3 } as unknown as Record<string, string>, "odd")).toBe("");
  });
});

describe("parseProfileValues (D-21, PD-08)", () => {
  it("accepts the trimmed values of the preset, keeping inner spaces", () => {
    const result = parseProfileValues(HR_PROFILE_PRESET_A, {
      legal_name: "  Ana  Ruiz ",
      country: "ES",
      phone: "+34 600 000 000",
      birth_date: "1990-04-12",
    });
    expect(result).toEqual({
      ok: true,
      values: { legal_name: "Ana  Ruiz", country: "ES", phone: "+34 600 000 000", birth_date: "1990-04-12" },
    });
  });

  it("drops empty values", () => {
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { address: "" })).toEqual({ ok: true, values: {} });
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { address: "   " })).toEqual({ ok: true, values: {} });
  });

  const refused = (values: Record<string, string>) => {
    const result = parseProfileValues(HR_PROFILE_PRESET_A, values);
    if (result.ok) throw new Error("expected a refusal");
    return result.errors;
  };

  it("refuses an unknown key", () => {
    expect(refused({ nickname: "x" })).toEqual([{ key: "nickname", code: "unknown_field" }]);
  });

  it("refuses an over-long text or textarea", () => {
    expect(refused({ legal_name: "x".repeat(201) })).toEqual([{ key: "legal_name", code: "too_long" }]);
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { legal_name: "x".repeat(200) }).ok).toBe(true);
    expect(refused({ address: "x".repeat(1001) })).toEqual([{ key: "address", code: "too_long" }]);
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { address: "x".repeat(1000) }).ok).toBe(true);
  });

  it("refuses a newline in a text, accepts it in a textarea", () => {
    expect(refused({ legal_name: "a\nb" })).toEqual([{ key: "legal_name", code: "multiline" }]);
    expect(refused({ id_number: "a\rb" })).toEqual([{ key: "id_number", code: "multiline" }]);
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { address: "a\nb" })).toEqual({
      ok: true,
      values: { address: "a\nb" },
    });
  });

  it("refuses an impossible or too old date", () => {
    expect(refused({ birth_date: "2026-02-30" })).toEqual([{ key: "birth_date", code: "date_invalid" }]);
    expect(refused({ birth_date: "12/04/1990" })).toEqual([{ key: "birth_date", code: "date_invalid" }]);
    expect(refused({ birth_date: "1899-12-31" })).toEqual([{ key: "birth_date", code: "date_invalid" }]);
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { birth_date: "1900-01-01" }).ok).toBe(true);
  });

  it("refuses a lowercase or long country code", () => {
    expect(refused({ country: "es" })).toEqual([{ key: "country", code: "country_invalid" }]);
    expect(refused({ country: "ESP" })).toEqual([{ key: "country", code: "country_invalid" }]);
  });

  it("refuses a phone with letters or the wrong length", () => {
    expect(refused({ phone: "12ab" })).toEqual([{ key: "phone", code: "phone_invalid" }]);
    expect(refused({ phone: "12345" })).toEqual([{ key: "phone", code: "phone_invalid" }]);
    expect(refused({ phone: "1".repeat(25) })).toEqual([{ key: "phone", code: "phone_invalid" }]);
    expect(parseProfileValues(HR_PROFILE_PRESET_A, { phone: "(600) 000-000" }).ok).toBe(true);
  });

  it("reports every error in input order and never throws on hostile input", () => {
    expect(refused({ nickname: "x", country: "es" })).toEqual([
      { key: "nickname", code: "unknown_field" },
      { key: "country", code: "country_invalid" },
    ]);
    const hostile = (values: unknown) =>
      parseProfileValues(HR_PROFILE_PRESET_A, values as Record<string, string>);
    expect(() => hostile(null)).not.toThrow();
    expect(hostile(null)).toEqual({ ok: false, errors: [{ key: "", code: "invalid" }] });
    expect(hostile(["x"])).toEqual({ ok: false, errors: [{ key: "", code: "invalid" }] });
    expect(hostile({ legal_name: 7 })).toEqual({
      ok: false,
      errors: [{ key: "legal_name", code: "invalid" }],
    });
    expect(hostile({ constructor: "x" })).toEqual({
      ok: false,
      errors: [{ key: "constructor", code: "unknown_field" }],
    });
    expect(missingRequired([{ key: "constructor", label: "C", kind: "text", required: true }], {})).toEqual([
      "C",
    ]);
    const own = Object.create(null) as Record<string, string>;
    Object.defineProperty(own, "__proto__", { value: "x", enumerable: true });
    expect(parseProfileValues(HR_PROFILE_PRESET_A, own)).toEqual({
      ok: false,
      errors: [{ key: "__proto__", code: "unknown_field" }],
    });
  });
});

describe("completeness (D-22)", () => {
  const sixRequired = {
    legal_name: "Ana Ruiz",
    id_number: "X1234567",
    address: "Calle Falsa 1",
    country: "ES",
    phone: "+34 600 000 000",
    birth_date: "1990-04-12",
  };

  it("missingRequired lists the labels of required fields without a value, in field order", () => {
    expect(missingRequired(HR_PROFILE_PRESET_A, { legal_name: "Ana Ruiz", country: "ES" })).toEqual([
      "ID document number",
      "Address",
      "Phone",
      "Birth date",
    ]);
    expect(missingRequired(HR_PROFILE_PRESET_A, { ...sixRequired, phone: "  " })).toEqual(["Phone"]);
    expect(missingRequired(HR_PROFILE_PRESET_A, sixRequired)).toEqual([]);
  });

  it("profileState says no_fields, not_started, incomplete or complete", () => {
    expect(profileState([], {})).toBe("no_fields");
    expect(profileState(HR_PROFILE_PRESET_A, {})).toBe("not_started");
    expect(profileState(HR_PROFILE_PRESET_A, { legal_name: "Ana Ruiz", country: "ES" })).toBe("incomplete");
    expect(profileState(HR_PROFILE_PRESET_A, sixRequired)).toBe("complete");
    expect(profileState(HR_PROFILE_PRESET_A, { ...sixRequired, emergency_contact: "Luis 600" })).toBe(
      "complete",
    );
    const optionalOnly = [{ key: "nick", label: "Nickname", kind: "text" as const, required: false }];
    expect(profileState(optionalOnly, {})).toBe("not_started");
    expect(profileState(optionalOnly, { nick: "A" })).toBe("complete");
  });
});

describe("profile DTOs (PD-07)", () => {
  const view = {
    personId: ID.a,
    displayName: "Ana Ruiz",
    fields: HR_PROFILE_PRESET_A,
    values: { legal_name: "Ana Ruiz", country: "ES" },
    state: "incomplete",
    missing: ["ID document number", "Address", "Phone", "Birth date"],
    updatedAt: AT,
    updatedVia: "panel",
    currentVersionId: ID.c,
    pending: { approvalId: ID.b, actionHash: HASH, values: { phone: "+34 600 000 000" }, createdAt: AT },
    canEdit: true,
    versions: [
      {
        id: ID.c,
        via: "panel",
        state: "confirmed",
        by: { userId: ID.a, agentId: null, label: "Ana Ruiz" },
        createdAt: AT,
      },
    ],
  };

  it("HrProfileView round-trips", () => {
    expect(HrProfileView.parse(view)).toEqual(view);
    const empty = {
      ...view,
      values: {},
      state: "not_started",
      updatedAt: null,
      updatedVia: null,
      currentVersionId: null,
      pending: null,
      versions: [],
    };
    expect(HrProfileView.parse(empty)).toEqual(empty);
    expect(HrProfileView.safeParse({ ...view, missing: Array.from({ length: 21 }, () => "x") }).success).toBe(
      false,
    );
  });

  it("HrProfilePut round-trips and refuses 21 values or a bad key", () => {
    const put = { values: { legal_name: "Ana Ruiz", address: "a\nb" } };
    expect(HrProfilePut.parse(put)).toEqual(put);
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}x`, "v"]));
    expect(HrProfilePut.safeParse({ values: many }).success).toBe(false);
    expect(HrProfilePut.safeParse({ values: { "Bad Key": "v" } }).success).toBe(false);
    expect(HrProfilePut.safeParse({ values: { note: "x".repeat(1001) } }).success).toBe(false);
    expect(HrProfilePut.safeParse({ values: {}, extra: 1 }).success).toBe(false);
    expect(HrProfileValues.safeParse({ note: "x".repeat(1000) }).success).toBe(true);
  });
});
