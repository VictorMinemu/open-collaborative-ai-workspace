import type { HrGroup, HrManager, HrPayRoute, HrSettings } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GroupForm, groupBody } from "./group-dialog";
import { HrManagersView } from "./hr-managers-card";
import {
  calendarPatch,
  GroupsTable,
  HrAgentLine,
  PayCalendarForm,
  PayRoutesTable,
  SetupHrCard,
} from "./hr-settings";
import { draftOfRoute, RouteForm, routeBody, routePatch, showsFunding } from "./route-dialog";

/** 07.19 (D-04, D-29, D-32): Settings › set up HR with preset A and edit the pay run calendar. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const settings: HrSettings = {
  agentId: ID(1),
  timeZone: "Europe/Madrid",
  calcDay: 24,
  calcTime: "09:00",
  chaseDay: 29,
  chaseTime: "09:00",
  fxDeviationPercent: "5",
  managersConversationId: null,
  preset: "A",
  nextRunAt: "2026-12-24T08:00:00.000Z",
};

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

describe("SetupHrCard", () => {
  const html = renderToStaticMarkup(<SetupHrCard busy={false} error={null} onSetup={() => {}} />);

  it("explains what it does and offers preset A, checked", () => {
    const t = text(html);
    expect(t).toContain("Set up HR");
    expect(t).toContain("Creates the HR agent and the HR settings.");
    expect(t).toContain("Use preset A (LatAm via provider in USD, Spain direct in EUR, pay run on the 24th)");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
  });

  it("has exactly one button, the primary Set up HR", () => {
    const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)];
    expect(buttons).toHaveLength(1);
    expect(text(buttons[0]?.[1] ?? "")).toBe("Set up HR");
  });

  it("shows the API's refusal inline", () => {
    const refused = renderToStaticMarkup(
      <SetupHrCard busy={false} error="No model is allowed for bots." onSetup={() => {}} />,
    );
    expect(refused).toMatch(/role="alert"[^>]*>No model is allowed for bots\./);
  });
});

describe("HrAgentLine", () => {
  it("names the agent by handle and links to its bot page", () => {
    const html = renderToStaticMarkup(<HrAgentLine agentId={ID(1)} handle="hr" />);
    expect(text(html)).toContain("HR agent: @hr");
    expect(html).toContain(`href="/bots/${ID(1)}"`);
  });

  it("says when the agent was removed", () => {
    const html = renderToStaticMarkup(<HrAgentLine agentId={null} handle={null} />);
    expect(text(html)).toContain("HR agent: removed.");
  });
});

describe("PayCalendarForm (Agenda)", () => {
  const html = renderToStaticMarkup(
    <PayCalendarForm settings={settings} saving={false} error={null} onSave={async () => settings} />,
  );

  it("is titled Agenda and keeps its test id", () => {
    expect(html).toMatch(/data-testid="hr-calendar"/);
    expect(html).toMatch(/<h2 id="hr-calendar-heading"[^>]*>Agenda<\/h2>/);
  });

  it("labels every field", () => {
    expect(labelFor(html, "hr-calc-day")).toBe("Calculation day");
    expect(labelFor(html, "hr-calc-time")).toBe("Calculation time");
    expect(labelFor(html, "hr-time-zone")).toBe("Time zone");
    expect(labelFor(html, "hr-chase-day")).toBe("Chase day");
    expect(labelFor(html, "hr-chase-time")).toBe("Chase time");
    expect(labelFor(html, "hr-raise-lead-days")).toBe("Propose raises (days before the calc day)");
    expect(html).toMatch(/<input[^>]*id="hr-chase-time"[^>]*value="09:00"/);
    // 07.20 rows without raiseLeadDays show the API's default, 3.
    expect(html).toMatch(/<input[^>]*id="hr-raise-lead-days"[^>]*value="3"/);
    expect(html).toMatch(/<input[^>]*id="hr-raise-lead-days"[^>]*min="0"[^>]*max="27"/);
    expect(text(html)).toContain(
      "The agent reminds payers and intermediaries of anything not marked. Day 29–31 means the last day in short months.",
    );
    expect(html).toMatch(/<input[^>]*id="hr-calc-day"[^>]*value="24"/);
    expect(html).toMatch(/<input[^>]*id="hr-calc-time"[^>]*value="09:00"/);
    expect(html).toMatch(/<select[^>]*id="hr-time-zone"/);
    expect(html).toMatch(/<option value="Europe\/Madrid" selected="">/);
  });

  it("shows the next pay run in the organization's zone, read only", () => {
    expect(text(html)).toContain("Next pay run Thu 24 Dec 2026, 09:00");
  });

  it("has one Save button", () => {
    const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => text(m[1] ?? ""));
    expect(buttons).toEqual(["Save"]);
  });

  it("shows the API's message inline", () => {
    const refused = renderToStaticMarkup(
      <PayCalendarForm
        settings={settings}
        saving={false}
        error="calcDay: Too big: expected number to be <=28"
        onSave={async () => settings}
      />,
    );
    expect(refused).toMatch(/role="alert"[^>]*>calcDay: Too big: expected number to be &lt;=28/);
  });
});

describe("calendarPatch", () => {
  const draft = {
    calcDay: "24",
    calcTime: "09:00",
    timeZone: "Europe/Madrid",
    chaseDay: "29",
    chaseTime: "09:00",
    raiseLeadDays: "3",
  };

  it("sends only what changed", () => {
    expect(calendarPatch(settings, draft)).toBeNull();
    expect(calendarPatch(settings, { ...draft, calcDay: "25" })).toEqual({ calcDay: 25 });
    expect(calendarPatch(settings, { ...draft, timeZone: "UTC", calcTime: "10:30" })).toEqual({
      timeZone: "UTC",
      calcTime: "10:30",
    });
  });

  it("passes a bad day to the API as typed, so its message is the one shown", () => {
    expect(calendarPatch(settings, { ...draft, calcDay: "31" })).toEqual({ calcDay: 31 });
    expect(calendarPatch(settings, { ...draft, calcDay: "" })).toEqual({ calcDay: 0 });
  });

  it("sends the chase time and the raise lead days when they changed", () => {
    expect(calendarPatch(settings, { ...draft, chaseTime: "17:30" })).toEqual({ chaseTime: "17:30" });
    expect(calendarPatch(settings, { ...draft, raiseLeadDays: "5" })).toEqual({ raiseLeadDays: 5 });
    expect(calendarPatch({ ...settings, raiseLeadDays: 5 }, { ...draft, raiseLeadDays: "5" })).toBeNull();
    expect(calendarPatch(settings, { ...draft, raiseLeadDays: "40" })).toEqual({ raiseLeadDays: 40 });
  });
});

// ── Task 3: groups, pay routes and HR managers ──────────────────────────────────────────────────────────────────

const PAYER = ID(20);
const BROKER = ID(21);
const members = [
  { userId: PAYER, displayName: "Payer One" },
  { userId: BROKER, displayName: "Broker Two" },
];
const nameOf = (id: string | null) => members.find((m) => m.userId === id)?.displayName ?? null;

const route = (p: Partial<HrPayRoute>): HrPayRoute => ({
  id: ID(30),
  name: "Provider",
  kind: "via_intermediary",
  payerUserId: PAYER,
  intermediaryUserId: BROKER,
  payCurrency: "USD",
  fundingCurrency: "EUR",
  fxSource: "airwallex",
  commissionPercent: "0.5",
  commissionFixedMinor: 0,
  payByDay: 28,
  archivedAt: null,
  ...p,
});

const routes: HrPayRoute[] = [
  route({}),
  route({
    id: ID(31),
    name: "Spain direct",
    kind: "direct",
    payerUserId: null,
    intermediaryUserId: null,
    payCurrency: "EUR",
    fundingCurrency: null,
    fxSource: null,
    commissionPercent: "0",
  }),
];

const latam: HrGroup = {
  id: ID(40),
  name: "LatAm",
  defaultRouteId: ID(30),
  timePolicy: "monitor",
  currency: "USD",
  ladder: [
    { name: "Trial", requiresApproval: false },
    { name: "Expert", requiresApproval: true },
  ],
  archivedAt: null,
};
const spain: HrGroup = {
  id: ID(41),
  name: "Spain",
  defaultRouteId: null,
  timePolicy: "deduct",
  currency: "EUR",
  ladder: [],
  archivedAt: null,
};

const headers = (html: string) =>
  [...(html.match(/<thead[\s\S]*?<\/thead>/)?.[0] ?? "").matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) =>
    text(m[1] ?? ""),
  );

const buttonTexts = (html: string) =>
  [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => text(m[1] ?? ""));

describe("PayRoutesTable", () => {
  const html = renderToStaticMarkup(
    <PayRoutesTable routes={routes} memberName={nameOf} onAdd={() => {}} onEdit={() => {}} />,
  );

  it("is a plain captioned table with the route columns", () => {
    expect(html).toMatch(/<table[\s\S]*<caption class="sr-only">/);
    expect(headers(html)).toEqual([
      "Name",
      "Kind",
      "Payer",
      "Intermediary",
      "Pays in",
      "Funds in",
      "FX",
      "Commission",
      "Pay by",
      "Actions",
    ]);
  });

  it("writes each route in plain words", () => {
    const t = text(html.match(/<table[\s\S]*?<\/table>/)?.[0] ?? "");
    expect(t).toContain("Provider Via intermediary Payer One Broker Two USD EUR Airwallex 0.5 % Day 28 Edit");
    expect(t).toContain("Spain direct Direct — — EUR — — — Day 28 Edit");
  });

  it("offers Add route and an Edit button per row, and stacks on phones", () => {
    const buttons = buttonTexts(html);
    expect(buttons.filter((b) => b === "Add route")).toHaveLength(1);
    expect(buttons.filter((b) => b.startsWith("Edit"))).toHaveLength(4); // table rows + stacked rows
    expect(html).toMatch(/<ul[^>]*class="[^"]*sm:hidden[^"]*"[^>]*data-testid="hr-routes-stacked"/);
  });
});

describe("GroupsTable", () => {
  const html = renderToStaticMarkup(
    <GroupsTable groups={[latam, spain]} routes={routes} onAdd={() => {}} onEdit={() => {}} />,
  );

  it("has the group columns and plain labels", () => {
    expect(headers(html)).toEqual(["Name", "Default route", "Time policy", "Currency", "Levels", "Actions"]);
    const t = text(html.match(/<table[\s\S]*?<\/table>/)?.[0] ?? "");
    expect(t).toContain("LatAm Provider Monitor only USD Trial → Expert (needs approval) Edit");
    expect(t).toContain("Spain — Deduct missed days EUR — Edit");
  });

  it("offers Add group and stacks on phones", () => {
    expect(buttonTexts(html)).toContain("Add group");
    expect(html).toContain('data-testid="hr-groups-stacked"');
  });
});

describe("RouteForm", () => {
  const ids = (html: string) =>
    [...html.matchAll(/<(?:input|select)[^>]*id="(hr-route-[a-z-]+)"/g)].map((m) => m[1]);
  const render = (r?: HrPayRoute, error: string | null = null) =>
    renderToStaticMarkup(
      <RouteForm route={r} members={members} saving={false} error={error} onSubmit={() => {}} />,
    );

  it("a new direct route hides funding currency, FX and commission", () => {
    const html = render();
    expect(ids(html)).toEqual([
      "hr-route-name",
      "hr-route-kind",
      "hr-route-payer",
      "hr-route-pay-currency",
      "hr-route-other-currency",
      "hr-route-pay-by",
      "hr-route-chase-day",
    ]);
    expect(labelFor(html, "hr-route-payer")).toBe("Payer");
  });

  it("a via-intermediary route shows intermediary, funding currency, FX and commission", () => {
    const html = render(route({}));
    expect(ids(html)).toEqual([
      "hr-route-name",
      "hr-route-kind",
      "hr-route-payer",
      "hr-route-intermediary",
      "hr-route-pay-currency",
      "hr-route-funding-currency",
      "hr-route-fx",
      "hr-route-commission-percent",
      "hr-route-commission-fixed",
      "hr-route-pay-by",
      "hr-route-chase-day",
    ]);
    expect(labelFor(html, "hr-route-funding-currency")).toBe("Funds in");
    // The kind never changes after creation.
    expect(html.match(/<select[^>]*id="hr-route-kind"[^>]*>/)?.[0]).toContain('disabled=""');
  });

  it("has an optional chase day that falls back to the organization's", () => {
    const html = render();
    expect(labelFor(html, "hr-route-chase-day")).toBe("Chase day (optional)");
    expect(text(html)).toContain("Leave empty to use the organization's chase day.");
    expect(html).toMatch(/<input[^>]*id="hr-route-chase-day"[^>]*value=""/);
    expect(render(route({ chaseDay: 15 }))).toMatch(/<input[^>]*id="hr-route-chase-day"[^>]*value="15"/);
  });

  it("routePatch sends the chase day only when it changed, empty as null", () => {
    const r = route({});
    const built = routeBody({ ...draftOfRoute(r), chaseDay: "" });
    if (!built.ok) throw new Error("draft");
    expect(routePatch(r, built.body, false)).toBeNull();
    const set = routeBody({ ...draftOfRoute(r), chaseDay: "20" });
    if (!set.ok) throw new Error("draft");
    expect(routePatch(r, set.body, false)).toEqual({ chaseDay: 20 });
    const cleared = routeBody({ ...draftOfRoute(route({ chaseDay: 20 })), chaseDay: "" });
    if (!cleared.ok) throw new Error("draft");
    expect(routePatch(route({ chaseDay: 20 }), cleared.body, false)).toEqual({ chaseDay: null });
  });

  it("picks the payer from members", () => {
    expect(render(route({}))).toContain(`<option value="${PAYER}" selected="">Payer One</option>`);
  });

  it("shows the API's 400 message inline", () => {
    const html = render(undefined, "a funding currency other than the pay currency needs an FX source");
    expect(html).toMatch(
      /role="alert"[^>]*>a funding currency other than the pay currency needs an FX source/,
    );
  });

  it("showsFunding: via intermediary, or a direct route funded in another currency; never by invoice", () => {
    expect(showsFunding({ kind: "via_intermediary", otherCurrency: false })).toBe(true);
    expect(showsFunding({ kind: "direct", otherCurrency: false })).toBe(false);
    expect(showsFunding({ kind: "direct", otherCurrency: true })).toBe(true);
    expect(showsFunding({ kind: "invoice", otherCurrency: true })).toBe(false);
  });

  it("routeBody drops hidden fields and parses the fixed commission in the funding currency", () => {
    const base = {
      name: " Provider ",
      kind: "via_intermediary" as const,
      payerUserId: PAYER,
      intermediaryUserId: BROKER,
      payCurrency: "USD" as const,
      fundingCurrency: "EUR" as const,
      fxSource: "airwallex" as const,
      commissionPercent: "0.5",
      commissionFixed: "2.50",
      payByDay: "28",
      chaseDay: "",
      otherCurrency: false,
    };
    expect(routeBody(base)).toEqual({
      ok: true,
      body: {
        name: "Provider",
        kind: "via_intermediary",
        payerUserId: PAYER,
        intermediaryUserId: BROKER,
        payCurrency: "USD",
        fundingCurrency: "EUR",
        fxSource: "airwallex",
        commissionPercent: "0.5",
        commissionFixedMinor: 250,
        payByDay: 28,
        chaseDay: null,
      },
    });
    expect(routeBody({ ...base, chaseDay: " 15 " })).toMatchObject({ ok: true, body: { chaseDay: 15 } });
    expect(routeBody({ ...base, kind: "direct" })).toMatchObject({
      ok: true,
      body: {
        intermediaryUserId: null,
        fundingCurrency: null,
        fxSource: null,
        commissionPercent: "0",
        commissionFixedMinor: 0,
      },
    });
    expect(routeBody({ ...base, commissionFixed: "2.505" })).toEqual({
      ok: false,
      error: "Fixed commission must be an amount like 2.50 EUR.",
    });
  });
});

describe("GroupForm", () => {
  const render = (g?: HrGroup) =>
    renderToStaticMarkup(
      <GroupForm group={g} routes={routes} saving={false} error={null} onSubmit={() => {}} />,
    );

  it("labels its fields and edits the ladder", () => {
    const html = render(latam);
    expect(labelFor(html, "hr-group-name")).toBe("Name");
    expect(labelFor(html, "hr-group-route")).toBe("Default route");
    expect(labelFor(html, "hr-group-policy")).toBe("Time policy");
    expect(labelFor(html, "hr-group-currency")).toBe("Currency");
    expect(text(html)).toContain("Needs approval");
    expect(html.match(/data-testid="hr-ladder-level"/g)).toHaveLength(2);
    expect(buttonTexts(html)).toContain("Add level");
  });

  it("stops adding levels at 10", () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ name: `L${i}`, requiresApproval: false }));
    const html = render({ ...spain, ladder: ten });
    const add = [...html.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].find(
      (m) => text(m[0]) === "Add level",
    );
    expect(add?.[0]).toContain('disabled=""');
  });

  it("groupBody trims names and drops empty levels", () => {
    expect(
      groupBody({
        name: " LatAm ",
        defaultRouteId: ID(30),
        timePolicy: "monitor",
        currency: "USD",
        ladder: [
          { name: " Trial ", requiresApproval: false },
          { name: "  ", requiresApproval: false },
        ],
      }),
    ).toEqual({
      name: "LatAm",
      defaultRouteId: ID(30),
      timePolicy: "monitor",
      currency: "USD",
      ladder: [{ name: "Trial", requiresApproval: false }],
    });
  });
});

describe("HrManagersView", () => {
  const managers: HrManager[] = [
    { userId: ID(50), displayName: "Admin Person", via: "role", removable: false },
    { userId: ID(51), displayName: "Added Person", via: "rule", removable: true },
  ];
  const candidates = [{ userId: ID(52), displayName: "Someone Else" }];
  const render = (canManage: boolean) =>
    renderToStaticMarkup(
      <HrManagersView
        managers={managers}
        candidates={candidates}
        canManage={canManage}
        busy={false}
        error={null}
        onAdd={() => {}}
        onRemove={() => {}}
      />,
    );

  it("lists each manager as Admin or Added", () => {
    const t = text(render(false));
    expect(t).toContain("Admin Person Admin");
    expect(t).toContain("Added Person Added");
  });

  it("without rule.manage: no buttons and the plain sentence", () => {
    const html = render(false);
    expect(html).not.toContain("<button");
    expect(text(html)).toContain("Only admins can change HR managers.");
  });

  it("with rule.manage: Add manager from members and Remove on added rows only", () => {
    const html = render(true);
    expect(labelFor(html, "hr-manager-pick")).toBe("Add manager");
    expect(html).toContain(`<option value="${ID(52)}">Someone Else</option>`);
    expect(buttonTexts(html).filter((b) => b.startsWith("Remove"))).toEqual(["Remove Added Person"]);
    expect(text(html)).not.toContain("Only admins can change HR managers.");
  });
});
