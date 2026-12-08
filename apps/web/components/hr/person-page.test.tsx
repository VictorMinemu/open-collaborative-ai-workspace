import type { HrHistory, HrLogEntry, HrPerson, HrProfileView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InvitePanelView } from "./invite-panel";
import {
  LogList,
  PaymentsTable,
  PersonalDetailsView,
  PersonHeader,
  PersonTabsNav,
  ProfileDetails,
  ProfileTabLayout,
  parsePersonTab,
  personTabsFor,
} from "./person-page";
import { AddChangeForm } from "./terms-dialog";

/** 07.19 (D-03, D-11): a person's page: header, URL tabs, payments and log. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TZ = "UTC";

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
  userId: null,
  displayName: "Blair Sample",
  status: "active",
  startDate: "2025-06-01",
  endDate: null,
  groupIds: [ID(1)],
  notes: "",
  createdAt: "2025-06-01T09:00:00.000Z",
};

describe("PersonHeader", () => {
  it("names the person, says No account, shows group chips and the status", () => {
    const html = renderToStaticMarkup(
      <PersonHeader person={person} account={null} groupNames={["LatAm", "Drivers"]} />,
    );
    const t = text(html);
    expect(t).toContain("Blair Sample");
    expect(t).toContain("No account");
    expect(t).toContain("LatAm");
    expect(t).toContain("Drivers");
    expect(t).toContain("Active");
    expect(html).toContain('href="/hr/people"');
  });

  it("names the linked member", () => {
    const html = renderToStaticMarkup(
      <PersonHeader person={{ ...person, userId: ID(900) }} account="Alex Example" groupNames={[]} />,
    );
    expect(text(html)).toContain("Workspace account: Alex Example");
  });

  it("offers Edit (44 px on phones) only when the page gives an edit action", () => {
    const withEdit = renderToStaticMarkup(
      <PersonHeader person={person} account={null} groupNames={[]} onEdit={() => {}} />,
    );
    expect(withEdit).toMatch(/<button[^>]*data-testid="hr-person-edit"[^>]*>/);
    expect(withEdit).toMatch(/data-testid="hr-person-edit"[^>]*class="[^"]*h-11/);
    expect(text(withEdit)).toContain("Edit");
    const readOnly = renderToStaticMarkup(<PersonHeader person={person} account={null} groupNames={[]} />);
    expect(readOnly).not.toContain("hr-person-edit");
  });
});

describe("person tabs", () => {
  it("are Profile, Terms, Payments and Log, plus Inputs for people paid by day, hour, unit or invoice", () => {
    expect(personTabsFor(false).map((t) => t.label)).toEqual(["Profile", "Terms", "Payments", "Log"]);
    expect(personTabsFor(true).map((t) => t.label)).toEqual([
      "Profile",
      "Terms",
      "Payments",
      "Log",
      "Inputs",
    ]);
  });

  it("read the tab from the URL, falling back to Profile", () => {
    expect(parsePersonTab("terms", false)).toBe("terms");
    expect(parsePersonTab("inputs", false)).toBe("profile");
    expect(parsePersonTab("inputs", true)).toBe("inputs");
    expect(parsePersonTab(undefined, true)).toBe("profile");
    expect(parsePersonTab("nope", true)).toBe("profile");
  });

  it("are links (?tab=) with the current one marked, 44 px on phones", () => {
    const html = renderToStaticMarkup(
      <PersonTabsNav personId={ID(100)} current="terms" showInputs={false} />,
    );
    expect(html).toContain(`href="/hr/people/${ID(100)}?tab=terms"`);
    expect(html).toContain(`href="/hr/people/${ID(100)}"`);
    expect(html).toMatch(/aria-current="page"[^>]*>Terms/);
    expect(html).toContain("h-11");
    expect(html).not.toContain("tab=inputs");
    expect(html).toMatch(/<nav[^>]*aria-label="Person sections"/);
  });
});

const history: HrHistory = {
  personId: ID(100),
  periods: [
    {
      period: "2026-11",
      monthId: ID(500),
      confirmationSeq: 1,
      lines: [],
      payouts: [
        {
          payoutId: ID(600),
          monthId: ID(500),
          period: "2026-11",
          routeName: "Provider USD",
          amountMinor: 124000,
          currency: "USD",
          status: "paid",
          paidAt: "2026-12-03T10:00:00.000Z",
        },
      ],
    },
    {
      period: "2026-10",
      monthId: ID(501),
      confirmationSeq: 1,
      lines: [],
      payouts: [
        {
          payoutId: ID(601),
          monthId: ID(501),
          period: "2026-10",
          routeName: "Provider USD",
          amountMinor: 124000,
          currency: "USD",
          status: "problem",
          paidAt: null,
        },
      ],
    },
  ],
};

describe("PaymentsTable", () => {
  it("lists each payment with period, route, amount, status and paid on", () => {
    const html = renderToStaticMarkup(<PaymentsTable history={history} timeZone={TZ} />);
    const heads = [...html.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => text(m[1] ?? ""));
    expect(heads).toEqual(["Period", "Route", "Amount", "Status", "Paid on"]);
    const t = text(html);
    for (const v of ["November 2026", "Provider USD", "1,240.00 USD", "Paid", "3 Dec 2026", "Problem"]) {
      expect(t).toContain(v);
    }
    expect(html).toContain("sm:hidden");
  });

  it("says when nothing was paid yet", () => {
    const html = renderToStaticMarkup(
      <PaymentsTable history={{ personId: ID(100), periods: [] }} timeZone={TZ} />,
    );
    expect(text(html)).toContain("No payments yet. Confirmed months show here.");
  });
});

const entry = (n: number, e: Partial<HrLogEntry>): HrLogEntry => ({
  at: "2026-12-01T09:00:00.000Z",
  kind: "terms",
  refId: ID(n),
  period: null,
  byUserId: null,
  byAgentId: null,
  summary: `Event ${n}`,
  ...e,
});

describe("LogList", () => {
  it("shows events newest first with who did them", () => {
    const html = renderToStaticMarkup(
      <LogList
        entries={[
          entry(1, {
            at: "2026-01-05T09:00:00.000Z",
            byUserId: ID(900),
            summary: "Terms 1,200.00 USD a month",
          }),
          entry(2, { at: "2026-12-01T09:00:00.000Z", byAgentId: ID(950), kind: "inputs", period: "2026-11" }),
        ]}
        byName={(e) => (e.byAgentId ? "HR agent" : e.byUserId ? "Morgan Manager" : "System")}
        timeZone={TZ}
      />,
    );
    const t = text(html);
    expect(t.indexOf("Event 2")).toBeLessThan(t.indexOf("Terms 1,200.00 USD a month"));
    expect(t).toContain("HR agent");
    expect(t).toContain("Morgan Manager");
    expect(t).toContain("November 2026");
  });

  it("says when the log is empty", () => {
    const html = renderToStaticMarkup(<LogList entries={[]} byName={() => "—"} timeZone={TZ} />);
    expect(text(html)).toContain("Nothing logged yet.");
  });
});

describe("AddChangeForm", () => {
  const html = renderToStaticMarkup(
    <AddChangeForm
      routes={[]}
      today="2026-12-07"
      initialCurrency="USD"
      saving={false}
      error="A closed month can't change"
      onSubmit={() => {}}
    />,
  );

  it("defaults Effective from to the first day of next month and labels every field", () => {
    expect(html).toMatch(
      /id="hr-terms-from"[^>]*value="2027-01-01"|value="2027-01-01"[^>]*id="hr-terms-from"/,
    );
    for (const [id, label] of [
      ["hr-terms-from", "Effective from"],
      ["hr-terms-basis", "Basis"],
      ["hr-terms-currency", "Currency"],
      ["hr-terms-route", "Route"],
      ["hr-terms-reason", "Reason"],
    ] as const) {
      expect(labelFor(html, id)).toBe(label);
    }
    expect(labelFor(html, "hr-terms-amount")).toBe("Amount (USD)");
    expect(labelFor(html, "hr-terms-vacations")).toBe("Pays vacations");
    expect(labelFor(html, "hr-terms-holidays")).toBe("Pays holidays");
  });

  it("explains that it appends, and keeps the API's refusal inline with one Add change submit", () => {
    expect(text(html)).toContain("Past dates record history. Future dates schedule the change.");
    expect(html).toMatch(
      /role="alert"[^>]*>A closed month can&#x27;t change|role="alert"[^>]*>A closed month can't change/,
    );
    const submits = [...html.matchAll(/<button[^>]*type="submit"[^>]*>([\s\S]*?)<\/button>/g)];
    expect(submits).toHaveLength(1);
    expect(text(submits[0]?.[1] ?? "")).toBe("Add change");
  });
});

describe("ProfileDetails", () => {
  it("names the pay in force today, or a dash without terms", () => {
    const withPay = renderToStaticMarkup(
      <ProfileDetails person={person} account={null} groupNames={[]} currentPay="1,240.00 USD a month" />,
    );
    expect(withPay).toContain("Current pay");
    expect(withPay).toContain("1,240.00 USD a month");
    const without = renderToStaticMarkup(<ProfileDetails person={person} account={null} groupNames={[]} />);
    expect(without).toContain("Current pay");
  });

  it("names the person's time zone, or the organization's when unset", () => {
    const own = renderToStaticMarkup(
      <ProfileDetails person={{ ...person, timeZone: "America/Lima" }} account={null} groupNames={[]} />,
    );
    expect(text(own)).toContain("Time zone America/Lima");
    const org = renderToStaticMarkup(
      <ProfileDetails person={person} account={null} groupNames={[]} orgTimeZone="Europe/Madrid" />,
    );
    expect(text(org)).toContain("Time zone Same as the organization (Europe/Madrid)");
  });
});

describe("Personal details: a manager completes someone's profile (07.21-12, D-22, PD-06)", () => {
  const view: HrProfileView = {
    personId: ID(100),
    displayName: "Blair Sample",
    fields: [
      { key: "legal_name", label: "Full legal name", kind: "text", required: true },
      { key: "address", label: "Address", kind: "textarea", required: true },
    ],
    values: { legal_name: "Blair Q. Sample" },
    state: "incomplete",
    missing: ["Address"],
    updatedAt: "2027-02-02T10:00:00.000Z",
    updatedVia: "manager",
    currentVersionId: ID(800),
    pending: null,
    canEdit: true,
    versions: [
      {
        id: ID(800),
        via: "manager",
        state: "confirmed",
        by: { userId: ID(900), agentId: null, label: "Alex Example" },
        createdAt: "2027-02-02T10:00:00.000Z",
      },
    ],
  };
  const html = renderToStaticMarkup(
    <PersonalDetailsView
      view={view}
      draft={{ ...view.values }}
      errors={[]}
      onChange={() => {}}
      onSave={() => {}}
      saving={false}
      onDecide={() => {}}
      deciding={false}
      timeZone="UTC"
    />,
  );

  it("is the profile form in manager mode: labelled fields, the status, one Save (44 px on phones)", () => {
    const t = text(html);
    expect(t).toContain("Personal details");
    expect(t).toContain("Blair Sample's profile");
    expect(t).toContain("The person sees every change and who made it.");
    expect(t).toContain("Missing: Address");
    expect(labelFor(html, "hr-profile-legal_name")).toContain("Full legal name");
    expect(html).toContain('value="Blair Q. Sample"');
    expect(html).toMatch(
      /data-testid="hr-profile-save"[^>]*class="[^"]*h-11|class="[^"]*h-11[^"]*"[^>]*data-testid="hr-profile-save"/,
    );
  });

  it("lists the history with who changed it and how, never a value", () => {
    const t = text(html);
    expect(t).toContain("Alex Example");
    expect(t).toContain("edited by an HR manager");
    const history = html.slice(html.indexOf("hr-profile-history"));
    expect(history).not.toContain("Blair Q. Sample");
  });

  it("says when the organization has no profile fields", () => {
    const empty = renderToStaticMarkup(
      <PersonalDetailsView
        view={{ ...view, fields: [], values: {}, state: "no_fields", missing: [], canEdit: false }}
        draft={{}}
        errors={[]}
        onChange={() => {}}
        onSave={() => {}}
        saving={false}
        onDecide={() => {}}
        deciding={false}
      />,
    );
    expect(text(empty)).toContain("Personal details");
    expect(text(empty)).toContain("Your organization has not set up profile fields yet.");
  });
});

describe("the Profile tab (07.21-12, D-28)", () => {
  it("shows the Onboarding box above the 07.19 record fields, which stay as they were", () => {
    const html = renderToStaticMarkup(
      <ProfileTabLayout
        onboarding={
          <InvitePanelView
            view={{
              personId: person.id,
              invitation: { state: "none", issue: null, invitedAt: null, expiresAt: null, link: null },
              linked: false,
              profile: { state: "not_started", missing: ["Full legal name"] },
              canInvite: true,
              mailerAvailable: false,
            }}
            onInvite={() => {}}
            onResend={() => {}}
            onEmail={() => {}}
            busy={null}
            error={null}
          />
        }
        details={<ProfileDetails person={person} account={null} groupNames={["LatAm"]} />}
      />,
    );
    const onboarding = html.indexOf('data-testid="hr-onboarding"');
    const details = html.indexOf('data-testid="hr-person-profile"');
    expect(onboarding).toBeGreaterThan(-1);
    expect(details).toBeGreaterThan(onboarding);
    const t = text(html);
    expect(t).toContain("Not invited");
    for (const term of [
      "Name",
      "Workspace account",
      "Status",
      "Current pay",
      "Start date",
      "Groups",
      "Notes",
    ]) {
      expect(t).toContain(term);
    }
  });
});
