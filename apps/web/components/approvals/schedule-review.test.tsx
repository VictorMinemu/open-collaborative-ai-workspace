import type { ApprovalDetail } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ApprovalReview } from "./approval-review";

const state = vi.hoisted(() => ({ data: null as ApprovalDetail | null, isFetching: false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), useParams: () => ({}) }));
vi.mock("@/lib/approval-queries", async (original) => ({
  ...(await original<typeof import("@/lib/approval-queries")>()),
  useApproval: () => state,
  useReviewUpdates: () => undefined,
}));

const view = {
  type: "fields",
  title: "Schedule",
  fields: [],
  automationText: { action: "run", current: "Check sources" },
} satisfies ApprovalDetail["view"];
function show(over: Partial<ApprovalDetail> = {}, isFetching = false) {
  const now = Date.now();
  state.isFetching = isFetching;
  state.data = {
    id: "schedule",
    kind: "automation.change",
    mode: "server_apply",
    status: "pending",
    actionHash: "a".repeat(64),
    requestedBy: { agentId: "agent", userId: "owner", displayName: "Agent" },
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultCode: null,
    viewerCan: ["decide"],
    view,
    ...over,
  };
  const client = new QueryClient();
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ApprovalReview id="schedule" stacked={false} inboxHref="/approvals" announce={() => undefined} />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}
it("shows the reviewed action only on a fresh, complete owner decision", () => {
  expect(show()).toContain("Approve one run");
  expect(show({ viewerCan: [] })).not.toContain("Approve one run");
  expect(show({}, true)).not.toContain("Check sources");
  expect(show({ view: { type: "fields", title: "Unavailable", fields: [] } })).not.toContain(
    "Approve one run",
  );
  expect(show({ status: "applied" })).toContain("Check run history");
  expect(
    show({ view: { ...view, automationText: { action: "update", current: "Old", proposed: "Revised" } } }),
  ).toContain("Apply changes");
  expect(show({ status: "failed", resultCode: "version_conflict" })).toContain("The schedule changed");
});
