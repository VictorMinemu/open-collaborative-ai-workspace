import type { HrDaySummary } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CorrectDialogView,
  type CorrectDialogViewProps,
  type CorrectionDraft,
  correctionBody,
  initialDraft,
  REASON_MAX,
} from "./correct-dialog";
import { TID } from "./time-fixtures";

/** 07.20-11 (D-04, D-21, D-42): the dialog sends events and a reason, never a duration. */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();

const openDay: HrDaySummary = {
  state: "open",
  firstIn: "09:02",
  lastOut: null,
  workedMinutes: 0,
  breakMinutes: 0,
  events: [{ id: TID(101), kind: "clock_in", time: "09:02", nextDay: false }],
};

const typed = (draft: CorrectionDraft): CorrectionDraft => ({
  ...draft,
  adds: draft.adds.map((a) => (a.kind === "clock_out" ? { ...a, time: "18:00" } : a)),
});

const noop = () => {};
const base = (p: Partial<CorrectDialogViewProps> = {}): CorrectDialogViewProps => ({
  date: "2026-11-30",
  mode: "own",
  personName: "Ana Ruiz",
  events: openDay.events,
  needsManager: false,
  draft: typed(initialDraft(openDay)),
  onDraft: noop,
  saving: false,
  error: null,
  onSubmit: noop,
  onCancel: noop,
  ...p,
});

const render = (p: Partial<CorrectDialogViewProps> = {}) =>
  renderToStaticMarkup(<CorrectDialogView {...base(p)} />);

const submit = (m: string) => /<button[^>]*type="submit"[^>]*>/.exec(m)?.[0] ?? "";

describe("correction drafts", () => {
  it("an open day starts with an empty clock-out to add", () => {
    expect(initialDraft(openDay).adds.map((a) => [a.kind, a.time])).toEqual([["clock_out", ""]]);
    expect(initialDraft({ ...openDay, state: "empty", events: [] }).adds.map((a) => a.kind)).toEqual([
      "clock_in",
      "clock_out",
    ]);
    expect(initialDraft({ ...openDay, state: "closed" }).adds).toEqual([]);
  });

  it("sends the added clock-out and the reason, nothing computed", () => {
    const draft = { ...typed(initialDraft(openDay)), reason: "  Forgot to clock out " };
    expect(correctionBody("2026-11-30", openDay.events, draft)).toEqual({
      date: "2026-11-30",
      add: [{ kind: "clock_out", time: "18:00" }],
      voidIds: [],
      reason: "Forgot to clock out",
    });
  });

  it("a changed time voids the old tap and adds the new one; a removed tap is only voided", () => {
    const events = [
      { id: TID(1), kind: "clock_in" as const, time: "09:20", nextDay: false },
      { id: TID(2), kind: "clock_out" as const, time: "18:00", nextDay: false },
    ];
    const draft: CorrectionDraft = {
      edits: [
        { id: TID(1), action: "change", time: "08:55" },
        { id: TID(2), action: "remove", time: "" },
      ],
      adds: [{ key: "a", kind: "clock_out", time: "01:10", nextDay: true }],
      reason: "Night shift",
    };
    expect(correctionBody("2026-11-30", events, draft, TID(9))).toEqual({
      personId: TID(9),
      date: "2026-11-30",
      add: [
        { kind: "clock_in", time: "08:55" },
        { kind: "clock_out", time: "01:10", nextDay: true },
      ],
      voidIds: [TID(1), TID(2)],
      reason: "Night shift",
    });
  });

  it("a changed break start keeps its break type (07.20 LO-04)", () => {
    const events = [
      { id: TID(1), kind: "clock_in" as const, time: "09:00", nextDay: false },
      { id: TID(2), kind: "break_start" as const, time: "13:00", nextDay: false, breakType: "Meal" },
      { id: TID(3), kind: "break_end" as const, time: "14:00", nextDay: false },
    ];
    const draft: CorrectionDraft = {
      edits: [{ id: TID(2), action: "change", time: "13:15" }],
      adds: [],
      reason: "Lunch started later",
    };
    expect(correctionBody("2026-11-30", events, draft).add).toEqual([
      { kind: "break_start", time: "13:15", breakType: "Meal" },
    ]);
  });

  it("skips empty rows and unchanged times", () => {
    const draft: CorrectionDraft = {
      edits: [{ id: TID(101), action: "change", time: "09:02" }],
      adds: [{ key: "a", kind: "clock_out", time: "", nextDay: false }],
      reason: "x",
    };
    const body = correctionBody("2026-11-30", openDay.events, draft);
    expect(body.add).toEqual([]);
    expect(body.voidIds).toEqual([]);
  });
});

describe("CorrectDialogView", () => {
  it("shows the punches, an Add clock-out time field and the live before → after line", () => {
    const m = render();
    const t = text(m);
    expect(t).toContain("09:02");
    expect(t).toContain("In");
    expect(m).toMatch(/<label[^>]*for="([^"]+)"[^>]*>Add clock-out<\/label>/);
    const id = /<label[^>]*for="([^"]+)"[^>]*>Add clock-out/.exec(m)?.[1];
    expect(m).toMatch(
      new RegExp(`<input[^>]*type="time"[^>]*id="${id}"|<input[^>]*id="${id}"[^>]*type="time"`),
    );
    expect(m).toContain('value="18:00"');
    expect(t).toContain("Out: none → 18:00");
  });

  it("asks Why? and keeps Submit disabled until there is a reason", () => {
    const m = render();
    expect(m).toMatch(/<label[^>]*for="([^"]+)"[^>]*>Why\?<\/label>/);
    expect(m).toMatch(/<textarea[^>]*required=""/);
    expect(m).toContain(`maxLength="${REASON_MAX}"`);
    expect(submit(m)).toMatch(/disabled=""/);
    const ready = render({ draft: { ...typed(initialDraft(openDay)), reason: "Forgot" } });
    expect(submit(ready)).not.toMatch(/disabled=""/);
    expect(text(ready)).toContain(`6/${REASON_MAX}`);
  });

  it("says nothing changed and stays disabled when no time was typed", () => {
    const m = render({ draft: { ...initialDraft(openDay), reason: "Forgot" } });
    expect(text(m)).toContain("Nothing changes yet");
    expect(submit(m)).toMatch(/disabled=""/);
  });

  it("on a pay-relevant day, says a manager reviews it before it counts", () => {
    expect(text(render({ needsManager: true }))).toContain(
      "An HR manager will review this before it counts.",
    );
    expect(text(render())).toContain("This applies as soon as you send it.");
  });

  it("in manager mode, says it applies now and the person is told", () => {
    expect(text(render({ mode: "manager" }))).toContain("This applies now and Ana Ruiz will be told.");
  });

  it("shows the API's refusal in words", () => {
    const m = render({ error: "One of the times is still in the future. Use a time that has passed." });
    expect(m).toMatch(/role="alert"[^>]*>One of the times is still in the future/);
  });

  it("every field and button is 44 px tall on phones", () => {
    const m = render();
    for (const tag of m.match(/<(button|input)[^>]*>/g) ?? []) {
      if (/type="checkbox"|type="hidden"/.test(tag)) continue;
      expect(tag).toMatch(/h-11|min-h-11|size-11/);
    }
  });
});
