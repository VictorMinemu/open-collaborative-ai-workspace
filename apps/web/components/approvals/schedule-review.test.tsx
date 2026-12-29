import type { ApprovalDetail, InboxItem } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { inboxKeys } from "@/lib/approval-cache";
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
function show(over: Partial<ApprovalDetail> = {}, isFetching = false, items: InboxItem[] = []) {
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
  client.setQueryData(inboxKeys.all, { items, total: items.length, byConversation: {} });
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

it("a request decided on a page of its own says what it is and links there; without the link it shows none", () => {
  const hr = (open?: { label: string; target: string }) =>
    show({
      kind: "hr.month_confirm",
      headline: {
        title: "Payments to confirm · December 2026",
        context: "Check who gets paid and how much.",
        requester: "HR",
        tags: [],
        ...(open ? { open } : {}),
      },
      view: { type: "fields", title: "Payments to confirm · December 2026", fields: [] },
    });
  const html = hr({ label: "Open the month", target: "/hr/month?period=2026-12" });
  expect(html).toContain("Check who gets paid and how much.");
  expect(html).toMatch(/<a[^>]*href="\/hr\/month\?period=2026-12"[^>]*>.*Open the month<\/a>/);
  expect(hr()).not.toContain("/hr/month");
});

it("a request decided only on its card links that message, and only from the inbox's own pointer", () => {
  const change = {
    kind: "hr.change",
    view: { type: "fields", title: "New terms · Ada", fields: [] },
  } satisfies Partial<ApprovalDetail>;
  const entry = (pointer: unknown) =>
    [{ type: "approval", decision: "open", pointer, approval: { id: "schedule" } }] as unknown as InboxItem[];
  const html = show(change, false, entry({ route: "/chat/dm/one?m=two" }));
  expect(html).toMatch(/<a[^>]*href="\/chat\/dm\/one\?m=two"[^>]*>.*Decide in the conversation<\/a>/);
  expect(show(change, false, entry(null))).not.toContain("approval-open");
  expect(show(change)).not.toContain("approval-open");
});

it("names the session change it approves, shows its text and says why it failed", () => {
  const change = (sessionChange: object, over: Partial<ApprovalDetail> = {}, isFetching = false) =>
    show(
      {
        kind: "work_zone.change",
        view: { type: "fields", title: "Totals", fields: [], sessionChange } as ApprovalDetail["view"],
        ...over,
      },
      isFetching,
    );
  const prompt = { action: "prompt", proposed: "Add a test <b>now</b>" };
  expect(change(prompt)).toContain("Send prompt");
  expect(change(prompt)).toContain("Add a test &lt;b&gt;now&lt;/b&gt;");
  expect(change(prompt, {}, true)).not.toContain("Add a test");
  expect(change(prompt, { viewerCan: [] })).not.toContain("Send prompt");
  expect(change({ action: "rename", current: "Totals", proposed: "Invoices" })).toContain("New title");
  expect(change({ action: "archive" }, { status: "applied" })).toContain("Session archived");
  expect(change({ action: "interrupt" }, { status: "failed", resultCode: "turn_changed" })).toContain(
    "That turn already ended",
  );
  expect(change({ action: "archive" }, { status: "failed", resultCode: "odd_code" })).not.toContain(
    "odd_code",
  );
});

it("lets the person apply or reject the settings their agent proposed (ADR-0161)", () => {
  const fields = [{ label: "Time zone", value: "Not set → America/Bogota" }];
  const settings = (over: Partial<ApprovalDetail> = {}, isFetching = false) =>
    show(
      { kind: "settings.change", view: { type: "fields", title: "Your settings", fields }, ...over },
      isFetching,
    );
  expect(settings()).toContain("Not set → America/Bogota");
  expect(settings()).toContain("Apply changes");
  expect(settings()).toContain("Reject");
  expect(settings({ viewerCan: [] })).not.toContain("Apply changes");
  expect(settings({}, true)).not.toContain("America/Bogota");
  expect(settings({ status: "applied" })).toContain("Settings changed");
  expect(settings({ status: "failed", resultCode: "settings_changed" })).toContain(
    "propose the change again",
  );
});
