import { type AdaptiveReason, AdaptiveStatus } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { adaptiveKey, mayReviewActivation, reasonText, reviewerChoices } from "@/lib/adaptive-queries";
import { AdaptiveFacts, NoSupportedRead } from "../approvals/adaptive-facts";
import { ActivationAction, ActivationEffect } from "./adaptive-review";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const person = (n: number, name: string) => ({ id: id(n), name });
const rule = AdaptiveStatus.parse({
  ruleId: id(1),
  revision: 2,
  requester: person(2, "Sam"),
  agent: person(3, "Brook"),
  reviewers: [person(4, "Luis"), person(5, "Marta")],
  operation: "read_record",
  destination: "warehouse.example.test",
  installation: "North stock",
  arguments: { id: 17 },
  commitment: "a".repeat(64),
  state: "learning",
  enrolledAt: "2026-09-12T14:00:00.000Z",
  evidence: {
    reason: "eligible",
    cases: 120,
    dates: 16,
    reviewers: 2,
    firstAt: "2026-09-13T16:00:00.000Z",
    lastAt: "2026-09-28T19:00:00.000Z",
    lowerBound: 0.958,
  },
  activatedAt: null,
  activationId: null,
  activationReason: null,
  expiresAt: null,
  approvedBy: null,
  heldAt: null,
  holdReason: null,
});
describe("Additional review is scoped to one exact lookup", () => {
  it("distinguishes reviewers with matching names using only the active roster and public role", () => {
    const member = (n: number, displayName: string) => ({
      userId: id(n),
      displayName,
      status: "active" as const,
      role: "developer" as const,
      joinedAt: "2026-09-11T17:45:39.000Z",
      email: `actor${n}@example.test`,
    });
    const rows = [
      member(2, "Sam"),
      member(3, "  ＳＡＭ "),
      member(4, "Luis"),
      member(5, "Luis"),
      member(6, "Jordan"),
      { ...member(7, "Jordan"), status: "deactivated" as const },
      member(8, "\u202eHidden"),
    ];
    const choices = reviewerChoices(rows, rule.requester);
    expect(choices.map((p) => p.id).sort()).toEqual([3, 4, 5, 6].map(id));
    expect(choices.find((p) => p.id === id(6))).toEqual(person(6, "Jordan"));
    for (const n of [3, 4, 5]) {
      const label = choices.find((p) => p.id === id(n))?.name;
      expect(label).toMatch(/Developer · joined .*2026/);
      expect(label).not.toMatch(/@|00000000-/);
    }
    expect(new Set(choices.map((p) => p.name)).size).toBe(4);
    expect(reviewerChoices([...rows].reverse(), rule.requester)).toEqual(choices);
    expect(JSON.stringify(choices)).not.toContain("@example.test");
  });

  it("keeps the protected floor and a human-readable empty state", () => {
    expect(renderToStaticMarkup(<NoSupportedRead />)).toContain(
      "No supported read-only operation is available.",
    );
    const view = renderToStaticMarkup(<AdaptiveFacts rule={rule} />);
    for (const text of [
      "North stock",
      "warehouse.example.test",
      "read_record",
      "17",
      "Sam",
      "Brook",
      "A person still reviews each matching request.",
      "120",
      "16",
      "Mandatory",
    ])
      expect(view).toContain(text);
    for (const hidden of [rule.commitment, id(5), "Activate until", "automatic in"])
      expect(view).not.toContain(hidden);
  });
  it("keeps the reason beside the decision and recovery controls ahead of the evidence history", () => {
    const growing = { ...rule, evidence: { ...rule.evidence, reason: "insufficient_dates" as const } };
    const before = renderToStaticMarkup(<AdaptiveFacts rule={growing} />);
    expect(before).toContain(reasonText.insufficient_dates);
    expect(before.indexOf(reasonText.insufficient_dates)).toBeLessThan(before.indexOf("North stock"));
    const held = {
      ...rule,
      state: "held" as const,
      heldAt: rule.enrolledAt,
      holdReason: "reported" as const,
    };
    const incident = renderToStaticMarkup(
      <AdaptiveFacts rule={held}>
        <p>Human review · Awaiting result</p>
      </AdaptiveFacts>,
    );
    expect(incident).toContain("Human review · Awaiting result");
    expect(incident.indexOf("Review required again")).toBeLessThan(incident.indexOf("record 17"));
    expect(incident.indexOf("record 17")).toBeLessThan(incident.indexOf("Human review"));
    expect(incident.indexOf("Human review")).toBeLessThan(incident.indexOf("Enrolled on"));
  });

  it("never offers activation from a pending, disabled or stale disclosure", () => {
    for (const state of ["proposed", "active", "ended"] as const)
      expect(mayReviewActivation({ ...rule, state })).toBe(false);
    const blocked: AdaptiveReason[] = [
      "changed",
      "unresolved",
      "pending",
      "insufficient_dates",
      "insufficient_period",
      "insufficient_reviewers",
      "insufficient_weight",
      "stale",
      "expired",
      "excluded",
      "timeout",
    ];
    for (const reason of blocked) {
      const value = { ...rule, evidence: { ...rule.evidence, reason } };
      const html = renderToStaticMarkup(
        <ActivationAction viewerId={id(9)} rule={value} busy={false} review={() => {}} />,
      );
      expect(html).not.toContain("Review activation");
      expect(html).toContain(reasonText[reason]);
    }
    expect(
      renderToStaticMarkup(<ActivationAction viewerId={id(9)} rule={rule} busy={false} review={() => {}} />),
    ).toContain("Review activation");
    const recovering = {
      ...rule,
      state: "held" as const,
      holdReason: "denied" as const,
      heldAt: rule.enrolledAt,
    };
    expect(mayReviewActivation(recovering)).toBe(true);
    expect(mayReviewActivation({ ...recovering, activationId: id(8) })).toBe(false);
    expect(renderToStaticMarkup(<AdaptiveFacts rule={recovering} />)).toContain("Review required again");
  });
  it("does not offer activation for 14 UTC dates spanning less than 14 full days", () => {
    const sample = (lastAt: string) => ({
      ...rule,
      evidence: { ...rule.evidence, dates: 14, lastAt },
    });
    const short = sample("2026-09-27T15:59:59.999Z");
    expect(mayReviewActivation(short)).toBe(false);
    const html = renderToStaticMarkup(
      <ActivationAction viewerId={id(9)} rule={short} busy={false} review={() => {}} />,
    );
    expect(html).not.toContain("Review activation");
    expect(html).toContain(reasonText.invalid);
    expect(mayReviewActivation(sample("2026-09-27T16:00:00.000Z"))).toBe(true);
  });

  it("repeats the exact lookup at the decision, with its scope and stopping conditions", () => {
    const html = renderToStaticMarkup(<ActivationEffect rule={rule} validUntil="2026-10-01T12:00:00.000Z" />);
    for (const text of [
      "Brook",
      "Sam",
      "North stock",
      "read_record",
      "record 17",
      "One person",
      "Mandatory approvals",
      "uncertain",
      "72 hours",
      "2026",
    ])
      expect(html).toContain(text);
    for (const hidden of [rule.commitment, rule.ruleId, rule.agent.id]) expect(html).not.toContain(hidden);
  });

  it("requires an administrator outside the requester and disclosed reviewer pool", () => {
    for (const viewerId of ["", rule.requester.id, ...rule.reviewers.map((p) => p.id)]) {
      const html = renderToStaticMarkup(
        <ActivationAction viewerId={viewerId} rule={rule} busy={false} review={() => {}} />,
      );
      expect(html).not.toContain("Review activation");
      expect(html).toContain("independent administrator");
    }
  });
  it("keeps the approving view separate by session and audience", () => {
    const key = adaptiveKey(id(1), id(2), id(3), true);
    expect(key).not.toEqual(adaptiveKey(id(1), id(2), id(4), true));
    expect(key).not.toEqual(adaptiveKey(id(1), id(2), id(3), false));
    expect(key).not.toEqual(adaptiveKey(id(4), id(2), id(3), true));
  });
});
