import { EventTypes, type PoolAlertList } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }));

const { onPoolAlertFrame, poolKeys } = await import("./account-pool-queries");

/**
 * Review LO-02: `account_pool.alert` frames are durable and replayed on reconnect, so a `needs_sign_in` frame for an
 * account that was fixed since must not raise a toast. The re-read alert list decides.
 */

const ACCOUNT = "0199a000-0000-7000-8000-0000000000a1";

function alerts(list: PoolAlertList["alerts"]): PoolAlertList {
  return { alerts: list };
}

const needsSignIn: PoolAlertList["alerts"][number] = {
  accountId: ACCOUNT,
  provider: "chatgpt",
  kind: "cell_profile",
  label: "Ops",
  reason: "needs_sign_in",
  needsSignInReason: "auth_failed",
  expiresAt: null,
  since: "2026-11-30T12:00:00.000Z",
};

const frame = { accountId: ACCOUNT, provider: "chatgpt", reason: "needs_sign_in" };

describe("onPoolAlertFrame", () => {
  beforeEach(() => {
    toastError.mockReset();
  });

  it("toasts a needed sign-in the re-read alert list still shows, naming the account", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.alerts, alerts([needsSignIn]));
    await onPoolAlertFrame(qc, EventTypes.accountPoolAlert, frame, () => undefined);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]?.[0]).toBe("Ops needs a new sign-in");
  });

  it("a replayed frame for an account that no longer needs a sign-in shows nothing", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.alerts, alerts([]));
    await onPoolAlertFrame(qc, EventTypes.accountPoolAlert, frame, () => undefined);
    const expiring = alerts([{ ...needsSignIn, provider: "claude", kind: "token", reason: "expires_soon" }]);
    qc.setQueryData(poolKeys.alerts, expiring);
    await onPoolAlertFrame(qc, EventTypes.accountPoolAlert, frame, () => undefined);
    expect(toastError).not.toHaveBeenCalled();
  });
});
