import type { WorkSession, WorkSessionUsage } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PanelTabs, restoreSessionPanel } from "./session-panels";
import { SessionUsageIndicator, SessionUsagePanel, usageRetryRef } from "./session-usage";

const session = {
  runtime: "claude-code",
  settings: {
    effective: {
      model: "confirmed",
      contextWindow: 200000,
      effort: null,
      fastMode: null,
      fastModeState: null,
      fastModeReason: null,
      permissionMode: null,
      serviceTier: null,
      at: "2026-05-04T12:00:00.000Z",
    },
    requested: {},
    pending: false,
  },
} satisfies Pick<WorkSession, "runtime" | "settings">;
const observed: WorkSessionUsage = {
  inputTokens: 71,
  outputTokens: 20,
  cachedInputTokens: 12,
  reasoningTokens: 4,
  completeness: "aggregate",
  yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["aggregate", "unknown"] },
};
const render = (
  usage: WorkSessionUsage | undefined,
  source: Pick<WorkSession, "runtime" | "settings"> & Partial<Pick<WorkSession, "status">> = session,
) => ({
  button: renderToStaticMarkup(
    <SessionUsageIndicator session={source} usage={usage} open={false} onOpen={() => {}} />,
  ),
  panel: renderToStaticMarkup(<SessionUsagePanel session={source} usage={usage} />),
});
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("the authorized session usage projection", () => {
  it("names a single Context trigger and uses ledger totals without adding the marked subsets", () => {
    const { button, panel } = render(observed);
    expect(button).toContain('aria-expanded="false"');
    expect(button).toContain("Context");
    for (const output of [button, panel]) {
      expect(text(output)).toContain("91 tokens");
      expect(text(output)).toContain("200,000");
      expect(text(output)).toContain("Your cost");
      expect(output).not.toMatch(/\$|%|progressbar|aria-valuenow|107 tokens/);
    }
    expect(text(panel)).toMatch(/Input 71 .*Cached input 12 .*Output 20 .*Reasoning 4/);
    expect(text(panel)).toContain("Aggregate");
    expect(text(panel)).toContain("Unpriced");
    expect(text(panel)).toContain("Claude Code");
    expect(text(panel)).toContain("confirmed");
    expect(text(panel)).toContain("Live context use is unavailable");
  });
  it("separates measured zero from estimated spend and labels each coverage condition", () => {
    const { button, panel } = render({
      ...observed,
      completeness: "partial",
      yourCost: {
        costMicrosUsd: 0,
        estimatedMicrosUsd: 60,
        coverage: ["measured", "estimated", "partial", "subscription", "self_hosted", "unknown"],
      },
    });
    for (const output of [button, panel]) {
      expect(text(output)).toContain("$0 measured");
      expect(text(output)).toContain("$0.00006 estimated");
    }
    for (const label of ["Incomplete", "Subscription", "Self-hosted", "Unpriced"])
      expect(text(panel)).toContain(label);
  });
  it("does not put a withheld price or payer in visible, accessible or hover text", () => {
    const { button, panel } = render({ ...observed, yourCost: null });
    expect(button + panel).not.toMatch(/\$|measured|estimated|Your cost|payer/i);
    expect(text(panel)).toContain("Cost is unavailable");
    expect(text(button)).toContain("91 tokens");
  });
  it("keeps an absent reading, pending evidence and a reported zero distinct", () => {
    for (const value of [undefined, { ...observed, completeness: "unavailable" as const, yourCost: null }]) {
      const { button, panel } = render(value);
      for (const output of [button, panel]) {
        expect(text(output)).toContain("Usage unavailable");
        expect(text(output)).not.toMatch(/91 tokens|\$0/);
      }
    }
    const zero = {
      ...observed,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      yourCost: null,
    };
    expect(text(render({ ...zero, completeness: "empty" }).button)).toContain("No usage yet");
    expect(text(render({ ...zero, completeness: "pending" }).button)).toContain("Usage pending");
    expect(text(render({ ...zero, completeness: "recorded" }).button)).toContain("0 tokens");
    expect(text(render({ ...observed, completeness: "pending" }).panel)).toContain("91 tokens");
  });
  it("offers a manual detail refresh only when a receipt is still pending", () => {
    const panel = (usage: WorkSessionUsage) =>
      renderToStaticMarkup(<SessionUsagePanel session={session} usage={usage} onRetry={() => {}} />);
    expect(panel({ ...observed, completeness: "pending" })).toContain("Refresh usage");
    expect(
      panel({
        ...observed,
        yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["pending"] },
      }),
    ).toContain("Refresh usage");
    expect(panel(observed)).not.toContain("Refresh usage");
  });
  it("keeps the confirmed window and model until the runtime applies a request", () => {
    const requested = { model: "next-model", contextWindow: 1000000 };
    const pending = render(observed, {
      ...session,
      settings: { ...session.settings, requested, pending: true },
    });
    expect(text(pending.button)).toContain("200,000 window");
    expect(text(pending.button)).not.toContain("1,000,000");
    expect(text(pending.button)).toContain("Settings pending");
    expect(text(pending.panel)).toContain("Active model confirmed");
    expect(text(pending.panel)).toContain("Requested model next-model");
    expect(text(pending.panel)).toContain("Requested window 1,000,000 tokens");
    const effective = render(observed, {
      ...session,
      settings: {
        ...session.settings,
        requested,
        effective: { ...session.settings.effective, ...requested },
      },
    });
    expect(text(effective.panel)).toContain("Active model next-model");
    expect(text(effective.button)).toContain("1,000,000 window");
    expect(effective.panel + effective.button).not.toMatch(/Settings pending|Requested window|200,000/);
    const initial = render(undefined, {
      ...session,
      settings: { effective: null, requested, pending: true },
    });
    expect(text(initial.button)).toContain("Window unknown");
    expect(initial.button).not.toContain("1,000,000");
  });
  it("omits the window placeholder on failed startup and keeps confirmed usage visible", () => {
    const failed = { ...session, runtime: "codex", status: "failed" } as const;
    const { button } = render(undefined, { ...failed, settings: { ...failed.settings, effective: null } });
    expect(button).toContain("Context");
    expect(button).not.toContain("Window unknown");
    expect(text(render(observed, failed).button)).toContain("200,000 window");
  });
  it("marks pending price coverage without hiding a settled amount or inferring an estimate", () => {
    const mixed = render({
      ...observed,
      yourCost: { costMicrosUsd: 0, estimatedMicrosUsd: null, coverage: ["measured", "pending"] },
    });
    expect(text(mixed.button)).toContain("Receipts pending");
    expect(text(mixed.button)).toContain("$0 measured");
    expect(text(mixed.panel)).toContain("91 tokens");
    expect(mixed.button + mixed.panel).not.toMatch(/estimated|progressbar/i);
  });
  it("returns focus to the scroll region only if settlement removes the focused retry", () => {
    const focus = vi.fn();
    const ownerDocument: { activeElement: unknown } = { activeElement: null };
    const closest = vi.fn(() => ({ focus }));
    const button = { ownerDocument, closest } as unknown as HTMLButtonElement;
    const detach = usageRetryRef(button);
    ownerDocument.activeElement = button;
    detach?.();
    expect(closest).toHaveBeenCalledWith('[role="region"]');
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    const next = usageRetryRef(button);
    ownerDocument.activeElement = {};
    next?.();
    expect(focus).toHaveBeenCalledTimes(1);
  });
  it("uses the existing panel selector without saving a Context preference", () => {
    const html = renderToStaticMarkup(
      <PanelTabs
        tab="context"
        onTab={() => {}}
        queued={0}
        changesCount={0}
        browser={undefined}
        onClose={() => {}}
      >
        <SessionUsagePanel session={session} usage={observed} />
      </PanelTabs>,
    );
    expect(html).toContain('data-testid="context-heading"');
    expect(html).toContain('aria-label="Close panel"');
    expect(html).toMatch(/<div[^>]*role="region"[^>]*aria-label="Usage details"[^>]*tabindex="0"/i);
    expect(html).toContain("confirmed");
    expect(restoreSessionPanel("context", ["queue", "context"])).toBeNull();
  });
});
