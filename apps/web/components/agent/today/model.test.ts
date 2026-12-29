import type { CoordinationCase } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  attention,
  coverage,
  dateConflict,
  exposedWork,
  intentFor,
  playbooks,
  prepareDecision,
  reviewWindow,
} from "./model";

const people = [
  { userId: "1", displayName: "Nacho Villa" },
  { userId: "2", displayName: "Ana" },
];
const at = (h: number) => new Date(Date.UTC(2026, 11, 21, h)).toISOString();
const c: CoordinationCase = {
  senderId: "1",
  recipientId: "2",
  id: "case",
  version: 2,
  createdAt: at(0),
  updatedAt: at(1),
  kind: "request",
  subject: "Delivery",
  state: "accepted",
  dueAt: at(10),
  events: [{ action: "accept", actorId: "2", note: "", at: at(1) }],
};
describe("agent home", () => {
  it("requires a review, preserving the distinction between notice and request", () => {
    expect(intentFor("Oye, avisa a Nacho de que llega mañana", people)).toEqual({
      kind: "notice",
      recipientId: "1",
      subject: "Llega mañana",
    });
    expect(intentFor("Pídele a Ana que confirme el montaje", people)).toEqual({
      kind: "request",
      recipientId: "2",
      subject: "Confirme el montaje",
    });
    expect(intentFor("Tell Nacho Villa about the delivery", people)).toMatchObject({
      recipientId: "1",
      subject: "The delivery",
    });
    expect(
      intentFor("Ask Nacho to review", [...people, { userId: "3", displayName: "Nacho A" }]),
    ).toMatchObject({ recipientId: "" });
    for (const [text, subject] of [
      ["Pregúntale a Ana si viene el lunes", "Si viene el lunes"],
      ["Ask Ana when it arrives", "When it arrives"],
    ])
      expect(intentFor(text ?? "", people)).toEqual({ kind: "question", recipientId: "2", subject });
    expect(intentFor("Ask Ana to check it", people)).toMatchObject({ kind: "request" });
    expect(intentFor("Don't tell Ana", people)).toBeNull();
    expect(intentFor("Tell me about the project", people)).toBeNull();
    expect(intentFor("¿Cuántos días de vacaciones me quedan?", people)).toEqual({ kind: "vacation" });
    expect(intentFor("Quiero vacaciones del 7/2/2027 al 12/2/2027", people)).toEqual({
      kind: "vacation",
      dates: { from: "2027-02-07", to: "2027-02-12" },
    });
    expect(intentFor("Request time off from 2027-02-07 to 2027-02-12", people)).toMatchObject({
      dates: { from: "2027-02-07", to: "2027-02-12" },
    });
    expect(intentFor("Request time off from 2/3/2027 to 2/4/2027", people)).toBeNull();
    expect(intentFor("Set vacation to 22 days", people)).toEqual({ kind: "vacation", days: 22 });
    expect(intentFor("Configura 23 días de vacaciones", people)).toEqual({ kind: "vacation", days: 23 });
    expect(intentFor("Set vacation to 22 days for managers", people)).toBeNull();
    expect(intentFor("Set vacation to 500 days", people)).toBeNull();
    expect(playbooks.length).toBeGreaterThanOrEqual(3);
  });
  it("never implies acceptance or an overdue commitment from an unanswered request", () => {
    expect(attention({ ...c, state: "requested" }, "1", Date.parse(at(11)), 4)).toBe(
      "Waiting for acceptance",
    );
    expect(attention(c, "1", Date.parse(at(6)), 4)).toBe("Due soon");
    expect(attention(c, "2", Date.parse(at(10)), 4)).toBe("Overdue");
    expect(attention({ ...c, state: "verified" }, "2", Date.parse(at(11)), 4)).toBe("Verified");
  });
  it("replays only observed intervals, separates late results and counts current coverage", () => {
    const verified = {
      ...c,
      state: "verified" as const,
      events: [...c.events, { action: "submit" as const, actorId: "2", note: "result", at: at(9) }],
    };
    const late = { ...verified, events: [...c.events, { ...verified.events[1]!, at: at(13) }] };
    expect(reviewWindow([verified, late, c], 4)).toEqual({ sample: 2, alerts: 2, late: 1 });
    expect(reviewWindow([verified, late, c], 12)).toEqual({ sample: 2, alerts: 0, late: 1 });
    expect(coverage([verified, late, c, { ...c, state: "requested" }], "2")).toMatchObject({
      active: 1,
      unanswered: 1,
    });
  });
});

it("flags the actual gap, distinguishes proposals from agreements and identifies only exposed work", () => {
  const risk: CoordinationCase = {
    ...c,
    state: "at_risk",
    events: [
      ...c.events,
      { action: "reschedule", proposedDueAt: at(17), at: at(2), actorId: "2", note: "Late shipment" },
    ],
  };
  expect(dateConflict(risk)).toEqual("7h");
  expect(attention(risk, "1", Date.parse(at(5)), 4)).toBe("Review date change");
  expect(dateConflict({ ...risk, state: "accepted" })).toBeNull();
  expect(
    exposedWork(
      [risk, { ...c, state: "requested" }, { ...c, dueAt: null }, { ...c, recipientId: "3" }],
      "2",
      Date.parse(at(10)),
    ),
  ).toEqual([risk]);
  expect(exposedWork([risk], "2", Date.parse(at(9)))).toEqual([]);
});
it("excludes the time between submission and a request for changes from replay", () => {
  const verified: CoordinationCase = {
    ...c,
    state: "verified",
    events: [
      ...c.events,
      { action: "submit", actorId: "2", note: "Reference", at: at(4) },
      { action: "revise", actorId: "1", note: "Wrong reference", at: at(7) },
      { action: "submit", actorId: "2", note: "Correction", at: at(11) },
      { action: "verify", actorId: "1", note: "", at: at(12) },
    ],
  };
  expect(reviewWindow([verified], 4)).toEqual({ sample: 1, alerts: 0, late: 1 });
  expect(reviewWindow([verified], 2)).toEqual({ sample: 1, alerts: 1, late: 1 });
});

it("prepares relevant corrections privately and counts only existing commitments due within one hour", () => {
  const older: CoordinationCase = {
    ...c,
    id: "older",
    state: "verified",
    updatedAt: at(-1),
    events: [{ at: at(-2), action: "revise", actorId: "1", note: "Check the new reference" }],
  };
  const current: CoordinationCase = { ...c, state: "requested", id: "new" };
  const rows = [older, c, { ...c, recipientId: "3" }, { ...c, dueAt: at(12) }, { ...older, senderId: "4" }];
  expect(prepareDecision(rows, current, "2")).toEqual({
    prior: older,
    correction: "Check the new reference",
    overlaps: 1,
  });
  expect(prepareDecision(rows, current, "1").overlaps).toBe(0);
  expect(prepareDecision(rows, { ...current, subject: "Different" }, "2").prior).toBeUndefined();
  expect(prepareDecision(rows, { ...current, senderId: "9" }, "2").prior).toBeUndefined();
});

it("understands leave dates in speech and rejects impossible or backwards ranges", () => {
  expect(intentFor("Me gustaría coger vacaciones del 8 al 12 de febrero de 2032", people)).toEqual({
    kind: "vacation",
    dates: { from: "2032-02-08", to: "2032-02-12" },
  });
  expect(intentFor("Quiero pedir vacaciones del 29 de febrero al 3 de marzo de 2032", people)).toMatchObject({
    dates: { from: "2032-02-29", to: "2032-03-03" },
  });
  expect(intentFor("Quiero vacaciones del 29 al 31 de febrero de 2032", people)).toBeNull();
  expect(intentFor("Quiero vacaciones del 15 al 11 de febrero de 2032", people)).toBeNull();
  expect(intentFor("¿Me quedan días de vacaciones?", people)).toEqual({ kind: "vacation" });
});
