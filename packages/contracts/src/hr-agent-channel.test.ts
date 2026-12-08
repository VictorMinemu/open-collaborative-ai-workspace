import { describe, expect, it } from "vitest";
import {
  HR_PERSONAL_DM_SENTENCE,
  HR_TOOL_LIMITS,
  HR_TOOL_NAMES,
  HR_TOOL_SENTENCES,
  HrAbsencesBody,
  HrAskBody,
  HrCalcBody,
  HrConvertBody,
  HrFxRateBody,
  HrHistoryBody,
  HrMeBody,
  HrMonthBody,
  HrPeopleBody,
  HrPersonBody,
  HrProfileBody,
  HrProposeBody,
  HrSimulateBody,
  HrTimeBody,
  HrTimeProposal,
  HrToolAnswer,
  HrToolBody,
  HrToolRefusal,
} from "./index";

const EVENT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01";
const AGENT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a02";
const PERSON = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a03";
const GROUP = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a04";
const APPROVAL = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a05";
const base = { eventId: EVENT, agentId: AGENT };

/** One valid body per tool (the smallest and a full one). */
const VALID: Record<(typeof HR_TOOL_NAMES)[number], unknown[]> = {
  ocw_hr_me: [base],
  ocw_hr_people: [base, { ...base, query: "ana", groupId: GROUP, status: "active" }],
  ocw_hr_person: [{ ...base, personId: PERSON }],
  ocw_hr_month: [base, { ...base, period: "2031-01" }],
  ocw_hr_history: [base, { ...base, personId: PERSON, months: 12 }],
  ocw_hr_calc: [
    { ...base, personId: PERSON },
    { ...base, personId: PERSON, period: "2031-01" },
  ],
  ocw_hr_simulate: [
    { ...base, personId: PERSON },
    {
      ...base,
      personId: PERSON,
      period: "2031-02",
      terms: { basis: "daily", amount: "70.00", currency: "EUR", effectiveFrom: "2031-02-01" },
      inputs: { days: "22", hours: "7.5", units: "12", missedDays: "2" },
    },
  ],
  ocw_hr_convert: [
    { ...base, amount: "1240.00", from: "USD", to: "EUR" },
    { ...base, amount: "1180", from: "USD", to: "EUR", period: "2031-01" },
  ],
  ocw_hr_fx_rate: [
    { ...base, from: "EUR", to: "USD" },
    { ...base, from: "EUR", to: "USD", refresh: true },
  ],
  ocw_hr_propose: [
    { ...base, change: { kind: "terms.add", personId: PERSON } },
    { ...base, change: { kind: "inputs.set", nested: { days: [] } }, note: "From the invoice" },
  ],
  ocw_hr_ask: [{ ...base, personId: PERSON, question: "How many days did you work in January?" }],
  ocw_hr_time: [
    base,
    { ...base, date: "2031-03-04" },
    { ...base, weekOf: "2031-03-04", personId: PERSON },
    { ...base, period: "2031-03" },
  ],
  ocw_hr_absences: [base, { ...base, year: 2027 }, { ...base, personId: PERSON, year: 2031 }],
  ocw_hr_profile: [
    base,
    { ...base, personId: PERSON },
    { ...base, propose: { legal_name: "Lina Sol" } },
    { ...base, personId: PERSON, propose: { legal_name: "Lina Sol", country: "ES" } },
  ],
};

describe("07.19 HR agent channel: bodies, answers and refusals (D-30, D-36, PD-18, PD-19)", () => {
  it("names one body per tool, in HR_TOOL_NAMES order", () => {
    expect(Object.keys(HrToolBody)).toEqual([...HR_TOOL_NAMES]);
    expect(HrToolBody.ocw_hr_me).toBe(HrMeBody);
    expect(HrToolBody.ocw_hr_people).toBe(HrPeopleBody);
    expect(HrToolBody.ocw_hr_person).toBe(HrPersonBody);
    expect(HrToolBody.ocw_hr_month).toBe(HrMonthBody);
    expect(HrToolBody.ocw_hr_history).toBe(HrHistoryBody);
    expect(HrToolBody.ocw_hr_calc).toBe(HrCalcBody);
    expect(HrToolBody.ocw_hr_simulate).toBe(HrSimulateBody);
    expect(HrToolBody.ocw_hr_convert).toBe(HrConvertBody);
    expect(HrToolBody.ocw_hr_fx_rate).toBe(HrFxRateBody);
    expect(HrToolBody.ocw_hr_propose).toBe(HrProposeBody);
    expect(HrToolBody.ocw_hr_ask).toBe(HrAskBody);
    expect(HrToolBody.ocw_hr_time).toBe(HrTimeBody);
    expect(HrToolBody.ocw_hr_absences).toBe(HrAbsencesBody);
    expect(HrToolBody.ocw_hr_profile).toBe(HrProfileBody);
  });

  it("pins the limits", () => {
    expect(HR_TOOL_LIMITS).toEqual({
      callsPerTurn: 16,
      askPerTurn: 2,
      questionMaxChars: 500,
      noteMaxChars: 500,
      textMaxChars: 4000,
      changeMaxBytes: 8192,
    });
  });

  it("accepts every tool's valid bodies", () => {
    for (const name of HR_TOOL_NAMES) {
      for (const body of VALID[name]) {
        const r = HrToolBody[name].safeParse(body);
        expect(r.success, `${name} ${JSON.stringify(body)}`).toBe(true);
      }
    }
  });

  it("every body requires eventId and agentId and refuses unknown keys", () => {
    for (const name of HR_TOOL_NAMES) {
      const body = VALID[name][0] as Record<string, unknown>;
      const { eventId: _e, ...noEvent } = body;
      const { agentId: _a, ...noAgent } = body;
      expect(HrToolBody[name].safeParse(noEvent).success, `${name} without eventId`).toBe(false);
      expect(HrToolBody[name].safeParse(noAgent).success, `${name} without agentId`).toBe(false);
      expect(HrToolBody[name].safeParse({ ...body, userId: PERSON }).success, `${name} extra key`).toBe(
        false,
      );
    }
  });

  it("bounds the model-written arguments", () => {
    expect(HrPeopleBody.safeParse({ ...base, query: "a".repeat(80) }).success).toBe(true);
    expect(HrPeopleBody.safeParse({ ...base, query: "a".repeat(81) }).success).toBe(false);
    expect(HrPeopleBody.safeParse({ ...base, status: "fired" }).success).toBe(false);
    expect(HrPersonBody.safeParse({ ...base, personId: "ana" }).success).toBe(false);
    expect(HrMonthBody.safeParse({ ...base, period: "2031-13" }).success).toBe(false);
    expect(HrHistoryBody.safeParse({ ...base, months: 0 }).success).toBe(false);
    expect(HrHistoryBody.safeParse({ ...base, months: 13 }).success).toBe(false);
    expect(HrHistoryBody.safeParse({ ...base, months: 1.5 }).success).toBe(false);
    const sim = { ...base, personId: PERSON };
    expect(
      HrSimulateBody.safeParse({ ...sim, terms: { basis: "monthly", amount: "-5", currency: "USD" } })
        .success,
    ).toBe(false);
    expect(
      HrSimulateBody.safeParse({ ...sim, terms: { basis: "monthly", amount: "5", currency: "XXX" } }).success,
    ).toBe(false);
    expect(
      HrSimulateBody.safeParse({
        ...sim,
        terms: { basis: "monthly", amount: "5", currency: "USD", extra: 1 },
      }).success,
    ).toBe(false);
    expect(HrSimulateBody.safeParse({ ...sim, inputs: { days: "1e3" } }).success).toBe(false);
    expect(HrSimulateBody.safeParse({ ...sim, inputs: { overtime: "1" } }).success).toBe(false);
    expect(HrConvertBody.safeParse({ ...base, amount: "1,240.00", from: "USD", to: "EUR" }).success).toBe(
      false,
    );
    expect(HrFxRateBody.safeParse({ ...base, from: "EUR", to: "USD", refresh: "yes" }).success).toBe(false);
    expect(HrAskBody.safeParse({ ...base, personId: PERSON, question: "" }).success).toBe(false);
    expect(HrAskBody.safeParse({ ...base, personId: PERSON, question: "q".repeat(500) }).success).toBe(true);
    expect(HrAskBody.safeParse({ ...base, personId: PERSON, question: "q".repeat(501) }).success).toBe(false);
  });

  it("07.20 (D-32): time takes at most one of date, weekOf and period; absences a bounded year", () => {
    expect(HrTimeBody.safeParse({ ...base, date: "2031-03-04", period: "2031-03" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, date: "2031-03-04", weekOf: "2031-03-04" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, weekOf: "2031-03-04", period: "2031-03" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, date: "2031-02-30" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, weekOf: "2031-W10" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, period: "2031-13" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, personId: "ana" }).success).toBe(false);
    expect(HrTimeBody.safeParse({ ...base, month: "2031-03" }).success).toBe(false);
    expect(HrAbsencesBody.safeParse({ ...base, year: 1999 }).success).toBe(false);
    expect(HrAbsencesBody.safeParse({ ...base, year: 2101 }).success).toBe(false);
    expect(HrAbsencesBody.safeParse({ ...base, year: 2027.5 }).success).toBe(false);
    expect(HrAbsencesBody.safeParse({ ...base, year: "2027" }).success).toBe(false);
    expect(HrAbsencesBody.safeParse({ ...base, personId: "ana" }).success).toBe(false);
    expect(HrAbsencesBody.safeParse({ ...base, typeKey: "vacation" }).success).toBe(false);
  });

  it("07.21 (D-22, D-27): profile reads (own or a named person) or proposes bounded values by field key", () => {
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field_${i}`, "x"]));
    expect(HrProfileBody.safeParse({ ...base, propose: twenty }).success).toBe(true);
    const twentyOne = { ...twenty, field_20: "x" };
    expect(HrProfileBody.safeParse({ ...base, propose: twentyOne }).success).toBe(false);
    expect(HrProfileBody.safeParse({ ...base, propose: { "Legal Name": "Lina Sol" } }).success).toBe(false);
    expect(HrProfileBody.safeParse({ ...base, propose: { legal_name: "x".repeat(1000) } }).success).toBe(
      true,
    );
    expect(HrProfileBody.safeParse({ ...base, propose: { legal_name: "x".repeat(1001) } }).success).toBe(
      false,
    );
    expect(HrProfileBody.safeParse({ ...base, propose: { legal_name: 7 } }).success).toBe(false);
    expect(HrProfileBody.safeParse({ ...base, propose: "Lina Sol" }).success).toBe(false);
    expect(HrProfileBody.safeParse({ ...base, personId: "lina" }).success).toBe(false);
    expect(HrProfileBody.safeParse({ ...base, values: { legal_name: "Lina Sol" } }).success).toBe(false);
  });

  it("propose carries a bounded opaque change with a string kind (PD-18)", () => {
    expect(HrProposeBody.safeParse({ ...base, change: { personId: PERSON } }).success).toBe(false);
    expect(HrProposeBody.safeParse({ ...base, change: { kind: 7 } }).success).toBe(false);
    expect(HrProposeBody.safeParse({ ...base, change: { kind: "" } }).success).toBe(false);
    expect(HrProposeBody.safeParse({ ...base, change: [] }).success).toBe(false);
    expect(HrProposeBody.safeParse({ ...base, change: "terms.add" }).success).toBe(false);
    expect(HrProposeBody.safeParse({ ...base, change: { kind: "x" }, note: "n".repeat(501) }).success).toBe(
      false,
    );
    const fits = { kind: "inputs.set", pad: "p".repeat(8192 - 32) };
    expect(new TextEncoder().encode(JSON.stringify(fits)).length).toBeLessThanOrEqual(8192);
    expect(HrProposeBody.safeParse({ ...base, change: fits }).success).toBe(true);
    const nineKb = { kind: "inputs.set", pad: "p".repeat(9 * 1024) };
    expect(HrProposeBody.safeParse({ ...base, change: nineKb }).success).toBe(false);
    // Bytes, not characters: 3000 three-byte characters are 9000 bytes.
    expect(HrProposeBody.safeParse({ ...base, change: { kind: "x", note: "€".repeat(3000) } }).success).toBe(
      false,
    );
  });

  it("answers are server text or a fixed refusal", () => {
    const ok = { ok: true, text: "1,240.00 USD monthly", personal: false };
    expect(HrToolAnswer.parse(ok)).toEqual(ok);
    const proposed = { ok: true, text: "Proposed.", personal: true, approvalId: APPROVAL };
    expect(HrToolAnswer.parse(proposed)).toEqual(proposed);
    const refused = { ok: false, code: "personal_dm_only", sentence: HR_PERSONAL_DM_SENTENCE };
    expect(HrToolAnswer.parse(refused)).toEqual(refused);
    expect(HrToolAnswer.safeParse({ ...ok, text: "x".repeat(4000) }).success).toBe(true);
    expect(HrToolAnswer.safeParse({ ...ok, text: "x".repeat(4001) }).success).toBe(false);
    expect(HrToolAnswer.safeParse({ ok: true, text: "x" }).success).toBe(false);
    expect(HrToolAnswer.safeParse({ ...ok, approvalId: "a1" }).success).toBe(false);
    expect(HrToolAnswer.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(false);
  });

  it("has one fixed, bounded sentence per refusal; personal_dm_only is the D-36 sentence", () => {
    expect([...HrToolRefusal.options]).toEqual([
      "unknown_turn",
      "not_in_turn",
      "not_hr_agent",
      "not_set_up",
      "not_found",
      "manager_only",
      "personal_dm_only",
      "no_terms",
      "fx_unavailable",
      "tainted",
      "limit_reached",
      "invalid",
      "no_account",
      "month_closed",
      "correction_invalid",
      "future_time",
      "absence_overlap",
      "not_pending",
      "profile_invalid",
      "profile_no_fields",
    ]);
    expect(Object.keys(HR_TOOL_SENTENCES).sort()).toEqual([...HrToolRefusal.options].sort());
    for (const code of HrToolRefusal.options) {
      const s = HR_TOOL_SENTENCES[code];
      expect(s.trim().length, code).toBeGreaterThan(0);
      expect(s.length, code).toBeLessThanOrEqual(200);
      // Fixed text only: no placeholder or interpolation marker (T-07.19-05-03).
      expect(s, code).not.toMatch(/[{}<>$]/);
    }
    expect(HR_PERSONAL_DM_SENTENCE).toBe(
      "Personal HR data is only shared in a private chat with the HR agent.",
    );
    expect(HR_TOOL_SENTENCES.personal_dm_only).toBe(HR_PERSONAL_DM_SENTENCE);
    expect(HR_TOOL_SENTENCES.not_hr_agent).toBe("Only the organization's HR agent can use HR tools.");
    expect(HR_TOOL_SENTENCES.manager_only).toBe("Only an HR manager can see that.");
    // 07.20 (PD-10, PD-11): the time and absence refusals.
    expect(HR_TOOL_SENTENCES.correction_invalid).toBe(
      "That change would leave the day out of order. Check the times with the person.",
    );
    expect(HR_TOOL_SENTENCES.future_time).toBe(
      "That time is in the future. Ask the person when they really finished.",
    );
    expect(HR_TOOL_SENTENCES.absence_overlap).toBe("The person already has time off on some of those days.");
    expect(HR_TOOL_SENTENCES.not_pending).toBe("That request was already decided or cancelled.");
    // 07.21 (D-22, D-27): the profile refusals.
    expect(HR_TOOL_SENTENCES.profile_invalid).toBe(
      "Some answers are not in the right format. Ask again for the fields the tool named.",
    );
    expect(HR_TOOL_SENTENCES.profile_no_fields).toBe(
      "Your organization has not set up any profile fields yet. Ask an HR manager.",
    );
  });

  it("07.21 (D-01, PD-18): a person.hire travels in the opaque propose body unchanged; the API parses it", () => {
    const hire = {
      kind: "person.hire",
      person: { displayName: "Lina Sol", startDate: "2031-04-01", groupIds: [GROUP] },
      email: "lina@example.test",
      invite: false,
      terms: null,
    };
    const parsed = HrProposeBody.parse({ ...base, change: hire, note: "Starts in April" });
    expect(parsed.change).toEqual(hire);
    // Keys the API would refuse are not the wire body's business either (PD-18).
    const odd = { ...hire, person: { displayName: "Lina Sol", nickname: "L" }, extra: true };
    expect(HrProposeBody.parse({ ...base, change: odd }).change).toEqual(odd);
  });

  describe("07.20 HrTimeProposal (D-32, RD-08, PD-10, PD-11): the time and absence kinds of ocw_hr_propose.change", () => {
    const correct = {
      kind: "time.correct",
      date: "2031-03-04",
      add: [{ kind: "clock_out", time: "18:00" }],
      voidIds: [],
      reason: "Left at six",
    };

    it("time.correct: local wall times with a reason, own or a named person", () => {
      const own = HrTimeProposal.safeParse(correct);
      expect(own.success).toBe(true);
      expect(own.data).toEqual({ ...correct, add: [{ kind: "clock_out", time: "18:00", nextDay: false }] });
      expect(HrTimeProposal.safeParse({ ...correct, personId: PERSON }).success).toBe(true);
      expect(
        HrTimeProposal.safeParse({
          ...correct,
          add: [{ kind: "clock_out", time: "01:30", nextDay: true }],
          voidIds: [APPROVAL],
        }).success,
      ).toBe(true);
      expect(
        HrTimeProposal.safeParse({
          kind: "time.correct",
          date: "2031-03-04",
          voidIds: [APPROVAL],
          reason: "x",
        }).data,
      ).toMatchObject({ add: [] });
    });

    it("time.correct refuses a bad time, a long or empty reason, no change, too many events and unknown keys", () => {
      const bad = (over: Record<string, unknown>) =>
        HrTimeProposal.safeParse({ ...correct, ...over }).success;
      expect(bad({ add: [{ kind: "clock_out", time: "18:60" }] })).toBe(false);
      expect(bad({ add: [{ kind: "clock_out", time: "6pm" }] })).toBe(false);
      expect(bad({ add: [{ kind: "lunch", time: "13:00" }] })).toBe(false);
      expect(bad({ reason: "r".repeat(300) })).toBe(true);
      expect(bad({ reason: "r".repeat(301) })).toBe(false);
      expect(bad({ reason: "" })).toBe(false);
      expect(bad({ add: [], voidIds: [] })).toBe(false);
      expect(bad({ add: Array(9).fill({ kind: "clock_in", time: "09:00" }) })).toBe(false);
      expect(bad({ voidIds: [APPROVAL, APPROVAL] })).toBe(false);
      expect(bad({ date: "2031-02-30" })).toBe(false);
      expect(bad({ personId: "ana" })).toBe(false);
      expect(bad({ minutes: 480 })).toBe(false);
    });

    it("absence.request: own time off, half flags default false; no personId", () => {
      const req = { kind: "absence.request", typeKey: "vacation", from: "2031-03-03", to: "2031-03-05" };
      const r = HrTimeProposal.safeParse(req);
      expect(r.success).toBe(true);
      expect(r.data).toMatchObject({ halfStart: false, halfEnd: false });
      expect(HrTimeProposal.safeParse({ ...req, halfEnd: true, note: "Family trip" }).success).toBe(true);
      expect(HrTimeProposal.safeParse({ ...req, personId: PERSON }).success).toBe(false);
      expect(HrTimeProposal.safeParse({ ...req, to: "2031-03-01" }).success).toBe(false);
      expect(HrTimeProposal.safeParse({ ...req, typeKey: "Vacation days" }).success).toBe(false);
      expect(HrTimeProposal.safeParse({ ...req, to: "2032-12-31" }).success).toBe(false);
      expect(HrTimeProposal.safeParse({ ...req, to: req.from, halfStart: true, halfEnd: true }).success).toBe(
        false,
      );
    });

    it("absence.decide names the request only; the card carries the decision", () => {
      expect(HrTimeProposal.safeParse({ kind: "absence.decide", absenceId: APPROVAL }).success).toBe(true);
      expect(HrTimeProposal.safeParse({ kind: "absence.decide", absenceId: "a1" }).success).toBe(false);
      expect(
        HrTimeProposal.safeParse({ kind: "absence.decide", absenceId: APPROVAL, outcome: "approved" })
          .success,
      ).toBe(false);
    });

    it("any other kind is not a time proposal (the API falls through to HrChange), and the wire body stays opaque", () => {
      expect(HrTimeProposal.safeParse({ kind: "terms.add", personId: PERSON }).success).toBe(false);
      expect(HrTimeProposal.safeParse({ kind: "inputs.set" }).success).toBe(false);
      expect(HrTimeProposal.safeParse({}).success).toBe(false);
      // Every time proposal is also a valid opaque propose body (PD-18): the plugin never parses it.
      for (const change of [
        correct,
        { kind: "absence.request", typeKey: "sick", from: "2031-03-03", to: "2031-03-03" },
        { kind: "absence.decide", absenceId: APPROVAL },
      ]) {
        expect(HrProposeBody.safeParse({ ...base, change }).success).toBe(true);
      }
    });
  });
});
