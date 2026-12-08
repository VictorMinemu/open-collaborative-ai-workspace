import type { HrGroup, HrPayRoute, HrPersonListItem, HrTerms } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { currentTermsOf, routeIdOf } from "@/lib/hr-people";
import {
  directoryRows,
  EMPTY_PEOPLE_LINE,
  filterPeople,
  onboardingLabel,
  PeopleDirectoryView,
} from "./people-directory";
import { type PersonDraft, PersonForm, personRequest } from "./person-dialog";

/** 07.19 (D-02, D-03, D-11): People › a manager finds and adds people, with or without a workspace account. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TODAY = "2026-12-07";

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const group = (n: number, name: string, defaultRouteId: string | null): HrGroup => ({
  id: ID(n),
  name,
  defaultRouteId,
  timePolicy: "monitor",
  currency: "USD",
  ladder: [],
  archivedAt: null,
});

const route = (n: number, name: string, kind: HrPayRoute["kind"]): HrPayRoute => ({
  id: ID(n),
  name,
  kind,
  payerUserId: null,
  intermediaryUserId: null,
  payCurrency: "USD",
  fundingCurrency: null,
  fxSource: null,
  commissionPercent: "0",
  commissionFixedMinor: 0,
  payByDay: 28,
  archivedAt: null,
});

const person = (n: number, p: Partial<HrPersonListItem>): HrPersonListItem => ({
  id: ID(n),
  userId: null,
  displayName: `Person ${n}`,
  status: "active",
  startDate: "2025-06-01",
  endDate: null,
  groupIds: [],
  notes: "",
  createdAt: "2025-06-01T09:00:00.000Z",
  currentTerms: null,
  nextTerms: null,
  ...p,
});

const terms = (n: number, t: Partial<HrTerms>): HrTerms => ({
  id: ID(n),
  personId: ID(100),
  effectiveFrom: "2025-06-01",
  basis: "monthly",
  amountMinor: 100000,
  currency: "USD",
  perKmMinor: null,
  routeId: null,
  paidVacations: false,
  paidHolidays: false,
  timePolicy: null,
  reason: "",
  corrects: null,
  fromRaiseRuleId: null,
  raiseStepOn: null,
  createdBy: null,
  createdByAgentId: null,
  createdAt: "2025-06-01T09:00:00.000Z",
  ...t,
});

const latam = group(1, "LatAm", ID(11));
const spain = group(2, "Spain", null);
const viaProvider = route(11, "Provider USD", "via_intermediary");
const invoices = route(12, "Invoices", "invoice");

// The list answers each person's terms in force and the next row (GET /hr/people, one request, 07.19-18).
const alex = person(100, {
  userId: ID(900),
  displayName: "Alex Example",
  groupIds: [latam.id],
  currentTerms: terms(200, { personId: ID(100), amountMinor: 124000 }),
});
const blair = person(101, {
  displayName: "Blair Sample",
  groupIds: [spain.id],
  currentTerms: terms(201, {
    personId: ID(101),
    basis: "invoice",
    amountMinor: null,
    currency: "EUR",
    routeId: invoices.id,
  }),
});
const casey = person(102, { displayName: "Casey Test", status: "left", endDate: "2026-06-30" });

const rows = directoryRows({
  people: [alex, blair, casey],
  groups: [latam, spain],
  routes: [viaProvider, invoices],
  memberName: (id) => (id === ID(900) ? "Alex Example (member)" : null),
});

describe("currentTermsOf and routeIdOf", () => {
  const rowsOf = [
    terms(1, { effectiveFrom: "2025-06-01", amountMinor: 100000 }),
    terms(2, { effectiveFrom: "2026-01-11", amountMinor: 120000 }),
    terms(3, { effectiveFrom: "2027-03-01", amountMinor: 130000 }),
  ];

  it("picks the latest row in force today, never a scheduled one", () => {
    expect(currentTermsOf(rowsOf, TODAY)?.id).toBe(ID(2));
    expect(currentTermsOf(rowsOf, "2025-05-31")).toBeNull();
  });

  it("skips a corrected row in favour of its correction", () => {
    const corrected = [
      ...rowsOf,
      terms(4, { effectiveFrom: "2026-01-11", amountMinor: 121000, corrects: ID(2) }),
    ];
    expect(currentTermsOf(corrected, TODAY)?.id).toBe(ID(4));
  });

  it("takes the terms' route, else the first group's default (as the engine does)", () => {
    expect(routeIdOf(terms(5, { routeId: invoices.id }), [latam.id], [latam, spain])).toBe(invoices.id);
    expect(routeIdOf(terms(5, {}), [spain.id, latam.id], [latam, spain])).toBe(viaProvider.id);
    expect(routeIdOf(null, [spain.id], [latam, spain])).toBeNull();
  });
});

describe("directoryRows", () => {
  it("states the account, groups, status, current pay and route of each person", () => {
    expect(rows.map((r) => [r.account, r.groups.join(", ") || "—", r.status, r.pay, r.route])).toEqual([
      ["Alex Example (member)", "LatAm", "Active", "1,240.00 USD a month", "Provider USD"],
      ["No account", "Spain", "Active", "By invoice", "Invoices"],
      ["No account", "—", "Left", "No terms yet", "—"],
    ]);
  });

  it("names a member who left the workspace and says when the first terms start", () => {
    const [row] = directoryRows({
      people: [
        person(103, {
          userId: ID(901),
          nextTerms: terms(202, { personId: ID(103), effectiveFrom: "2027-03-01" }),
        }),
      ],
      groups: [],
      routes: [],
      memberName: () => null,
    });
    expect(row?.account).toBe("A former member");
    expect(row?.pay).toBe("Starts 1 Mar 2027");
  });
});

describe("filterPeople", () => {
  it("matches the name or the account, ignoring case", () => {
    expect(filterPeople(rows, { query: "blair", groupId: null, status: null }).map((r) => r.id)).toEqual([
      blair.id,
    ]);
    expect(filterPeople(rows, { query: "MEMBER", groupId: null, status: null }).map((r) => r.id)).toEqual([
      alex.id,
    ]);
  });

  it("filters by group and by status", () => {
    expect(filterPeople(rows, { query: "", groupId: spain.id, status: null }).map((r) => r.id)).toEqual([
      blair.id,
    ]);
    expect(filterPeople(rows, { query: "", groupId: null, status: "left" }).map((r) => r.id)).toEqual([
      casey.id,
    ]);
    expect(filterPeople(rows, { query: "", groupId: null, status: "active" })).toHaveLength(2);
  });
});

describe("PeopleDirectoryView", () => {
  const html = renderToStaticMarkup(
    <PeopleDirectoryView rows={rows} groups={[latam, spain]} onAdd={() => {}} />,
  );

  it("has a labelled search box, group and status chips and one primary Add person", () => {
    expect(labelFor(html, "hr-people-search")).toBe("Search people");
    const t = text(html);
    for (const chip of ["All groups", "LatAm", "Spain", "Active", "Left"]) expect(t).toContain(chip);
    expect(html).toMatch(/aria-pressed="true"[^>]*>All groups/);
    const adds = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].filter((m) =>
      text(m[1] ?? "").includes("Add person"),
    );
    expect(adds).toHaveLength(1);
  });

  it("shows a plain table with the six columns and a stacked list for phones", () => {
    const heads = [...html.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => text(m[1] ?? ""));
    expect(heads).toEqual(["Name", "Account", "Group", "Status", "Current pay", "Route"]);
    expect(html).toContain("sm:hidden");
    const t = text(html);
    for (const v of ["No account", "1,240.00 USD a month", "By invoice", "No terms yet", "Provider USD"]) {
      expect(t).toContain(v);
    }
    expect(html).toContain(`href="/hr/people/${alex.id}"`);
  });

  it("filters rows from its initial filter (client-side)", () => {
    const left = renderToStaticMarkup(
      <PeopleDirectoryView
        rows={rows}
        groups={[latam, spain]}
        onAdd={() => {}}
        initialFilter={{ query: "", groupId: null, status: "left" }}
      />,
    );
    expect(left.match(/data-testid="hr-person-row"/g)).toHaveLength(1);
    expect(text(left)).toContain("Casey Test");
    expect(left).toMatch(/aria-pressed="true"[^>]*>Left/);
  });

  it("says when nothing matches", () => {
    const none = renderToStaticMarkup(
      <PeopleDirectoryView
        rows={rows}
        groups={[latam, spain]}
        onAdd={() => {}}
        initialFilter={{ query: "nobody", groupId: null, status: null }}
      />,
    );
    expect(text(none)).toContain("No one matches. Clear the search or pick another chip.");
  });

  it("invites the first person in an empty organization, with the same primary button", () => {
    const empty = renderToStaticMarkup(<PeopleDirectoryView rows={[]} groups={[]} onAdd={() => {}} />);
    expect(text(empty)).toContain(EMPTY_PEOPLE_LINE);
    expect(EMPTY_PEOPLE_LINE).toBe("No people yet. Add the first person to start a pay run.");
    expect([...empty.matchAll(/<button[^>]*>([\s\S]*?)Add person/g)]).toHaveLength(1);
    expect(empty).not.toContain("hr-people-search");
  });
});

const draft = (d: Partial<PersonDraft> = {}): PersonDraft => ({
  displayName: "Dana Placeholder",
  hasAccount: false,
  userId: null,
  startDate: "2027-01-01",
  groupIds: [latam.id],
  addTerms: false,
  terms: {
    effectiveFrom: "",
    basis: "monthly",
    amount: "",
    currency: "USD",
    perKm: "",
    routeId: null,
    paidVacations: false,
    paidHolidays: false,
    reason: "",
  },
  ...d,
});

describe("personRequest", () => {
  it("builds a person without an account and no terms", () => {
    const built = personRequest(draft());
    expect(built).toEqual({
      ok: true,
      person: {
        userId: null,
        displayName: "Dana Placeholder",
        status: "active",
        startDate: "2027-01-01",
        endDate: null,
        groupIds: [latam.id],
        notes: "",
      },
      terms: null,
    });
  });

  it("parses the first terms' amount into minor units (no float) and defaults the date to the start", () => {
    const built = personRequest(
      draft({ addTerms: true, terms: { ...draft().terms, amount: "1240.50", routeId: viaProvider.id } }),
    );
    expect(built.ok && built.terms).toMatchObject({
      effectiveFrom: "2027-01-01",
      basis: "monthly",
      amountMinor: 124050,
      currency: "USD",
      routeId: viaProvider.id,
      perKmMinor: null,
    });
  });

  it("sends no amount for invoice terms", () => {
    const built = personRequest(
      draft({ addTerms: true, terms: { ...draft().terms, basis: "invoice", amount: "99", currency: "EUR" } }),
    );
    expect(built.ok && built.terms).toMatchObject({ basis: "invoice", amountMinor: null, currency: "EUR" });
  });

  it("refuses what the API would refuse, in plain words", () => {
    expect(personRequest(draft({ displayName: "  " }))).toEqual({
      ok: false,
      error: "Enter the person's name.",
    });
    expect(personRequest(draft({ hasAccount: true }))).toEqual({
      ok: false,
      error: "Pick the member, or untick Has a workspace account.",
    });
    expect(personRequest(draft({ addTerms: true, terms: { ...draft().terms, amount: "1.240,50" } }))).toEqual(
      { ok: false, error: "Amount must be an amount like 1240.00 USD." },
    );
    expect(
      personRequest(draft({ startDate: "", addTerms: true, terms: { ...draft().terms, amount: "10" } })),
    ).toEqual({ ok: false, error: "Enter the date the terms start." });
  });
});

describe("PersonForm", () => {
  const html = renderToStaticMarkup(
    <PersonForm
      members={[{ userId: ID(900), displayName: "Alex Example" }]}
      groups={[latam, spain]}
      routes={[viaProvider, invoices]}
      saving={false}
      error="That member already has an HR record"
      initial={draft({ hasAccount: true, addTerms: true })}
      onSubmit={() => {}}
    />,
  );

  it("labels every field", () => {
    expect(labelFor(html, "hr-person-name")).toBe("Name");
    expect(labelFor(html, "hr-person-has-account")).toContain("Has a workspace account");
    expect(labelFor(html, "hr-person-member")).toBe("Member");
    expect(labelFor(html, "hr-person-start")).toBe("Start date");
    expect(labelFor(html, "hr-person-add-terms")).toContain("First pay terms");
    expect(labelFor(html, "hr-terms-basis")).toBe("Basis");
    expect(labelFor(html, "hr-terms-amount")).toContain("Amount");
    expect(labelFor(html, "hr-terms-currency")).toBe("Currency");
    expect(labelFor(html, "hr-terms-route")).toBe("Route");
    expect(labelFor(html, "hr-terms-from")).toBe("Effective from");
    expect(text(html)).toContain("Groups");
    expect(text(html)).toContain("LatAm");
  });

  it("keeps the API's refusal inline and has one submit", () => {
    expect(html).toMatch(/role="alert"[^>]*>That member already has an HR record/);
    expect([...html.matchAll(/type="submit"/g)]).toHaveLength(1);
  });

  it("hides the member picker and the terms section until asked", () => {
    const plain = renderToStaticMarkup(
      <PersonForm members={[]} groups={[]} routes={[]} saving={false} error={null} onSubmit={() => {}} />,
    );
    expect(plain).not.toContain('id="hr-person-member"');
    expect(plain).not.toContain('id="hr-terms-basis"');
  });
});

describe("onboarding at a glance (07.21-12, D-28, PD-06)", () => {
  const ob = (o: Partial<NonNullable<HrPersonListItem["onboarding"]>>): HrPersonListItem["onboarding"] => ({
    invitation: "none",
    linked: false,
    profile: "not_started",
    issue: null,
    missingCount: 0,
    ...o,
  });

  it("says each person's onboarding in words", () => {
    expect(onboardingLabel(ob({}))).toBe("No account");
    expect(onboardingLabel(ob({ invitation: "pending" }))).toBe("Invited");
    expect(onboardingLabel(ob({ invitation: "expired" }))).toBe("Invite expired");
    expect(onboardingLabel(ob({ invitation: "accepted", linked: true, profile: "complete" }))).toBe(
      "Linked · profile complete",
    );
    expect(
      onboardingLabel(ob({ invitation: "accepted", linked: true, profile: "incomplete", missingCount: 2 })),
    ).toBe("Linked · 2 missing");
    expect(onboardingLabel(ob({ linked: true, profile: "no_fields" }))).toBe("Linked");
    expect(onboardingLabel(ob({ invitation: "unavailable", issue: "not_allowed" }))).toBe(
      "Not invited: needs someone who can invite",
    );
    expect(onboardingLabel(ob({ invitation: "unavailable", issue: "already_member" }))).toBe(
      "Not invited: already a member",
    );
    expect(onboardingLabel(undefined)).toBeNull();
  });

  const dana = person(103, { displayName: "Dana Invited", onboarding: ob({ invitation: "pending" }) });
  const eli = person(104, {
    displayName: "Eli Linked",
    userId: ID(901),
    onboarding: ob({ invitation: "accepted", linked: true, profile: "complete" }),
  });
  const fay = person(105, {
    displayName: "Fay Missing",
    userId: ID(902),
    onboarding: ob({ invitation: "accepted", linked: true, profile: "incomplete", missingCount: 2 }),
  });
  const gus = person(106, { displayName: "Gus External", onboarding: ob({}) });
  const hal = person(107, {
    displayName: "Hal Gone",
    status: "left",
    onboarding: ob({ invitation: "expired" }),
  });
  const withOnboarding = directoryRows({
    people: [dana, eli, fay, gus, hal],
    groups: [],
    routes: [],
    memberName: () => "A member",
  });

  it("Needs onboarding keeps open invitations and unfinished profiles (externals and leavers out)", () => {
    expect(
      filterPeople(withOnboarding, { query: "", groupId: null, status: null, needsOnboarding: true }).map(
        (r) => r.name,
      ),
    ).toEqual(["Dana Invited", "Fay Missing"]);
  });

  it("adds an Onboarding column and a Needs onboarding chip; phones read it in the stacked row", () => {
    const html = renderToStaticMarkup(
      <PeopleDirectoryView rows={withOnboarding} groups={[]} onAdd={() => {}} />,
    );
    const heads = [...html.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => text(m[1] ?? ""));
    expect(heads).toEqual(["Name", "Account", "Group", "Status", "Onboarding", "Current pay", "Route"]);
    const t = text(html);
    for (const v of ["Invited", "Linked · profile complete", "Linked · 2 missing", "No account"]) {
      expect(t).toContain(v);
    }
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>Needs onboarding/);
    const stacked = html.slice(html.indexOf('data-testid="hr-people-stacked"'));
    expect(text(stacked)).toContain("Linked · 2 missing");
    const filtered = renderToStaticMarkup(
      <PeopleDirectoryView
        rows={withOnboarding}
        groups={[]}
        onAdd={() => {}}
        initialFilter={{ query: "", groupId: null, status: null, needsOnboarding: true }}
      />,
    );
    expect(filtered.match(/data-testid="hr-person-row"/g)).toHaveLength(2);
    expect(filtered).toMatch(/aria-pressed="true"[^>]*>Needs onboarding/);
  });

  it("without onboarding in the list (an older server) the rows carry none and the six columns stay", () => {
    expect(rows.every((r) => r.onboarding === null)).toBe(true);
  });
});
