import type { AddUnitMemberOutcome, Member } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import {
  AddPeopleView,
  type AddPeopleViewProps,
  addPeopleCandidates,
  addPeopleDescription,
  addPeopleLabel,
  summarizeAddResults,
  toggleSelection,
} from "./add-people-dialog";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, post: vi.fn() } };
});

/**
 * Adding several people at once (07.22 WZE-05, R10, UI-SPEC § 4.3): checkbox rows whose selection survives the search,
 * one batch request, and an honest summary of who could not be added and why. Pure helpers and static markup in node.
 */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const LEO = "01a11635-d6e7-7c87-9f17-000000000001";
const MIA = "01a11635-d6e7-7c87-9f17-000000000002";
const PIA = "01a11635-d6e7-7c87-9f17-000000000003";
const OLD = "01a11635-d6e7-7c87-9f17-000000000004";
const IN = "01a11635-d6e7-7c87-9f17-000000000005";

function member(userId: string, displayName: string, over: Partial<Member> = {}): Member {
  return {
    userId,
    displayName,
    email: `${displayName.split(" ")[0]?.toLowerCase()}@acme.test`,
    avatarUrl: null,
    role: "standard",
    status: "active",
    statusEmoji: null,
    statusText: null,
    joinedAt: "2026-12-08T10:00:00.000Z",
    ...over,
  };
}

const MEMBERS = [
  member(PIA, "Pia Gómez"),
  member(LEO, "Leo Park"),
  member(MIA, "Mia Chen", { role: "developer" }),
  member(OLD, "Old Timer", { status: "deactivated" }),
  member(IN, "Ana Ruiz"),
];
const NAMES = new Map(MEMBERS.map((m) => [m.userId, m.displayName]));
const MARKETING = { name: "Marketing", kind: "team" as const };

describe("addPeopleLabel", () => {
  it("counts the selection in the submit label", () => {
    expect(addPeopleLabel(0)).toBe("Add people");
    expect(addPeopleLabel(1)).toBe("Add 1 person");
    expect(addPeopleLabel(2)).toBe("Add 2 people");
  });
});

describe("toggleSelection", () => {
  it("adds and removes one person without touching the others", () => {
    const one = toggleSelection(new Set(), LEO);
    const two = toggleSelection(one, PIA);
    expect([...two]).toEqual([LEO, PIA]);
    expect([...toggleSelection(two, LEO)]).toEqual([PIA]);
    expect([...one]).toEqual([LEO]);
  });
});

describe("addPeopleCandidates", () => {
  it("lists active people not yet in the unit, by name, filtered by name or email", () => {
    expect(addPeopleCandidates(MEMBERS, [IN], "").map((m) => m.displayName)).toEqual([
      "Leo Park",
      "Mia Chen",
      "Pia Gómez",
    ]);
    expect(addPeopleCandidates(MEMBERS, [IN], "mia@").map((m) => m.userId)).toEqual([MIA]);
    expect(addPeopleCandidates(MEMBERS, [IN], "  LEO ").map((m) => m.userId)).toEqual([LEO]);
  });
});

describe("addPeopleDescription (UI-SPEC § 5.1)", () => {
  it("adds the project sentence for a project unit", () => {
    expect(addPeopleDescription()).toBe(
      "They join as members. A lead or admin can make someone a lead afterwards.",
    );
    expect(addPeopleDescription("Spring campaign")).toBe(
      "They join as members. A lead or admin can make someone a lead afterwards. They also see Spring campaign's sessions.",
    );
  });
});

describe("summarizeAddResults (R10)", () => {
  const ok = (userId: string): AddUnitMemberOutcome => ({ userId, ok: true });

  it("says how many were added, or whom when one", () => {
    expect(summarizeAddResults([ok(LEO), ok(PIA)], NAMES, MARKETING)).toBe("Added 2 people to Marketing");
    expect(summarizeAddResults([ok(LEO)], NAMES, MARKETING)).toBe("Added Leo Park to Marketing");
  });

  it("names who could not be added and why", () => {
    const partial = [ok(LEO), { userId: MIA, ok: false, code: "already_member" }];
    expect(summarizeAddResults(partial, NAMES, MARKETING)).toBe(
      "Added 1. Couldn't add Mia Chen: already in this team.",
    );
  });

  it("groups people by reason and uses the unit's kind", () => {
    const failed: AddUnitMemberOutcome[] = [
      { userId: MIA, ok: false, code: "already_member" },
      { userId: PIA, ok: false, code: "already_member" },
      { userId: LEO, ok: false, code: "not_a_member" },
    ];
    expect(summarizeAddResults(failed, NAMES, { name: "Spring", kind: "project" })).toBe(
      "Couldn't add Mia Chen and Pia Gómez: already in this project; Leo Park: no longer in the organization.",
    );
  });

  it("keeps an unknown code readable", () => {
    expect(summarizeAddResults([{ userId: LEO, ok: false, code: "weird" }], NAMES, MARKETING)).toBe(
      "Couldn't add Leo Park: the server refused.",
    );
  });
});

function view(over: Partial<AddPeopleViewProps> = {}): string {
  const props: AddPeopleViewProps = {
    unitName: "Marketing",
    candidates: addPeopleCandidates(MEMBERS, [IN], ""),
    anyoneLeft: true,
    loading: false,
    query: "",
    onQueryChange: () => {},
    selected: new Set(),
    onToggle: () => {},
    onClear: () => {},
    alert: null,
    pending: false,
    onSubmit: () => {},
    onCancel: () => {},
    ...over,
  };
  return renderToStaticMarkup(<AddPeopleView {...props} />);
}

describe("AddPeopleView (UI-SPEC § 4.3)", () => {
  it("renders each person as a checkbox row with the role and email", () => {
    const markup = view({ selected: new Set([LEO]) });
    const rows = [...markup.matchAll(/<button[^>]*data-testid="add-person"[^>]*>/g)].map((m) => m[0]);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toContain('role="checkbox"');
      expect(row).toContain('type="button"');
    }
    expect(rows.find((r) => r.includes(LEO))).toContain('aria-checked="true"');
    expect(rows.find((r) => r.includes(MIA))).toContain('aria-checked="false"');
    expect(text(markup)).toContain("Developer · mia@acme.test");
  });

  it("names each row after the person and their role", () => {
    expect(view()).toContain('aria-label="Mia Chen, Developer"');
  });

  it("shows the count with Clear and the submit for two people", () => {
    const markup = view({ selected: new Set([LEO, PIA]) });
    expect(text(markup)).toContain("2 selected · Clear");
    expect(markup).toMatch(/aria-live="polite"[^>]*>/);
    expect(markup).toMatch(/data-testid="add-people-submit"[^>]*>.*Add 2 people/);
  });

  it("says Add 1 person for one", () => {
    expect(view({ selected: new Set([MIA]) })).toMatch(/data-testid="add-people-submit"[^>]*>.*Add 1 person/);
  });

  it("disables the submit at zero with the reason linked", () => {
    const markup = view();
    const submit = markup.match(/<button[^>]*data-testid="add-people-submit"[^>]*>/)?.[0] ?? "";
    expect(submit).toContain("disabled");
    expect(submit).toContain('aria-describedby="add-people-hint"');
    expect(markup).toContain('id="add-people-hint"');
    expect(text(markup)).toContain("Choose at least one person");
    expect(text(markup)).not.toContain("selected · Clear");
  });

  it("keeps the selection while the search hides a selected person", () => {
    const candidates = addPeopleCandidates(MEMBERS, [IN], "mia");
    const markup = view({ candidates, query: "mia", selected: new Set([LEO, MIA]) });
    expect([...markup.matchAll(/data-testid="add-person"/g)]).toHaveLength(1);
    expect(text(markup)).toContain("2 selected · Clear");
    expect(markup).toMatch(/Add 2 people/);
  });

  it("shows the partial failure as an alert", () => {
    const markup = view({ alert: "Added 1. Couldn't add Mia Chen: already in this team." });
    expect(markup).toMatch(
      /role="alert"[^>]*>[^<]*Added 1\. Couldn&#x27;t add Mia Chen: already in this team\./,
    );
  });

  it("keeps the existing empty copy", () => {
    expect(text(view({ candidates: [], anyoneLeft: false }))).toContain("Everyone is already in Marketing");
    expect(text(view({ candidates: [], query: "zed" }))).toContain("No one matches “zed”");
  });
});

describe("useAddUnitMembers", () => {
  it("posts the batch body to the unit's members", async () => {
    const { addUnitMembersRequest } = await import("@/lib/org-queries");
    vi.mocked(api.post).mockResolvedValueOnce({ results: [] });
    await addUnitMembersRequest("u1", [LEO, PIA]);
    expect(api.post).toHaveBeenCalledWith(
      "/api/v1/units/u1/members",
      expect.objectContaining({
        body: {
          members: [
            { userId: LEO, role: "member" },
            { userId: PIA, role: "member" },
          ],
        },
      }),
    );
  });
});
