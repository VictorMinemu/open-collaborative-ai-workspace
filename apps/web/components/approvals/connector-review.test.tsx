import type { ApprovalDetail, ApprovalWorkCall, WorkConnectorCallView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { approvalKeys } from "@/lib/approval-queries";
import { queryKeys } from "@/lib/queries";
import { connectorCallsOptions } from "@/lib/work-connector-queries";
import { currentCheckoutViewer } from "@/lib/workzone-queries";
import { ApprovalReview } from "./approval-review";
import { ApprovalRow, KIND_FILTER } from "./approvals-inbox";

/**
 * 07.42-17 (ADR-0117 §4): a Work Zone connector call in `/approvals`. The page asks with the session's own question, so
 * its rules are the session's: the server says who may answer, a change is open to read before Allow works, and the
 * answer is bound to what is on screen. Whoever reads the session also gets the way to it, by its id from the server.
 */

type Recorded = Record<string, unknown>;
const h = vi.hoisted(() => ({ controls: new Map<string, Record<string, unknown>>() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  useParams: () => ({}),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});

const SESSION = "1a1a1a1a-1111-4111-8111-111111111111";
const PROMPT = "3c3c3c3c-3333-4333-8333-333333333333";
const CALL = "4d4d4d4d-4444-4444-8444-444444444444";
const APPROVAL = "6f6f6f6f-6666-4666-8666-666666666666";
const ANA = { id: "7a7a7a7a-7777-4777-8777-777777777777", name: "Ana" };
const HASH = "a".repeat(64);

const place: ApprovalWorkCall = {
  sessionId: SESSION,
  promptId: PROMPT,
  callId: CALL,
  runtime: "claude-code",
  author: ANA,
};
const detail = (
  over: Partial<ApprovalDetail> = {},
  call: ApprovalWorkCall | undefined = place,
): ApprovalDetail => ({
  id: APPROVAL,
  kind: "work_connector.call",
  mode: "grant",
  status: "pending",
  actionHash: HASH,
  requestedBy: { agentId: null, userId: ANA.id, displayName: "Ana" },
  createdAt: "2026-12-22T10:00:00.000Z",
  expiresAt: "2099-12-22T10:00:00.000Z",
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultCode: null,
  viewerCan: ["decide"],
  view: {
    type: "fields",
    title: "Claude Code wants to use Zendesk",
    fields: [
      { label: "Service", value: "Zendesk" },
      { label: "Subject", value: "Refund 40 euros" },
    ],
    sent: {
      from: 1,
      cut: false,
      notices: { hiddenCharacters: false, maskedSecret: false },
      json: '{\n  "subject": "Refund 40 euros"\n}',
    },
    ...(call ? { call } : {}),
  },
  ...over,
});
const held: WorkConnectorCallView = {
  callId: CALL,
  promptId: PROMPT,
  state: "awaiting_approval",
  service: "Zendesk",
  action: "Create ticket",
  readOnly: false,
  accountLabel: "soporte@",
  ownAccount: false,
  approvalId: APPROVAL,
  refusalCode: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  finishedAt: null,
};

let qc: QueryClient;
const show = (approval: ApprovalDetail, call: WorkConnectorCallView = held) => {
  h.controls.clear();
  qc.setQueryData(approvalKeys.detail(APPROVAL), approval);
  qc.setQueryData(connectorCallsOptions(SESSION, PROMPT, currentCheckoutViewer(qc)).queryKey, {
    calls: [call],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ApprovalReview id={APPROVAL} stacked={false} inboxHref="/approvals" announce={() => undefined} />
    </QueryClientProvider>,
  );
};
beforeEach(() => {
  qc = new QueryClient();
  qc.setQueryData(queryKeys.me, { organization: { id: "org" }, user: { id: ANA.id }, sessionId: "login" });
  vi.stubGlobal("navigator", { language: "en-US", onLine: true });
  vi.mocked(api.post).mockReset();
});
afterEach(() => {
  qc.clear();
  vi.unstubAllGlobals();
});

describe("the review of a connector call", () => {
  it("asks with the session's own question, once, and leads to the session", () => {
    const html = show(detail());
    expect(html).toContain('data-testid="connector-approval"');
    expect(html).toContain("Refund 40 euros");
    expect(h.controls.get("connector-allow")?.disabled).toBe(false);
    expect(html).toContain(`href="/work-zone/${SESSION}"`);
    expect(html).toContain("Open the session");
    // One visible question: the page's own heading repeats it only for a screen reader.
    expect(html).toMatch(/<h1[^>]*class="sr-only[^>]*>Claude Code wants to use Zendesk<\/h1>/);
    expect(html).not.toContain('data-testid="approval-status"');
  });

  it("speaks the reader's language", () => {
    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    const html = show(detail());
    expect(html).toContain("Abrir la sesión");
    expect(html).toContain("Permitir");
    expect(html).not.toContain("wants to use");
  });

  it("answers with the hash of what is on screen, on the one route every approval has", async () => {
    vi.mocked(api.post).mockResolvedValue(detail({ status: "approved" }));
    show(detail());
    const { onClick } = h.controls.get("connector-allow") ?? {};
    (onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(
      `/api/v1/approvals/${APPROVAL}/decision`,
      expect.objectContaining({ body: expect.objectContaining({ outcome: "approved", actionHash: HASH }) }),
    );
  });

  it("whoever may not answer reads whose turn it is, without a button, and still has the way to the session", () => {
    const html = show(detail({ viewerCan: [] }));
    expect(html).not.toContain('data-testid="connector-allow"');
    expect(html).toContain(`href="/work-zone/${SESSION}"`);
  });

  it("an answered call says how it ended", () => {
    const html = show(detail({ status: "applied", viewerCan: [] }), { ...held, state: "ok" });
    expect(html).toContain('data-testid="connector-call"');
    expect(html).toContain(`href="/work-zone/${SESSION}"`);
  });

  it("without the way to the session there is no question and no link, only the title", () => {
    const html = show(
      detail({
        viewerCan: [],
        view: { type: "fields", title: "This call is no longer available", fields: [] },
      }),
    );
    expect(html).toContain("This call is no longer available");
    expect(html).not.toContain("/work-zone/");
    expect(html).not.toContain('data-testid="connector-allow"');
  });
});

describe("the inbox", () => {
  it("lists it under Work Zone, with its own mark", () => {
    expect(KIND_FILTER.work_zone.split(",")).toEqual([
      "work_zone.start",
      "work_connector.call",
      "work_zone.change",
    ]);
    const { view: _view, ...summary } = detail();
    const html = renderToStaticMarkup(
      <ul>
        <ApprovalRow item={summary} box="review" kind="all" meId={ANA.id} selected={false} stacked={false} />
      </ul>,
    );
    expect(html).toContain("lucide-plug");
  });
});
