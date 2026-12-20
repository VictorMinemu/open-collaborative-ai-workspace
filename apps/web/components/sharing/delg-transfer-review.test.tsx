import type { TransferReview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { emptyDraft, postSelection, reviewedSelection, transferHref } from "@/lib/transfer-queries";
import { TransferReviewPanel } from "./transfer-review";

const owner = "a84fb817-c75c-428b-8027-9c2bd0896997";
const target = "740af482-b855-42e5-b3a5-036e2c92c191";
const review: TransferReview = {
  receipt: {
    receiptId: "8765d3ee-ddf0-43c4-a209-ab9746cc38a5",
    commitment: "1".repeat(64),
    expiresAt: "2026-12-18T05:13:00.000Z",
  },
  text: " Meeting\\n with design. ".replace("\\n", "\n"),
  destination: { kind: "invite", userId: target },
  participants: [
    { id: owner, name: "Sam", role: "owner" },
    { id: target, name: "Emi", role: "chat", detail: "Developer · joined 2026-11-10 12:00 UTC" },
  ],
  references: [],
};
const render = (value: TransferReview, busy = false) =>
  renderToStaticMarkup(
    <TransferReviewPanel review={value} busy={busy} onEdit={() => {}} onConfirm={() => {}} />,
  );
it("renders the exact audience, rights, irreversibility and text without indicating an omitted file", () => {
  const html = render(review);
  for (const text of [
    "Sam",
    "Emi · Developer · joined 2026-11-10 12:00 UTC",
    "Can chat",
    "This starts a new shared chat. The AI will wait for a question.",
    "Create chat and invite",
    review.text,
  ])
    expect(html).toContain(text);
  for (const text of [
    owner,
    target,
    "<a ",
    "inaccessible",
    "0 links",
    "omitted",
    "dropped",
    review.receipt.commitment,
  ])
    expect(html).not.toContain(text);
  const hand = render({
    ...review,
    destination: { kind: "handoff", agentId: target },
    participants: [
      { id: owner, name: "Sam", role: "owner" },
      { id: target, name: "Team assistant", detail: "@team-assistant", role: "team_bot" },
    ],
  });
  expect(hand).toContain("The team bot will receive this message and can reply in a separate thread.");
  expect(hand).toContain("Send to team bot");
  expect(hand).toContain("Team assistant · @team-assistant");
  expect(render(review, true)).toContain("disabled");
});
it("binds confirmation to the reviewed text, selected destination and the surviving links only", () => {
  const draft = {
    ...emptyDraft(),
    recipient: target,
    text: review.text,
    references: [{ id: target, revision: "3".repeat(64) }],
  };
  const source = { kind: "conversation" as const, conversationId: owner };
  const body = postSelection("invite", source, draft);
  if (!body) throw new Error("Expected a complete draft");
  const confirmed = reviewedSelection(body, review, 0);
  expect(confirmed).toEqual({
    ...body,
    references: [],
    receiptId: review.receipt.receiptId,
    commitment: review.receipt.commitment,
  });
  expect(reviewedSelection({ ...body, text: "Changed" }, review, 0)).toBeNull();
  expect(
    reviewedSelection({ ...body, destination: { kind: "handoff", agentId: target } }, review, 0),
  ).toBeNull();
  expect(reviewedSelection(body, review, Date.parse(review.receipt.expiresAt))).toBeNull();
  expect(postSelection("invite", source, { ...draft, text: "javascript:go" })).toBeNull();
  expect(transferHref({ kind: "invite", conversationId: target })).toBe(`/chat/ai/${target}`);
  expect(transferHref({ kind: "handoff", conversationId: target, threadRootId: owner })).toContain(
    `/chat/${target}?thread=${owner}`,
  );
});
