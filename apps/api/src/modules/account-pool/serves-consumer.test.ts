import { describe, expect, it } from "vitest";
import { servesConsumer, type UsableContext, usableFor } from "./selection";
import type { PoolAccountRow } from "./store";

/**
 * Who each pool account kind serves (PURE, 07.18 PD-18; 07.18.1 D-02, D-08, D-09): a `server_chatgpt` account serves
 * only the Work Zone on a device that announced the model proxy; every 07.18 kind keeps its rule whatever the device
 * announced.
 */

const NOW = new Date("2026-12-08T12:00:00.000Z");
const DEVICE = "00000000-0000-4000-8000-0000000000d1";
const OTHER = "00000000-0000-4000-8000-0000000000d2";

function row(over: Partial<PoolAccountRow>): PoolAccountRow {
  return {
    id: "00000000-0000-4000-8000-000000000a01",
    organizationId: "00000000-0000-4000-8000-000000000001",
    provider: "chatgpt",
    kind: "server_chatgpt",
    label: "Work",
    enabled: true,
    priority: 0,
    weight: 1,
    secretId: "00000000-0000-4000-8000-000000000501",
    deviceId: null,
    slotId: null,
    cellProfileId: null,
    origin: "admin",
    credentialState: "ok",
    planType: null,
    cooldownUntil: null,
    limitReason: null,
    lastUsedAt: null,
    wrrCurrent: 0,
    usage: null,
    usageAt: null,
    credentialExpiresAt: null,
    lastRefreshAt: null,
    refreshFailures: 0,
    needsSignInReason: null,
    expiryWarnedDays: null,
    createdBy: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    removedAt: null,
    ...over,
  };
}

type Ctx = Omit<UsableContext, "now">;
const workZone = (over: Partial<Ctx> = {}): Ctx => ({
  consumer: "work_zone",
  deviceId: DEVICE,
  scope: "all",
  ...over,
});
const bots: Ctx = { consumer: "bots", deviceId: null, scope: "all" };

describe("servesConsumer: server_chatgpt (07.18.1 D-08, D-09)", () => {
  const server = row({});

  it("serves the Work Zone on a device that announced the model proxy", () => {
    expect(servesConsumer(server, workZone({ modelProxy: true }))).toBe(true);
    expect(usableFor(server, { ...workZone({ modelProxy: true }), now: NOW })).toBe(true);
  });

  it("never serves a device without the model proxy (false or absent)", () => {
    expect(servesConsumer(server, workZone({ modelProxy: false }))).toBe(false);
    expect(servesConsumer(server, workZone())).toBe(false);
  });

  it("never serves the bots, even with modelProxy set", () => {
    expect(servesConsumer(server, bots)).toBe(false);
    expect(servesConsumer(server, { ...bots, modelProxy: true })).toBe(false);
  });

  it("a row whose provider is not chatgpt never serves", () => {
    expect(servesConsumer(row({ provider: "claude" }), workZone({ modelProxy: true }))).toBe(false);
  });

  it("a removed, disabled or needs_sign_in account serves nothing", () => {
    const ctx = workZone({ modelProxy: true });
    expect(servesConsumer(row({ removedAt: NOW.toISOString() }), ctx)).toBe(false);
    expect(servesConsumer(row({ enabled: false }), ctx)).toBe(false);
    expect(
      servesConsumer(row({ credentialState: "needs_sign_in", needsSignInReason: "refresh_failed" }), ctx),
    ).toBe(false);
  });

  it("a cooling account is not usable now", () => {
    const cooling = row({ cooldownUntil: new Date(NOW.getTime() + 60_000).toISOString() });
    expect(servesConsumer(cooling, workZone({ modelProxy: true }))).toBe(true);
    expect(usableFor(cooling, { ...workZone({ modelProxy: true }), now: NOW })).toBe(false);
  });
});

describe("servesConsumer: the 07.18 kinds are unchanged by modelProxy (regression)", () => {
  const proxyFlags = [undefined, false, true] as const;

  it.each(proxyFlags)("a Claude token follows its scope (modelProxy %s)", (modelProxy) => {
    const token = row({ provider: "claude", kind: "token" });
    expect(servesConsumer(token, workZone({ modelProxy }))).toBe(true);
    expect(servesConsumer(token, { ...bots, modelProxy })).toBe(true);
    expect(servesConsumer(token, workZone({ modelProxy, scope: "bots" }))).toBe(false);
    expect(servesConsumer(token, { ...bots, modelProxy, scope: "work_zone" })).toBe(false);
  });

  it.each(proxyFlags)(
    "a device slot serves only its own device's Work Zone (modelProxy %s)",
    (modelProxy) => {
      const slot = row({ kind: "device_slot", secretId: null, deviceId: DEVICE, slotId: "s1" });
      expect(servesConsumer(slot, workZone({ modelProxy }))).toBe(true);
      expect(servesConsumer(slot, workZone({ modelProxy, deviceId: OTHER }))).toBe(false);
      expect(servesConsumer(slot, { ...bots, modelProxy })).toBe(false);
    },
  );

  it.each(proxyFlags)("a cell profile serves only the bots (modelProxy %s)", (modelProxy) => {
    const cell = row({ kind: "cell_profile", secretId: null, cellProfileId: "openai:pool-1" });
    expect(servesConsumer(cell, { ...bots, modelProxy })).toBe(true);
    expect(servesConsumer(cell, workZone({ modelProxy }))).toBe(false);
  });
});

describe("servesConsumer: utility (ADR-0114)", () => {
  const utility: Ctx = { consumer: "utility", deviceId: null, scope: "all" };

  it("only a live, enabled, signed-in server-held ChatGPT account serves the API's own utility call", () => {
    expect(servesConsumer(row({}), utility)).toBe(true);
    expect(servesConsumer(row({ credentialState: "needs_sign_in" }), utility)).toBe(false);
    expect(servesConsumer(row({ enabled: false }), utility)).toBe(false);
    expect(usableFor(row({ cooldownUntil: "2026-12-08T13:00:00.000Z" }), { ...utility, now: NOW })).toBe(
      false,
    );
  });

  it("never a device's slot, a cell profile or a Claude token, whatever the scope", () => {
    expect(servesConsumer(row({ kind: "device_slot", deviceId: DEVICE, slotId: "s1" }), utility)).toBe(false);
    expect(servesConsumer(row({ kind: "cell_profile", cellProfileId: "p1" }), utility)).toBe(false);
    expect(servesConsumer(row({ provider: "claude", kind: "token" }), utility)).toBe(false);
  });
});
