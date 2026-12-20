import type { QuorumProgress } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ApprovalControls, ApprovalState } from "./mini-app-approval";

const partial: QuorumProgress = {
  required: 2,
  completed: 1,
  groups: [{ completed: 1, required: 2 }],
  state: "pending",
  ownDecision: null,
  canDecide: true,
  amount: null,
};
it("uses explicit one-time actions on a full review only", () => {
  const html = renderToStaticMarkup(
    <>
      <ApprovalState progress={partial} />
      <ApprovalControls
        kind="migration"
        progress={partial}
        inspected={true}
        busy={false}
        onDecision={() => {}}
      />
    </>,
  );
  expect(html).toContain("1 of 2");
  expect(html).toContain("Approve migration");
  expect(html).toContain("Reject");
  expect(html).not.toMatch(/Always|hour|Approve release|iframe/);
});

it("never offers a stale, unavailable, busy or terminal decision", () => {
  for (const state of ["pending", "applied", "denied", "review_again", "expired", "cancelled"] as const) {
    const progress = { ...partial, state, canDecide: false };
    const html = renderToStaticMarkup(
      <>
        <ApprovalState progress={progress} />
        <ApprovalControls
          kind="publish"
          progress={progress}
          inspected={true}
          busy={false}
          onDecision={() => {}}
        />
      </>,
    );
    expect(html).not.toContain("Approve release");
    if (state === "review_again") expect(html).toContain("The data changed after this preview.");
  }
  expect(
    renderToStaticMarkup(
      <ApprovalControls
        kind="public"
        progress={partial}
        inspected={false}
        busy={false}
        onDecision={() => {}}
      />,
    ),
  ).not.toContain("Approve public access");
  expect(
    renderToStaticMarkup(
      <ApprovalControls
        kind="recovery"
        progress={partial}
        inspected={true}
        busy={true}
        onDecision={() => {}}
      />,
    ),
  ).toContain("disabled");
});
