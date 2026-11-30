import { EventTypes, type MyPermissions, type PoolAlert, type PoolAlertList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onPoolAlertFrame, poolKeys } from "@/lib/account-pool-queries";
import { api } from "@/lib/api";
import { permissionKeys } from "@/lib/permissions";
import {
  alertKey,
  bannerHref,
  bannerText,
  bannerTone,
  PoolAlertBanner,
  PoolAlertBannerView,
  visibleAlerts,
} from "./pool-alert-banner";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/chat",
}));

/**
 * The admins' pool alert banner (07.13.1.1.1-08, D-08): on every page, one calm line while a pool account needs them,
 * with Reconnect to the very row and a dismiss; members never see it nor ask for it. Static markup in node, the
 * realtime handler against a real QueryClient and a mocked `api`.
 */

const OPS = "01a11635-d6e7-7c87-9f17-0000000000e1";
const MAIN = "01a11635-d6e7-7c87-9f17-0000000000e2";
const SINCE = "2026-11-30T08:00:00.000Z";
const EXPIRY = "2026-12-20T09:00:00.000Z";

function alert(over: Partial<PoolAlert> = {}): PoolAlert {
  return {
    accountId: OPS,
    provider: "chatgpt",
    kind: "cell_profile",
    label: "Ops",
    reason: "needs_sign_in",
    needsSignInReason: "refresh_failed",
    expiresAt: null,
    since: SINCE,
    ...over,
  };
}

const MAIN_SOON = alert({
  accountId: MAIN,
  provider: "claude",
  kind: "token",
  label: "Main",
  reason: "expires_soon",
  needsSignInReason: null,
  expiresAt: EXPIRY,
  since: EXPIRY,
});

const date = (iso: string) => `D(${iso.slice(0, 10)})`;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

function render(node: ReactElement, qc = new QueryClient()): string {
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

beforeEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast).mockReset();
});

describe("what the banner says (Task 1)", () => {
  it("names one account that needs a new sign-in and links to its row", () => {
    expect(bannerText([alert()], date)).toBe("ChatGPT account “Ops” needs a new sign-in");
    expect(bannerHref([alert()])).toBe(`/settings/account-pool#pool-account-${OPS}`);
  });

  it("names a Claude token that expires soon, with its date, and one that expired", () => {
    expect(bannerText([MAIN_SOON], date)).toBe("Claude account “Main” expires on D(2026-12-20)");
    expect(bannerText([{ ...MAIN_SOON, reason: "expired" }], date)).toBe("Claude account “Main” has expired");
  });

  it("counts two or more and links to the page", () => {
    expect(bannerText([alert(), MAIN_SOON], date)).toBe("2 pool accounts need attention");
    expect(bannerHref([alert(), MAIN_SOON])).toBe("/settings/account-pool");
  });

  it("is calm (warning) for an expiry ahead and destructive only when a sign-in or a new token is needed", () => {
    expect(bannerTone([MAIN_SOON])).toBe("warning");
    expect(bannerTone([alert()])).toBe("destructive");
    expect(bannerTone([{ ...MAIN_SOON, reason: "expired" }])).toBe("destructive");
    expect(bannerTone([MAIN_SOON, alert()])).toBe("destructive");
  });
});

describe("dismissing (Task 1)", () => {
  it("keys an alert by account, reason and time only", () => {
    expect(alertKey(alert())).toBe(`${OPS}:needs_sign_in:${SINCE}`);
  });

  it("hides a dismissed alert until its reason or time changes", () => {
    const dismissed = new Set([alertKey(alert())]);
    expect(visibleAlerts([alert(), MAIN_SOON], dismissed)).toEqual([MAIN_SOON]);
    const later = alert({ since: "2026-12-01T08:00:00.000Z" });
    expect(visibleAlerts([later], dismissed)).toEqual([later]);
    const expired = alert({ reason: "expired" });
    expect(visibleAlerts([expired], dismissed)).toEqual([expired]);
  });
});

describe("the banner (Task 1)", () => {
  it("is a status line with the sentence, Reconnect to the row and a named dismiss button", () => {
    const html = render(<PoolAlertBannerView alerts={[alert()]} formatDate={date} onDismiss={() => {}} />);
    expect(html).toContain('role="status"');
    expect(text(html)).toContain("ChatGPT account “Ops” needs a new sign-in");
    expect(html).toMatch(new RegExp(`<a[^>]*href="/settings/account-pool#pool-account-${OPS}"[^>]*>`));
    expect(text(html)).toContain("Reconnect");
    expect(html).toMatch(/<button[^>]*aria-label="Dismiss"/);
    expect(html).toContain('data-tone="destructive"');
  });

  it("wraps instead of overflowing on a phone and keeps 44 px targets there", () => {
    const html = render(<PoolAlertBannerView alerts={[MAIN_SOON]} formatDate={date} onDismiss={() => {}} />);
    const sentence = html.match(/<p[^>]*data-testid="pool-alert-text"[^>]*>/)?.[0] ?? "";
    expect(sentence).toContain("min-w-0");
    expect(sentence).toContain("line-clamp-2");
    expect(sentence).not.toMatch(/whitespace-nowrap|truncate/);
    expect(html.match(/<a[^>]*data-testid="pool-alert-reconnect"[^>]*>/)?.[0]).toContain("max-md:h-11");
    expect(html.match(/<button[^>]*aria-label="Dismiss"[^>]*>/)?.[0]).toContain("max-md:size-11");
    expect(html).toContain('data-tone="warning"');
  });

  it("renders labels as text, never HTML", () => {
    const html = render(
      <PoolAlertBannerView alerts={[alert({ label: "<b>x</b>" })]} formatDate={date} onDismiss={() => {}} />,
    );
    expect(html).not.toContain("<b>x</b>");
  });

  it("renders nothing without alerts", () => {
    expect(render(<PoolAlertBannerView alerts={[]} formatDate={date} onDismiss={() => {}} />)).toBe("");
  });
});

describe("who sees it (Task 1)", () => {
  function withPermissions(permissions: string[], alerts: PoolAlert[] = [alert()]): QueryClient {
    const qc = new QueryClient();
    qc.setQueryData(permissionKeys.mine, { permissions } as unknown as MyPermissions);
    qc.setQueryData<PoolAlertList>(poolKeys.alerts, { alerts });
    return qc;
  }

  it("an admin (provider.manage) sees the banner", () => {
    const html = render(<PoolAlertBanner />, withPermissions(["provider.manage"]));
    expect(text(html)).toContain("ChatGPT account “Ops” needs a new sign-in");
  });

  it("a member sees nothing and never asks for the alerts", () => {
    const html = render(<PoolAlertBanner />, withPermissions(["chat.read"]));
    expect(html).toBe("");
    expect(api.get).not.toHaveBeenCalled();
  });
});

describe("live alerts (Task 1)", () => {
  function primed(): QueryClient {
    const qc = new QueryClient();
    qc.setQueryData<PoolAlertList>(poolKeys.alerts, { alerts: [alert()] });
    qc.setQueryData(poolKeys.view, { claude: {}, chatgpt: {} });
    return qc;
  }

  it("refreshes the alerts and the pool view and shows one toast with Reconnect for a needed sign-in", async () => {
    const qc = primed();
    const onReconnect = vi.fn();
    await onPoolAlertFrame(
      qc,
      EventTypes.accountPoolAlert,
      { accountId: OPS, provider: "chatgpt", reason: "needs_sign_in" },
      onReconnect,
    );
    expect(qc.getQueryState(poolKeys.alerts)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(poolKeys.view)?.isInvalidated).toBe(true);
    expect(toast.error).toHaveBeenCalledTimes(1);
    const [message, opts] = vi.mocked(toast.error).mock.calls[0] ?? [];
    expect(message).toBe("Ops needs a new sign-in");
    const action = (opts as { action: { label: string; onClick: () => void } }).action;
    expect(action.label).toBe("Reconnect");
    action.onClick();
    expect(onReconnect).toHaveBeenCalledWith(OPS);
  });

  it("names an account it does not know yet in general words", async () => {
    const qc = new QueryClient();
    await onPoolAlertFrame(
      qc,
      EventTypes.accountPoolAlert,
      { accountId: MAIN, provider: "claude", reason: "needs_sign_in" },
      () => {},
    );
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("A pool account needs a new sign-in");
  });

  it("refreshes without a toast when the account is usable again or only expires", async () => {
    for (const reason of ["resolved", "expires_soon"] as const) {
      const qc = primed();
      await onPoolAlertFrame(
        qc,
        EventTypes.accountPoolAlert,
        { accountId: OPS, provider: "chatgpt", reason },
        () => {},
      );
      expect(qc.getQueryState(poolKeys.alerts)?.isInvalidated).toBe(true);
    }
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("ignores other events and frames that are not the strict payload", async () => {
    const qc = primed();
    await onPoolAlertFrame(
      qc,
      EventTypes.accountPoolAlert,
      { accountId: OPS, reason: "needs_sign_in", x: 1 },
      () => {},
    );
    await onPoolAlertFrame(qc, "agent.updated", { accountId: OPS }, () => {});
    expect(qc.getQueryState(poolKeys.alerts)?.isInvalidated).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
