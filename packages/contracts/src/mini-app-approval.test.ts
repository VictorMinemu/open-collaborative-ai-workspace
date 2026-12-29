import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  ApprovalHeadline,
  ApprovalKindId,
  ApprovalListQuery,
  KNOWN_APPROVAL_KINDS,
  MINI_APP_APPROVAL_KINDS,
} from "./approvals";

it("registers only the four human decisions with a bounded app review destination", () => {
  expect(MINI_APP_APPROVAL_KINDS).toEqual([
    "mini_app.publish",
    "mini_app.migration",
    "mini_app.recovery",
    "mini_app.public",
  ]);
  for (const kind of MINI_APP_APPROVAL_KINDS) {
    expect(KNOWN_APPROVAL_KINDS).toContain(kind);
    expect(ApprovalKindId.parse(kind)).toBe(kind);
  }
  const miniAppReview = { appId: randomUUID(), previewId: randomUUID() };
  const headline = { title: "Review release", requester: "Member", context: null, tags: [], miniAppReview };
  expect(ApprovalHeadline.parse(headline)).toEqual(headline);
  const owner = { ...headline, miniAppReview: { ...miniAppReview, canWithdraw: true } };
  expect(ApprovalHeadline.parse(owner)).toEqual(owner);
  expect(
    ApprovalHeadline.safeParse({ ...owner, miniAppReview: { ...miniAppReview, canWithdraw: "user" } })
      .success,
  ).toBe(false);
  expect(
    ApprovalHeadline.safeParse({ ...headline, miniAppReview: { ...miniAppReview, handle: "never" } }).success,
  ).toBe(false);
});

it("admits the complete actions inbox without expanding arbitrary kind filters", () => {
  const query = (kinds: string) => ApprovalListQuery.safeParse({ role: "decider", status: "pending", kinds });
  const actions = [
    "tool.call",
    "work_zone.start",
    "agent.delegate_change",
    ...MINI_APP_APPROVAL_KINDS,
    "work_connector.call",
    "work_zone.change",
    "whatsapp.send",
    "settings.change",
  ];
  expect(query(actions.join(",")).data?.kinds).toEqual(actions);
  for (const invalid of [
    "a,b,c,d,e",
    [...actions, "memory.write"].join(","),
    actions.slice(1).join(","),
    actions.filter((kind) => kind !== "agent.delegate_change").join(","),
    [...actions].reverse().join(","),
    actions.map((kind) => (kind === "agent.delegate_change" ? "memory.write" : kind)).join(","),
    actions.join(",") + ",",
  ]) {
    expect(query(invalid).success).toBe(false);
  }
});
