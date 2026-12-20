import type { QuorumProgress as Projection } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { QuorumProgress } from "./quorum-progress";

const progress: Projection = {
  required: 2,
  completed: 1,
  groups: [{ required: 2, completed: 1 }],
  ownDecision: "approved",
  canDecide: false,
  state: "pending",
  amount: null,
};
it("announces pending progress and the viewer's choice without unlicensed fields", () => {
  const html = renderToStaticMarkup(<QuorumProgress value={progress} />);
  expect(html).toContain("1 of 2 reviewers");
  expect(html).toContain("Your approval was recorded");
  expect(html).toContain('aria-live="polite"');
  expect(html).not.toMatch(/USD|requester confirmation|<button/);
});
it("distinguishes separate confirmation from votes and terminal outcomes", () => {
  const as = (value: Projection) => renderToStaticMarkup(<QuorumProgress value={value} />);
  expect(as({ ...progress, requesterConfirmation: { confirmed: false, canConfirm: true } })).toContain(
    "Confirm use of your signed-in session",
  );
  expect(as({ ...progress, state: "denied" })).toContain("Rejected");
  expect(as({ ...progress, state: "expired" })).toContain("Expired");
  expect(as({ ...progress, state: "review_again" })).toContain("Review required again");
  expect(as({ ...progress, amount: { currency: "USD", amountMinor: 123 } })).toContain("1.23");
  expect(as({ ...progress, state: "approved" })).not.toContain("Executed");
});
