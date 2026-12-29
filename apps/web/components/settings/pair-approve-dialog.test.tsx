import { isDeepStrictEqual } from "node:util";
import type { DeviceGrantReview, PairingRequestView } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { deviceListKey, requestPairingReview } from "@/lib/workzone-queries";
import { ServerSteps } from "./devices-settings";
import { PairCodeField, PairRequestDetails, pairErrorText, requestAge } from "./pair-approve-dialog";

/**
 * Settings › Devices › Pair a server (07.12-07, D-01…D-03, PD-14): what the owner sees before approving a server that
 * asked to join from its terminal (RFC 8628 §5.4 anti-phishing: the code to compare, the requested name, the platform,
 * where the request came from and how long ago, and the warning), the error copy for every refusal the API sends, and
 * the Server tab of Add a device. Pure rendering in node; the API decides who may look up, approve or deny.
 */

const NOW = Date.parse("2026-10-29T12:00:00.000Z");
const MIN = 60_000;

function request(over: Partial<PairingRequestView> = {}): PairingRequestView {
  return {
    userCode: "ABCD-EFGH",
    name: "rack-01",
    platform: "linux",
    runtimeVersion: "0.12.0",
    requestIp: "203.0.113.7",
    requestedAt: new Date(NOW - 2 * MIN).toISOString(),
    expiresAt: new Date(NOW + 8 * MIN).toISOString(),
    ...over,
  };
}

const details = (over: Partial<PairingRequestView> = {}, name = "rack-01") =>
  renderToStaticMarkup(
    <PairRequestDetails request={request(over)} now={NOW} name={name} onNameChange={() => undefined} />,
  );

describe("PairRequestDetails", () => {
  it("shows the code to compare, the name, the platform, the IP, the age and the warning", () => {
    const html = details();
    expect(html).toContain('data-testid="pair-request-code"');
    expect(html).toContain("ABCD-EFGH");
    expect(html).toContain("Check that the server shows the same code");
    expect(html).toMatch(
      /data-testid="pair-request-name"[^>]*value="rack-01"|value="rack-01"[^>]*data-testid="pair-request-name"/,
    );
    expect(html).toContain("Linux");
    expect(html).toContain("203.0.113.7");
    expect(html).toContain("2 min ago");
    expect(html).toContain("0.12.0");
    expect(html).toContain("Only approve a code you started yourself, on a computer you control.");
  });

  it("names macOS and Windows, and leaves out a missing IP or runtime version", () => {
    expect(details({ platform: "darwin" })).toContain("macOS");
    expect(details({ platform: "win32" })).toContain("Windows");
    const html = details({ requestIp: null, runtimeVersion: null });
    expect(html).not.toContain('data-testid="pair-request-ip"');
    expect(html).not.toContain('data-testid="pair-request-runtime"');
  });

  it("keeps the name the approver typed", () => {
    expect(details({}, "Build rack")).toContain('value="Build rack"');
  });
});

describe("requestAge", () => {
  const at = (ms: number) => new Date(NOW - ms).toISOString();
  it("reads just now, minutes, then hours", () => {
    expect(requestAge(at(10_000), NOW)).toBe("just now");
    expect(requestAge(at(MIN), NOW)).toBe("1 min ago");
    expect(requestAge(at(2 * MIN + 20_000), NOW)).toBe("2 min ago");
    expect(requestAge(at(9 * MIN), NOW)).toBe("9 min ago");
    expect(requestAge(at(125 * MIN), NOW)).toBe("2 h ago");
  });
  it("never says a request is from the future (clock skew)", () => {
    expect(requestAge(new Date(NOW + 30_000).toISOString(), NOW)).toBe("just now");
  });
});

describe("pairErrorText", () => {
  const err = (status: number, code: string) => new ApiRequestError(status, code, "server message");
  it("words each refusal the API sends", () => {
    expect(pairErrorText(err(404, "pairing_not_found"))).toBe(
      "This code is not valid or has expired. Check the code on the server, or run the command again.",
    );
    expect(pairErrorText(err(409, "already_decided"))).toBe("This request was already approved or denied.");
    expect(pairErrorText(err(403, "forbidden"))).toBe("You can't pair devices in this organization.");
    expect(pairErrorText(err(429, "rate_limited"))).toBe("Too many attempts. Wait a minute and try again.");
  });
  it("never echoes server or exception details and retains the network text", () => {
    expect(pairErrorText(err(500, "internal"))).not.toContain("server message");
    expect(pairErrorText(new Error("private details"))).not.toContain("private details");
    expect(pairErrorText(new ApiRequestError(0, "network_error", "x"))).toBe(
      "Can't reach the server. Check that the API is running.",
    );
  });
});

const owner = "01a11635-d6e7-7c87-9f17-0000000000a1",
  org = "01a11635-d6e7-7c87-9f17-0000000000a2";
const target = "01a11635-d6e7-7c87-9f17-0000000000d1";
const review = {
  reviewId: "01a11635-d6e7-7c87-9f17-0000000000a3",
  organizationId: org,
  ownerUserId: owner,
  clientId: "ocw-runtime",
  fingerprint: "a".repeat(64),
  machine: { name: "rack-01", platform: "linux" as const, runtimeVersion: "0.12.0" },
};
const replacement = {
  ...review,
  intent: "replace_lost_key" as const,
  deviceId: target,
  targetName: "Existing rack",
  generation: 7,
  nextGeneration: 8,
  oldFingerprint: "b".repeat(64),
};

describe("signed owner review", () => {
  it("distinguishes new, upgrade and replacement and presents the complete immutable machine, organization and both checksums", () => {
    const render = (grant: DeviceGrantReview) =>
      renderToStaticMarkup(
        <PairRequestDetails
          request={request({ review: grant })}
          now={NOW}
          name="Edited name"
          onNameChange={() => undefined}
          organization="Demo organization"
        />,
      );
    const first = render({ ...review, intent: "new" });
    for (const text of [
      "Pair a new device",
      "Demo organization",
      org,
      "rack-01",
      "ocw-runtime",
      review.fingerprint,
    ])
      expect(first.includes(text)).toBe(true);
    expect(first).not.toContain("Existing rack");
    const upgrade = render({
      ...review,
      intent: "upgrade",
      deviceId: target,
      targetName: "Existing rack",
      generation: 0,
      nextGeneration: 1,
    });
    expect(upgrade).toContain("Upgrade an existing device");
    expect(upgrade).toContain("Existing rack");
    const lost = render(replacement);
    for (const text of [
      "Replace a lost key",
      "Existing rack",
      target,
      review.fingerprint,
      replacement.oldFingerprint,
      "7 → 8",
      "immediately",
    ])
      expect(lost.includes(text)).toBe(true);
  });

  it("keeps the key checksum as optional details, never a required comparison (ADR-0110)", () => {
    const html = renderToStaticMarkup(
      <PairRequestDetails
        request={request({ review: { ...review, intent: "new" } })}
        now={NOW}
        name="rack-01"
        onNameChange={() => undefined}
        organization="Demo organization"
      />,
    );
    const details = html.slice(html.indexOf('data-testid="pair-key-details"'));
    expect(html).toMatch(/<details[^>]*data-testid="pair-key-details"/);
    expect(details).toContain(review.fingerprint);
    expect(details).toContain("Optional");
    expect(html).not.toContain("Compare the entire new key checksum");
    expect(html).toContain("Confirm the code and machine");
  });

  function prepare() {
    const qc = new QueryClient();
    const me = { user: { id: owner }, organization: { id: org }, sessionId: "session" };
    const device = { id: target, ownerUserId: owner, name: "Existing rack", revokedAt: null };
    const list = deviceListKey(org, owner, me.sessionId);
    qc.setQueryData(queryKeys.me, me);
    qc.setQueryData(list, { devices: [device] });
    const controller = new AbortController();
    const start = () => requestPairingReview(qc, "ABCDEFGH", controller.signal);
    return { qc, me, list, device, start, controller };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it.each(["approve", "deny"] as const)(
    "sends one immutable review on %s even if events overlap and never stores a code in Query",
    async (action) => {
      const { qc, start } = prepare();
      const response = request({ review: { ...replacement } });
      const send = vi.spyOn(api, "post").mockResolvedValueOnce(response).mockResolvedValue({ ok: true });
      const decision = await start();
      const first = decision.decide(action, "Edited name");
      await expect(decision.decide(action === "deny" ? "approve" : "deny", "other")).rejects.toThrow();
      await first;
      expect(send).toHaveBeenCalledTimes(2);
      const [url, options] = send.mock.calls[1]!;
      expect(url).toBe(`/api/v1/devices/pairings/${action}`);
      expect(
        isDeepStrictEqual(options?.body, {
          userCode: "ABCDEFGH",
          ...(action === "approve" ? { name: "Edited name" } : {}),
          review: replacement,
        }),
      ).toBe(true);
      expect(
        qc
          .getQueryCache()
          .getAll()
          .some((q) => JSON.stringify([q.queryKey, q.state]).includes("ABCD")),
      ).toBe(false);
      expect(qc.getMutationCache().getAll()).toHaveLength(0);
      qc.clear();
    },
  );
  it.each([
    "actor",
    "org",
    "session",
    "signed-out",
    "cancel",
    "expired",
    "other-owner",
    "renamed",
    "revoked",
  ])("drops a stale review before submit after %s", async (change) => {
    const { qc, me, start, controller, list, device } = prepare();
    const send = vi.spyOn(api, "post").mockResolvedValue(request({ review: replacement }));
    const decision = await start();
    if (change === "cancel") controller.abort();
    if (change === "signed-out") qc.clear();
    if (change === "expired") vi.setSystemTime(NOW + 9 * MIN);
    if (change === "session") qc.setQueryData(queryKeys.me, { ...me, sessionId: "new" });
    if (change === "actor") qc.setQueryData(queryKeys.me, { ...me, user: { id: "other" } });
    if (change === "org") qc.setQueryData(queryKeys.me, { ...me, organization: { id: "other" } });
    if (change === "other-owner") qc.setQueryData(list, { devices: [{ ...device, ownerUserId: "other" }] });
    if (change === "renamed") qc.setQueryData(list, { devices: [{ ...device, name: "changed" }] });
    if (change === "revoked") qc.setQueryData(list, { devices: [{ ...device, revokedAt: "now" }] });
    await expect(decision.decide("approve", "Edited name")).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    qc.clear();
  });
  it.each(["organization", "owner", "code", "machine", "generation", "checksum", "expired", "during-lookup"])(
    "does not present an inconsistent %s",
    async (change) => {
      const { qc, me, start } = prepare();
      const response = request({
        review: {
          ...replacement,
          ...(change === "organization" ? { organizationId: owner } : {}),
          ...(change === "owner" ? { ownerUserId: org } : {}),
          ...(change === "generation" ? { nextGeneration: 9 } : {}),
          ...(change === "checksum" ? { fingerprint: replacement.oldFingerprint } : {}),
        },
        ...(change === "machine" ? { name: "other" } : {}),
        ...(change === "code" ? { userCode: "ABCD-XXXX" } : {}),
        ...(change === "expired" ? { expiresAt: new Date(NOW).toISOString() } : {}),
      });
      vi.spyOn(api, "post").mockResolvedValue(response);
      const promise = start();
      if (change === "during-lookup") qc.setQueryData(queryKeys.me, { ...me, sessionId: "changed" });
      await expect(promise).rejects.toThrow();
      qc.clear();
    },
  );
});
describe("private pairing transport", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("blocks redirects and referrers on every owner pairing route", async () => {
    const send = vi.fn(async (_url: unknown, _opts?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", send);
    for (const path of ["enrollments", "pairings", "pairings/lookup", "pairings/approve", "pairings/deny"]) {
      await api.post(`/api/v1/devices/${path}`, { body: {} });
      expect(send.mock.calls.at(-1)?.[1]).toMatchObject({
        referrerPolicy: "no-referrer",
        cache: "no-store",
        redirect: "error",
      });
    }
  });
});

describe("PairCodeField", () => {
  it("is a named, unspelled, uppercase code field with Continue disabled until the code is valid", () => {
    const empty = renderToStaticMarkup(
      <PairCodeField value="" onChange={() => undefined} onSubmit={() => undefined} />,
    );
    expect(empty).toContain('data-testid="pair-code-input"');
    expect(empty).toContain('placeholder="XXXX-XXXX"');
    expect(empty).toContain('autoComplete="off"');
    expect(empty).toContain('spellCheck="false"');
    // A pasted code may carry spaces around it; a cap at the code's own length would cut its last symbols.
    expect(empty).toContain('maxLength="32"');
    expect(empty).toMatch(
      /data-testid="pair-code-continue"[^>]*disabled|disabled[^>]*data-testid="pair-code-continue"/,
    );
    const valid = renderToStaticMarkup(
      <PairCodeField value="ABCD-EFGH" onChange={() => undefined} onSubmit={() => undefined} />,
    );
    expect(valid).not.toMatch(
      /data-testid="pair-code-continue"[^>]*disabled=""|disabled=""[^>]*data-testid="pair-code-continue"/,
    );
  });
});

describe("ServerSteps (Add a device › Server)", () => {
  it("shows this workspace's install command, ocw-runtime setup, the code field and the requirements", () => {
    const html = renderToStaticMarkup(
      <ServerSteps apiUrl="https://ocw.example.com/" onContinue={() => undefined} />,
    );
    expect(html).toContain("curl -fsSL https://ocw.example.com/api/v1/runtime/install.sh | sh");
    expect(html).toContain('data-testid="server-install-command"');
    expect(html).toContain("ocw-runtime setup");
    expect(html).toContain('data-testid="server-setup-command"');
    expect(html).toContain("Enter the code the server shows:");
    expect(html).toContain('data-testid="pair-code-input"');
    expect(html).toContain("Needs Node 24 on the server. Linux or macOS.");
  });
});
