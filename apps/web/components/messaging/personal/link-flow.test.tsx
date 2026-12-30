import type { PersonalLinkView } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { api } from "@/lib/api";
import { cancelPair, watchQr } from "../pair-qr";
import { PERSONAL_WA_COPY } from "../personal-copy";
import { PERSONAL_BASE } from "./api";
import {
  attentionIssue,
  completeLink,
  endFlow,
  flowReducer,
  IssueBlock,
  initialFlow,
  issueView,
  LinkFlow,
  linkLayout,
  personalPairStatus,
  QrPanelView,
  qrFailure,
} from "./link-flow";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, post: vi.fn(), get: vi.fn() } };
});

// The viewport and pointer the flow reads, set per case.
const media = vi.hoisted(() => ({ desktop: false, coarse: true }));
vi.mock("@/hooks/use-media-query", () => ({
  useIsDesktop: () => media.desktop,
  useMediaQuery: (q: string) => (q === "(pointer: coarse)" ? media.coarse : false),
}));
// Portals render nothing without a DOM: the containers render inline here, saying which one was chosen.
vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <div data-container="sheet">{children}</div>,
  SheetContent: ({
    children,
    side,
    finalFocus,
  }: {
    children: ReactNode;
    side?: string;
    finalFocus?: unknown;
  }) => (
    <div data-side={side} data-final-focus={finalFocus ? "opener" : "none"}>
      {children}
    </div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div data-container="dialog">{children}</div>,
  DialogContent: ({ children, finalFocus }: { children: ReactNode; finalFocus?: unknown }) => (
    <div data-final-focus={finalFocus ? "opener" : "none"}>{children}</div>
  ),
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

/**
 * Phase 34 (D-01, UI-SPEC § 2, W4, T-34-14-02): the link flow. Without a DOM the container choice is rendered through
 * mocked media hooks and inline containers, the QR lifecycle is driven through `watchQr` on the personal base path
 * with fake targets and timers, and the state table through the pure reducer and views.
 */
const es = PERSONAL_WA_COPY.es;
const post = vi.mocked(api.post);
const T0 = Date.parse("2026-12-28T10:00:00.000Z");
const pair = {
  challengeId: "10000000-0000-4000-8000-000000000099",
  epoch: 7,
  expiresAt: new Date(T0 + 60_000).toISOString(),
  revision: 3,
};
const link = (over: Partial<PersonalLinkView> = {}): PersonalLinkView => ({
  id: "10000000-0000-4000-8000-000000000001",
  status: "pairing",
  attention: null,
  masked: null,
  lastSyncAt: null,
  scope: "chosen",
  suggest: false,
  historyDays: 14,
  retentionDays: 14,
  allowSend: false,
  sendByWords: false,
  chosenCount: 0,
  historyState: "idle",
  revision: 3,
  settingsRevision: 1,
  ...over,
});
const flow = () => render(<LinkFlow language="es" onLinked={() => {}} onClose={() => {}} />);

beforeEach(() => {
  post.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("container and default method", () => {
  it("is a bottom sheet with the number tab first below 768 px", () => {
    Object.assign(media, { desktop: false, coarse: true });
    expect(linkLayout(media)).toEqual({ container: "sheet", method: "code", phoneHint: true });
    const html = flow();
    expect(html).toContain('data-container="sheet"');
    expect(html).toContain('data-side="bottom"');
    expect(html).toContain('data-testid="whatsapp-link-flow"');
    expect(html).toContain('data-method="code"');
    expect(html).toContain(es["flow.title"]);
    expect(html).toContain(es["flow.tabQr"]);
    expect(html).toContain(es["flow.tabCode"]);
    expect(html).toContain(es["flow.numberLabel"]);
  });

  it("is a dialog with the QR tab first at 1440 px with a fine pointer", () => {
    Object.assign(media, { desktop: true, coarse: false });
    expect(linkLayout(media)).toEqual({ container: "dialog", method: "qr", phoneHint: false });
    const html = flow();
    expect(html).toContain('data-container="dialog"');
    expect(html).toContain('data-method="qr"');
    expect(html).toContain(es["flow.qrStep1"]);
    expect(html).not.toContain(es["flow.qrOnPhone"]);
  });

  it("is a dialog with the number tab first at 768 px with a coarse pointer, and both tabs are there", () => {
    Object.assign(media, { desktop: true, coarse: true });
    expect(linkLayout(media)).toEqual({ container: "dialog", method: "code", phoneHint: false });
    const html = flow();
    expect(html).toContain('data-container="dialog"');
    expect(html).toContain('data-method="code"');
    expect(html.match(/role="tab"/g)?.length).toBe(2);
    expect(html).toContain("min-h-11");
  });

  it("returns focus to the opener when it closes", () => {
    expect(flow()).toContain('data-final-focus="opener"');
  });

  it("follows the tab: data-method changes with the tab action", () => {
    const qr = flowReducer(initialFlow("code"), { type: "tab", method: "qr" });
    expect(qr.method).toBe("qr");
    expect(qr.phase).toBe("idle");
  });
});

describe("the QR tab", () => {
  it("polls /me/whatsapp/qr, hides on blur, cancels the pair and offers a new code", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    post.mockResolvedValue(null);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const onHide = vi.fn();
    let ended = false;
    const stop = watchQr({
      basePath: PERSONAL_BASE,
      pair,
      onFrame: () => {},
      onHide: () => {
        ended = true;
        onHide();
      },
      isEnded: () => ended,
      win,
      doc,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(post.mock.calls[0]?.[0]).toBe("/api/v1/me/whatsapp/qr");
    win.dispatchEvent(new Event("blur"));
    expect(onHide).toHaveBeenCalledTimes(1);
    stop();
    await cancelPair(PERSONAL_BASE, pair);
    expect(post.mock.calls.at(-1)?.[0]).toBe("/api/v1/me/whatsapp/pair/cancel");

    const started = flowReducer(initialFlow("qr"), { type: "started", pair: { ...pair, method: "qr" } });
    const hidden = flowReducer(started, { type: "left", now: T0 + 1000 });
    expect(hidden.phase).toBe("hidden");
    expect(hidden.pair).toBeNull();
    const html = render(
      <QrPanelView
        language="es"
        phase="hidden"
        phoneHint={false}
        code={null}
        ready={false}
        onSwitch={() => {}}
        onNew={() => {}}
      />,
    );
    expect(html).not.toContain("<canvas");
    expect(html).toContain(es["flow.qrHidden"]);
    expect(html).toContain(es["flow.qrNew"]);
  });

  it("says why the server ended a pairing, not that the member left the window", async () => {
    const link = { attention: "unavailable" };
    expect(await qrFailure(async () => ({ link }) as never)).toBe("unavailable");
    expect(await qrFailure(async () => ({ link: { attention: null } }) as never)).toBe("failed");
    expect(await qrFailure(() => Promise.reject(new Error("offline")))).toBe("failed");
    const started = flowReducer(initialFlow("qr"), { type: "started", pair: { ...pair, method: "qr" } });
    expect(flowReducer(started, { type: "issue", issue: "unavailable" })).toMatchObject({ phase: "issue" });
    expect(es[issueView("unavailable", "qr").key]).not.toBe(es["flow.qrHidden"]);
  });

  it("calls a code past its deadline expired, not hidden", () => {
    const started = flowReducer(initialFlow("qr"), { type: "started", pair: { ...pair, method: "qr" } });
    const after = flowReducer(started, { type: "left", now: Date.parse(pair.expiresAt) + 1 });
    expect(after).toMatchObject({ phase: "issue", issue: "expired" });
    expect(issueView("expired", "qr")).toMatchObject({ key: "flow.expired", action: "flow.qrNew" });
  });

  it("keeps the pairing code on blur: only the QR is hidden when the page is left", () => {
    const started = flowReducer(initialFlow("code"), { type: "started", pair: { ...pair, method: "code" } });
    expect(flowReducer(started, { type: "left", now: T0 + 1000 })).toEqual(started);
  });

  it("points a phone to the number tab and shows the steps and the ready line", () => {
    const html = render(
      <QrPanelView
        language="es"
        phase="waiting"
        phoneHint
        code={<canvas />}
        ready
        onSwitch={() => {}}
        onNew={() => {}}
      />,
    );
    expect(html).toContain(es["flow.qrOnPhone"]);
    expect(html).toContain(es["flow.qrStep3"]);
    expect(html).toContain(es["flow.qrReady"]);
    expect(html).toContain("list-decimal");
    expect(html).toContain('role="status"');
    expect(html).toContain("motion-reduce:animate-none");
  });
});

describe("closing", () => {
  it("cancels an open pair on close and only then calls onClose; a linked pair is not cancelled", async () => {
    post.mockResolvedValue(null);
    const onClose = vi.fn();
    endFlow({ pair, linked: false, onClose });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe("/api/v1/me/whatsapp/pair/cancel");
    endFlow({ pair, linked: true, onClose });
    endFlow({ pair: null, linked: false, onClose });
    expect(post).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe("states", () => {
  it("maps the link to the pair status", () => {
    expect(personalPairStatus(link({ status: "connected" }), 3)).toBe("linked");
    expect(personalPairStatus(link({ status: "syncing" }), 3)).toBe("linked");
    expect(personalPairStatus(link(), 3)).toBe("pairing");
    expect(personalPairStatus(link({ revision: 4 }), 3)).toBe("stale");
    expect(personalPairStatus(link({ status: "attention", attention: "no_device_slot" }), 3)).toBe("lost");
    expect(personalPairStatus(null, 3)).toBe("stale");
  });

  it("words every failure with role=alert and the right button", () => {
    expect(attentionIssue("already_linked")).toBe("alreadyLinked");
    expect(attentionIssue("different_account")).toBe("alreadyLinked");
    expect(attentionIssue("no_device_slot")).toBe("noDeviceSlot");
    expect(attentionIssue("unavailable")).toBe("unavailable");
    expect(attentionIssue("expired")).toBe("expired");
    expect(attentionIssue("logout")).toBe("failed");
    const cases = [
      ["expired", "code", "flow.expired", "flow.getAnother"],
      ["alreadyLinked", "qr", "flow.alreadyLinked", "flow.retry"],
      ["noDeviceSlot", "qr", "flow.noDeviceSlot", "flow.retry"],
      ["unavailable", "qr", "flow.unavailable", "flow.retry"],
      ["failed", "code", "flow.failed", "flow.retry"],
      ["cooldown", "code", "flow.cooldown", "flow.getAnother"],
      ["numbers", "code", "flow.numbersLimit", "flow.useQr"],
      ["org", "code", "flow.orgLimit", "flow.getAnother"],
      ["tooMany", "code", "flow.tooMany", "flow.getAnother"],
      ["codeUnavailable", "code", "flow.codeUnavailable", "flow.useQr"],
      ["busy", "code", "flow.busy", "flow.retry"],
    ] as const;
    for (const [issue, method, key, action] of cases) {
      expect(issueView(issue, method)).toMatchObject({ key, action });
      const html = render(
        <IssueBlock language="es" issue={issue} method={method} locked={false} onAction={() => {}} />,
      );
      expect(html).toContain('role="alert"');
      expect(html).toContain(es[key]);
      expect(html).toContain(es[action]);
    }
    expect(issueView("off", "qr")).toMatchObject({ key: "card.off", action: null });
    expect(
      render(<IssueBlock language="es" issue="off" method="qr" locked={false} onAction={() => {}} />),
    ).not.toContain("<button");
  });

  it("holds the retry for 30 s when WhatsApp is unavailable and a minute after a cooldown", () => {
    expect(issueView("unavailable", "qr").lockMs).toBe(30_000);
    // Pairing by number down: the QR is offered at once instead.
    expect(issueView("codeUnavailable", "code")).toMatchObject({ action: "flow.useQr", lockMs: 0 });
    expect(issueView("cooldown", "code").lockMs).toBe(60_000);
    expect(issueView("failed", "qr").lockMs).toBe(0);
    const html = render(
      <IssueBlock language="es" issue="unavailable" method="qr" locked onAction={() => {}} />,
    );
    expect(html).toMatch(/<button[^>]* disabled=""/);
  });

  it("closes on linked with the toast and onLinked, and a lost link becomes its issue", () => {
    const notify = vi.fn();
    const onLinked = vi.fn();
    completeLink("es", onLinked, notify);
    expect(notify).toHaveBeenCalledWith(es["flow.linkedToast"]);
    expect(onLinked).toHaveBeenCalledTimes(1);
    const started = flowReducer(initialFlow("qr"), { type: "started", pair: { ...pair, method: "qr" } });
    expect(flowReducer(started, { type: "issue", issue: "noDeviceSlot" })).toMatchObject({
      phase: "issue",
      issue: "noDeviceSlot",
      pair: null,
    });
    expect(flowReducer(started, { type: "linked" })).toMatchObject({ phase: "linked" });
  });
});
