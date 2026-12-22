import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ConnectCardView } from "./connect";

const base = {
  viewerIsAsker: true,
  requestId: randomUUID(),
  state: "idle",
  service: "Gmail",
  language: "en",
  expiresAt: null,
  actionHash: "a".repeat(64),
};
it("limits who the waiting member sees, keeps reader views closed and preserves old sign-ins", () => {
  const view = { ...base, widget: "waiting_admin", waiterId: randomUUID(), admins: null };
  expect(ConnectCardView.parse(view)).toEqual(view);
  for (const names of [["Lee"], ["Lee", "Mei"], [], ["Lee", "Mei", "Tom"]]) {
    expect(ConnectCardView.safeParse({ ...view, admins: { names, more: 2 } }).success).toBe(
      names.length > 0 && names.length <= 2,
    );
  }
  expect(ConnectCardView.safeParse({ ...view, state: "done" }).success).toBe(false);
  expect(ConnectCardView.safeParse({ ...view, viewerIsAsker: false, askerName: "Mei" }).success).toBe(false);
  const sign = {
    ...base,
    widget: "sign_in",
    label: null,
    labelKind: "account",
    previousLabel: null,
    audience: { kind: "me", names: [], more: 0, people: null },
  };
  expect(ConnectCardView.parse(sign)).toEqual(sign);
  expect(ConnectCardView.parse({ ...sign, advancedOn: true })).toMatchObject({ advancedOn: true });
});
it("accepts bounded admin summaries only", () => {
  const view = {
    ...base,
    widget: "turn_on",
    requesters: { first: "Lee", more: 1 },
    services: ["Gmail"],
    moreServices: false,
    waitingCount: 2,
    turnedOnBy: null,
    savedByViewer: false,
  };
  expect(ConnectCardView.parse(view)).toEqual(view);
  for (const extra of [
    { key: "bad" },
    { state: "cancelled" },
    { waitingCount: -1 },
    { services: [] },
    { services: ["a", "b", "c", "d"] },
  ]) {
    expect(ConnectCardView.safeParse({ ...view, ...extra }).success).toBe(false);
  }
});
