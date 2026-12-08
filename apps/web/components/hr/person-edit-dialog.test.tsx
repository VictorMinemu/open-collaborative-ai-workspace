import type { HrGroup, HrPerson } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  editDraftOf,
  editErrorText,
  editMembers,
  type PersonEditDraft,
  PersonEditForm,
  personPatchFrom,
} from "./person-edit-dialog";

/** Edit person: only the changed fields are sent; the API's refusals are shown in words. */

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

const person: HrPerson = {
  id: ID(100),
  userId: ID(900),
  displayName: "Blair Sample",
  status: "active",
  startDate: "2025-06-01",
  endDate: null,
  groupIds: [ID(1)],
  notes: "Joined from the Lima office",
  createdAt: "2025-06-01T09:00:00.000Z",
  timeZone: null,
};

const group = (n: number, name: string, archivedAt: string | null = null): HrGroup => ({
  id: ID(n),
  name,
  defaultRouteId: null,
  timePolicy: "monitor",
  currency: "USD",
  ladder: [],
  archivedAt,
});

const edit = (p: Partial<PersonEditDraft>): PersonEditDraft => ({ ...editDraftOf(person), ...p });

describe("editDraftOf", () => {
  it("starts from the stored record", () => {
    expect(editDraftOf(person)).toEqual({
      displayName: "Blair Sample",
      hasAccount: true,
      userId: ID(900),
      status: "active",
      startDate: "2025-06-01",
      endDate: "",
      groupIds: [ID(1)],
      timeZone: null,
      notes: "Joined from the Lima office",
    });
  });

  it("treats a missing time zone as the organization's", () => {
    const { timeZone: _omit, ...older } = person;
    expect(editDraftOf(older).timeZone).toBeNull();
  });
});

describe("personPatchFrom", () => {
  it("sends nothing when nothing changed", () => {
    expect(personPatchFrom(person, editDraftOf(person))).toEqual({ ok: true, patch: {}, groupIds: null });
  });

  it("sends only the changed fields", () => {
    const r = personPatchFrom(
      person,
      edit({ displayName: "  Blair S. Sample ", status: "left", endDate: "2026-11-30" }),
    );
    expect(r).toEqual({
      ok: true,
      patch: { displayName: "Blair S. Sample", status: "left", endDate: "2026-11-30" },
      groupIds: null,
    });
  });

  it("unlinks the workspace account when Has a workspace account is unticked", () => {
    const r = personPatchFrom(person, edit({ hasAccount: false }));
    expect(r).toEqual({ ok: true, patch: { userId: null }, groupIds: null });
  });

  it("links another member", () => {
    const r = personPatchFrom({ ...person, userId: null }, edit({ hasAccount: true, userId: ID(901) }));
    expect(r).toEqual({ ok: true, patch: { userId: ID(901) }, groupIds: null });
  });

  it("clears the end date with null and sets or clears the time zone", () => {
    const left = { ...person, endDate: "2026-01-31", timeZone: "Europe/Madrid" };
    const r = personPatchFrom(left, { ...editDraftOf(left), endDate: "", timeZone: null });
    expect(r).toEqual({ ok: true, patch: { endDate: null, timeZone: null }, groupIds: null });
    const z = personPatchFrom(person, edit({ timeZone: "America/Lima" }));
    expect(z).toEqual({ ok: true, patch: { timeZone: "America/Lima" }, groupIds: null });
  });

  it("compares notes the way the API stores them (trimmed)", () => {
    expect(personPatchFrom(person, edit({ notes: " Joined from the Lima office  " }))).toEqual({
      ok: true,
      patch: {},
      groupIds: null,
    });
    expect(personPatchFrom(person, edit({ notes: "" }))).toEqual({
      ok: true,
      patch: { notes: "" },
      groupIds: null,
    });
  });

  it("returns the whole set of groups only when it changed (order does not count)", () => {
    const two = { ...person, groupIds: [ID(1), ID(2)] };
    expect(personPatchFrom(two, { ...editDraftOf(two), groupIds: [ID(2), ID(1)] })).toEqual({
      ok: true,
      patch: {},
      groupIds: null,
    });
    expect(personPatchFrom(two, { ...editDraftOf(two), groupIds: [ID(2)] })).toEqual({
      ok: true,
      patch: {},
      groupIds: [ID(2)],
    });
  });

  it("refuses an empty name, a missing member, a missing start date and dates out of order", () => {
    expect(personPatchFrom(person, edit({ displayName: "  " }))).toEqual({
      ok: false,
      error: "Enter the person's name.",
    });
    expect(personPatchFrom(person, edit({ userId: null }))).toEqual({
      ok: false,
      error: "Pick the member, or untick Has a workspace account.",
    });
    expect(personPatchFrom(person, edit({ startDate: "" }))).toEqual({
      ok: false,
      error: "Enter the start date.",
    });
    expect(personPatchFrom(person, edit({ endDate: "2025-05-31" }))).toEqual({
      ok: false,
      error: "The end date can't be before the start date.",
    });
  });
});

describe("editErrorText", () => {
  it("explains the API's refusals in words", () => {
    expect(
      editErrorText(
        new ApiRequestError(409, "user_already_linked", "That member is already linked to another person"),
      ),
    ).toBe("That member is already linked to another person. Unlink them on that person's page first.");
    expect(editErrorText(new ApiRequestError(400, "member_not_found", "x"))).toBe(
      "That member is no longer active in this workspace. Pick another one.",
    );
    expect(editErrorText(new ApiRequestError(400, "group_not_found", "x"))).toBe(
      "One of the groups was archived or removed. Reload the page and pick the groups again.",
    );
  });

  it("falls back to the server's own message", () => {
    expect(editErrorText(new ApiRequestError(400, "bad_request", "endDate must not precede startDate"))).toBe(
      "endDate must not precede startDate",
    );
  });
});

describe("editMembers", () => {
  const all = [
    { userId: ID(900), displayName: "Blair Sample", status: "active" },
    { userId: ID(901), displayName: "Alex Example", status: "active" },
    { userId: ID(902), displayName: "Casey Linked", status: "active" },
    { userId: ID(903), displayName: "Dana Gone", status: "deactivated" },
  ];

  it("offers active members nobody else links, plus this person's own member, by name", () => {
    expect(editMembers(all, [ID(902), ID(900)], person.userId)).toEqual([
      { userId: ID(901), displayName: "Alex Example" },
      { userId: ID(900), displayName: "Blair Sample" },
    ]);
  });
});

describe("PersonEditForm", () => {
  const html = renderToStaticMarkup(
    <PersonEditForm
      person={person}
      members={[
        { userId: ID(900), displayName: "Blair Sample" },
        { userId: ID(901), displayName: "Alex Example" },
      ]}
      groups={[group(1, "LatAm"), group(2, "Drivers"), group(3, "Old team", "2025-01-01T00:00:00.000Z")]}
      orgTimeZone="Europe/Madrid"
      saving={false}
      error={null}
      onSubmit={() => {}}
      onCancel={() => {}}
    />,
  );

  it("labels every field", () => {
    expect(labelFor(html, "hr-edit-name")).toBe("Name");
    expect(labelFor(html, "hr-edit-member")).toBe("Member");
    expect(labelFor(html, "hr-edit-status")).toBe("Status");
    expect(labelFor(html, "hr-edit-start")).toBe("Start date");
    expect(labelFor(html, "hr-edit-end")).toBe("End date");
    expect(labelFor(html, "hr-edit-zone")).toBe("Time zone");
    expect(labelFor(html, "hr-edit-notes")).toBe("Notes");
    expect(text(html)).toContain("Has a workspace account");
    expect(text(html)).toContain("Groups");
  });

  it("starts from the stored values", () => {
    expect(html).toContain('value="Blair Sample"');
    expect(html).toContain('value="2025-06-01"');
    expect(html).toMatch(/<option value="active" selected="">Active<\/option>/);
    expect(html).toMatch(
      /<option value="" selected="">Same as the organization \(Europe\/Madrid\)<\/option>/,
    );
    expect(text(html)).toContain("Joined from the Lima office");
  });

  it("shows live groups only, ticking the person's", () => {
    expect(text(html)).toContain("LatAm");
    expect(text(html)).toContain("Drivers");
    expect(text(html)).not.toContain("Old team");
    expect(html).toMatch(new RegExp(`id="hr-edit-group-${ID(1)}"[^>]*checked=""`));
  });

  it("keeps an archived group the person is still in, marked as archived", () => {
    const inOld = renderToStaticMarkup(
      <PersonEditForm
        person={{ ...person, groupIds: [ID(3)] }}
        members={[]}
        groups={[group(1, "LatAm"), group(3, "Old team", "2025-01-01T00:00:00.000Z")]}
        saving={false}
        error={null}
        onSubmit={() => {}}
      />,
    );
    expect(text(inOld)).toContain("Old team (archived)");
  });

  it("has one primary button and 44 px targets on phones", () => {
    expect(html.match(/type="submit"/g)).toHaveLength(1);
    expect(text(html)).toContain("Save changes");
    expect(text(html)).toContain("Cancel");
    expect(html).toMatch(/id="hr-edit-name"[^>]*class="[^"]*h-11/);
    expect(html).toMatch(/id="hr-edit-status"[^>]*class="[^"]*h-11/);
  });

  it("shows the server's refusal above the button", () => {
    const refused = renderToStaticMarkup(
      <PersonEditForm
        person={person}
        members={[]}
        groups={[]}
        saving={false}
        error="That member is already linked to another person."
        onSubmit={() => {}}
      />,
    );
    expect(refused).toMatch(/role="alert"[^>]*>That member is already linked to another person\.</);
  });
});
