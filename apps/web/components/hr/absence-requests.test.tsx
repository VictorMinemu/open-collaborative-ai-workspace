import type { HrAbsenceListItem, HrAbsenceType, HrBalance } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AbsenceDecisionView,
  AbsenceRequestsView,
  type AbsenceRequestsViewProps,
  NO_REQUESTS_LINE,
} from "./absence-requests";

/**
 * 07.20-13 (D-28, D-33, PD-27): the managers' time-off requests. Every number is the list's (`GET /hr/absences`):
 * the balance after approval and who else is away are the server's. Decisions go through the approvals route.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};

const TYPES: HrAbsenceType[] = [
  { key: "vacation", label: "Vacation", paid: "terms", builtIn: true, archivedAt: null },
];

const after: HrBalance = {
  typeKey: "vacation",
  year: 2031,
  set: true,
  entitlementHalves: 44,
  carryHalves: 0,
  approvedHalves: 6,
  requestedHalves: 0,
  remainingHalves: 38,
  afterRequestedHalves: 38,
};

const item = (i: Partial<HrAbsenceListItem> = {}): HrAbsenceListItem => ({
  id: ID(10),
  personId: ID(1),
  typeKey: "vacation",
  from: "2031-03-03",
  to: "2031-03-05",
  halfStart: false,
  halfEnd: false,
  note: "Family trip",
  status: "requested",
  via: "panel",
  tainted: false,
  requestedBy: { userId: ID(2), agentId: null, label: "Ana Ruiz" },
  decidedBy: null,
  decidedAt: null,
  workingHalves: 6,
  approvalId: ID(30),
  createdAt: "2031-02-20T10:00:00.000Z",
  displayName: "Ana Ruiz",
  balanceAfter: after,
  teamOverlap: [
    { personId: ID(3), displayName: "Ben Ortiz", from: "2031-03-04", to: "2031-03-04", status: "approved" },
  ],
  ...i,
});

const ready = (name: string) => (
  <AbsenceDecisionView name={name} state={{ kind: "ready", busy: false, error: null, onDecide: noop }} />
);

const base: AbsenceRequestsViewProps = {
  items: [item()],
  types: TYPES,
  focusId: null,
  decision: (i) => ready(i.displayName),
};

const render = (p: Partial<AbsenceRequestsViewProps> = {}) =>
  renderToStaticMarkup(<AbsenceRequestsView {...base} {...p} />);

describe("AbsenceRequestsView", () => {
  it("shows who, what, when, the working days, the balance after approval and who else is away", () => {
    const t = text(render());
    expect(t).toContain(
      "Ana Ruiz · Vacation · Mon 3 – Wed 5 Mar 2031 · 3 working days · Balance after: 19 days · Also away: 1",
    );
    expect(t).toContain("Ben Ortiz · Tue 4 Mar 2031 · Approved");
  });

  it("quotes the person's note as plain text", () => {
    const m = render({ items: [item({ note: "<b>Family</b> trip" })] });
    expect(m).toMatch(/<blockquote[^>]*>&lt;b&gt;Family&lt;\/b&gt; trip<\/blockquote>/);
  });

  it("has Approve (primary) and Reject buttons naming the person", () => {
    const m = render();
    expect(m).toMatch(/<button[^>]*aria-label="Approve time off for Ana Ruiz"[^>]*>/);
    expect(m).toMatch(/<button[^>]*aria-label="Reject time off for Ana Ruiz"[^>]*>/);
    const approve = m.match(/<button[^>]*aria-label="Approve[^>]*>/)?.[0] ?? "";
    expect(approve).toContain("bg-primary");
  });

  it("an unset allowance reads Not set after approval", () => {
    const unset: HrBalance = {
      typeKey: "vacation",
      year: 2031,
      set: false,
      entitlementHalves: null,
      carryHalves: null,
      approvedHalves: 6,
      requestedHalves: 0,
      remainingHalves: null,
      afterRequestedHalves: null,
    };
    expect(text(render({ items: [item({ balanceAfter: unset, teamOverlap: [] })] }))).toContain(
      "3 working days · Balance after: Not set · Also away: nobody",
    );
  });

  it("a request whose review is not open yet says so and offers no buttons", () => {
    const m = render({ items: [item({ approvalId: null })] });
    expect(text(m)).toContain("Preparing the review…");
    expect(m).not.toContain("Approve time off");
  });

  it("empty: one sentence and a link to the calendar below", () => {
    const m = render({ items: [] });
    expect(text(m)).toContain(NO_REQUESTS_LINE);
    expect(NO_REQUESTS_LINE).toBe("No time-off requests waiting.");
    expect(m).toMatch(/<a[^>]*href="#hr-team-calendar"[^>]*>/);
  });

  it("marks the request a card linked to", () => {
    const m = render({ focusId: ID(10) });
    expect(m).toMatch(/data-focused="true"/);
  });

  it("every button is 44 px on phones and icons are hidden from screen readers", () => {
    const m = render();
    for (const b of m.match(/<button[^>]*>/g) ?? []) expect(b).toMatch(/h-11/);
    for (const svg of m.match(/<svg[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
  });
});

describe("AbsenceDecisionView", () => {
  it("someone who cannot decide sees a sentence instead of buttons", () => {
    const m = renderToStaticMarkup(<AbsenceDecisionView name="Ana Ruiz" state={{ kind: "not_yours" }} />);
    expect(text(m)).toBe("Another HR manager decides this one.");
  });

  it("shows the API's refusal in words", () => {
    const m = renderToStaticMarkup(
      <AbsenceDecisionView
        name="Ana Ruiz"
        state={{ kind: "ready", busy: false, error: "This request was already decided.", onDecide: noop }}
      />,
    );
    expect(m).toMatch(/role="alert"[^>]*>This request was already decided\./);
  });
});
