import type { HrAbsence, HrAbsencePreview, HrAbsenceType, HrBalance, HrMyAbsences } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { absenceStatusText, absenceTypeLabel, leftAfterText, rangeLabel } from "@/lib/hr-time-format";
import { MyHrNavView } from "./my-hr-nav";
import { MyTimeOffView, type MyTimeOffViewProps } from "./my-time-off";
import {
  type AbsenceDraft,
  RequestTimeOffDialogView,
  type RequestTimeOffDialogViewProps,
} from "./request-time-off-dialog";

/**
 * 07.20-13 (D-28, D-29, D-33, D-41, PD-25): My time off renders only `GET /hr/absences/mine` and the dialog's summary
 * only `POST /hr/absences/preview`; the browser counts no day. Sample names only.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};

const TYPES: HrAbsenceType[] = [
  { key: "vacation", label: "Vacation", paid: "terms", builtIn: true, archivedAt: null },
  { key: "sick", label: "Sick leave", paid: true, builtIn: true, archivedAt: null },
  { key: "personal", label: "Personal", paid: true, builtIn: true, archivedAt: null },
];

const setBalance = (b: Partial<Extract<HrBalance, { set: true }>> = {}): HrBalance => ({
  typeKey: "vacation",
  year: 2031,
  set: true,
  entitlementHalves: 44,
  carryHalves: 0,
  approvedHalves: 0,
  requestedHalves: 4,
  remainingHalves: 44,
  afterRequestedHalves: 40,
  ...b,
});

const unsetBalance: HrBalance = {
  typeKey: "vacation",
  year: 2031,
  set: false,
  entitlementHalves: null,
  carryHalves: null,
  approvedHalves: 0,
  requestedHalves: 0,
  remainingHalves: null,
  afterRequestedHalves: null,
};

const absence = (a: Partial<HrAbsence> = {}): HrAbsence => ({
  id: ID(10),
  personId: ID(1),
  typeKey: "vacation",
  from: "2031-03-03",
  to: "2031-03-05",
  halfStart: false,
  halfEnd: false,
  note: "",
  status: "requested",
  via: "panel",
  tainted: false,
  requestedBy: { userId: ID(2), agentId: null, label: "Ana Ruiz" },
  decidedBy: null,
  decidedAt: null,
  workingHalves: 6,
  approvalId: ID(30),
  createdAt: "2031-02-20T10:00:00.000Z",
  ...a,
});

const mine = (m: Partial<HrMyAbsences> = {}): HrMyAbsences => ({
  year: 2031,
  types: TYPES,
  balances: [setBalance()],
  absences: [absence()],
  ...m,
});

const base: MyTimeOffViewProps = {
  data: mine(),
  selectedYear: null,
  onYear: noop,
  onRequest: noop,
  onCancel: noop,
  cancelling: null,
};

const render = (p: Partial<MyTimeOffViewProps> = {}) =>
  renderToStaticMarkup(<MyTimeOffView {...base} {...p} />);

describe("absence words", () => {
  it("writes ranges like the API's cards", () => {
    expect(rangeLabel("2031-03-03", "2031-03-05")).toBe("Mon 3 – Wed 5 Mar 2031");
    expect(rangeLabel("2031-03-03", "2031-03-03")).toBe("Mon 3 Mar 2031");
    expect(rangeLabel("2031-03-31", "2031-04-02")).toBe("Mon 31 Mar – Wed 2 Apr 2031");
    expect(rangeLabel("2031-12-31", "2032-01-02")).toBe("Wed 31 Dec 2031 – Fri 2 Jan 2032");
  });

  it("names statuses and types in words", () => {
    expect(absenceStatusText("requested")).toBe("Waiting for approval");
    expect(absenceStatusText("approved")).toBe("Approved");
    expect(absenceStatusText("rejected")).toBe("Not approved");
    expect(absenceStatusText("cancelled")).toBe("Cancelled");
    expect(absenceTypeLabel("sick", TYPES)).toBe("Sick leave");
    expect(absenceTypeLabel("unpaid", [])).toBe("Unpaid leave");
    expect(absenceTypeLabel("training", [])).toBe("training");
  });

  it("says what is left after a request without inventing a unit", () => {
    expect(leftAfterText(38)).toBe("19 left after this");
    expect(leftAfterText(1)).toBe("half a day left after this");
    expect(leftAfterText(-4)).toBe("2 days over your allowance after this");
  });
});

describe("MyHrNav", () => {
  it("has Pay · My time · My time off · Profile, the current one marked", () => {
    const m = renderToStaticMarkup(<MyHrNavView hasRecord pathname="/hr/me/time-off" />);
    expect(text(m)).toBe("Pay My time My time off Profile");
    expect(m).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/hr\/me\/time-off"[^>]*>My time off<\/a>/);
    expect(m.match(/aria-current="page"/g)?.length).toBe(1);
  });
});

describe("MyTimeOffView", () => {
  it("shows one balance card per type from the server's numbers", () => {
    const t = text(render());
    expect(t).toContain("Vacation · 22 days left · 2 days requested");
  });

  it("an unset allowance says so instead of a number; a type without a policy has no card", () => {
    const t = text(render({ data: mine({ balances: [unsetBalance] }) }));
    expect(t).toContain("Vacation · Not set — an HR manager will set your allowance");
    expect(t).not.toContain("Sick leave ·");
    expect(t).not.toMatch(/\d+ days left/);
  });

  it("lists the person's requests with status in words and Cancel request on a pending one", () => {
    const m = render();
    const t = text(m);
    expect(t).toContain("Mon 3 – Wed 5 Mar 2031 · Vacation · 3 working days · Waiting for approval");
    expect(m).toMatch(/<button[^>]*>[^<]*Cancel request/);
  });

  it("approved reads Approved and rejected Not approved, with nothing to cancel", () => {
    const t = text(
      render({
        data: mine({
          absences: [
            absence({ id: ID(11), status: "approved" }),
            absence({
              id: ID(12),
              from: "2031-04-07",
              to: "2031-04-07",
              workingHalves: 2,
              status: "rejected",
            }),
          ],
        }),
      }),
    );
    expect(t).toContain("Mon 3 – Wed 5 Mar 2031 · Vacation · 3 working days · Approved");
    expect(t).toContain("Mon 7 Apr 2031 · Vacation · 1 working day · Not approved");
    expect(t).not.toContain("Cancel request");
  });

  it("has Request time off as the primary action and an empty line without requests", () => {
    const m = render({ data: mine({ absences: [] }) });
    expect(m).toMatch(/data-testid="hr-time-off-request"/);
    expect(text(m)).toContain("Request time off");
    expect(text(m)).toContain("No time off in 2031 yet.");
  });

  it("every button is 44 px on phones and icons are hidden from screen readers", () => {
    const m = render();
    for (const b of m.match(/<button[^>]*>/g) ?? []) expect(b).toMatch(/h-11|size-11|min-h-11/);
    for (const svg of m.match(/<svg[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
  });
});

const draft = (d: Partial<AbsenceDraft> = {}): AbsenceDraft => ({
  typeKey: "vacation",
  from: "2031-03-03",
  to: "2031-03-05",
  halfStart: false,
  halfEnd: false,
  note: "",
  ...d,
});

const preview = (p: Partial<HrAbsencePreview> = {}): HrAbsencePreview => ({
  workingHalves: 6,
  balance: setBalance({ requestedHalves: 0, afterRequestedHalves: 44 }),
  after: setBalance({ requestedHalves: 6, afterRequestedHalves: 38 }),
  overlaps: [],
  ...p,
});

const dialogBase: RequestTimeOffDialogViewProps = {
  types: TYPES,
  draft: draft(),
  onDraft: noop,
  preview: preview(),
  previewLoading: false,
  previewError: null,
  saving: false,
  error: null,
  onSubmit: noop,
  onCancel: noop,
};

const dialog = (p: Partial<RequestTimeOffDialogViewProps> = {}) =>
  renderToStaticMarkup(<RequestTimeOffDialogView {...dialogBase} {...p} />);
const submit = (m: string) => m.match(/<button[^>]*data-testid="hr-time-off-submit"[^>]*>/)?.[0] ?? "";

describe("RequestTimeOffDialogView", () => {
  it("shows the server's summary: working days and what is left after this", () => {
    const m = dialog();
    expect(text(m)).toContain("3 working days · 19 left after this");
    expect(submit(m)).not.toMatch(/disabled=""/);
  });

  it("warns about the person's own time off on the same days and blocks Submit", () => {
    const m = dialog({
      preview: preview({
        overlaps: [
          {
            absenceId: ID(40),
            typeKey: "vacation",
            from: "2031-03-04",
            to: "2031-03-04",
            status: "approved",
          },
        ],
      }),
    });
    expect(text(m)).toContain("You already have time off on Tue 4 Mar.");
    expect(submit(m)).toMatch(/disabled=""/);
  });

  it("keeps Submit disabled while the preview loads or the range is invalid", () => {
    expect(submit(dialog({ previewLoading: true }))).toMatch(/disabled=""/);
    expect(submit(dialog({ draft: draft({ to: "2031-03-01" }), preview: null }))).toMatch(/disabled=""/);
    expect(submit(dialog({ draft: draft({ from: "" }), preview: null }))).toMatch(/disabled=""/);
    expect(
      submit(dialog({ draft: draft({ to: "2031-03-03", halfStart: true, halfEnd: true }), preview: null })),
    ).toMatch(/disabled=""/);
  });

  it("reads half days as Starts at midday / Ends at midday and lists the live types", () => {
    const t = text(dialog());
    expect(t).toContain("Starts at midday");
    expect(t).toContain("Ends at midday");
    const m = dialog();
    expect(m).toMatch(/<option[^>]*value="vacation"[^>]*>Vacation<\/option>/);
    expect(m).toMatch(/<option[^>]*value="sick"[^>]*>Sick leave<\/option>/);
  });

  it("says when the dates hold no working day, and an unset allowance in words", () => {
    expect(text(dialog({ preview: preview({ workingHalves: 0 }) }))).toContain(
      "Those dates have no working day for you.",
    );
    expect(text(dialog({ preview: preview({ balance: unsetBalance, after: unsetBalance }) }))).toContain(
      "3 working days · Your allowance is not set yet",
    );
  });

  it("shows the API's refusal in words and a note counter", () => {
    const m = dialog({ error: "You already have time off on some of those days." });
    expect(m).toMatch(/role="alert"[^>]*>You already have time off on some of those days\./);
    expect(text(m)).toContain("0/300");
  });

  it("every field and button is 44 px tall on phones", () => {
    const m = dialog();
    for (const b of m.match(/<button[^>]*>/g) ?? []) expect(b).toMatch(/h-11|size-11/);
    for (const i of m.match(/<(input|select)[^>]*type="(date|text)"[^>]*>|<select[^>]*>/g) ?? [])
      expect(i).toMatch(/h-11/);
  });
});
