// ADR-0078 transition mode: a runtime without a protected signer pairs, stores and exchanges a v0.6.8 device token.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureLegacyTokenSource,
  exchangeLegacyToken,
  LegacyDeviceRefusedError,
  readLegacyDeviceToken,
} from "./legacy-device.js";
import { PairingError, pairByDeviceCode } from "./pair.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const home = mkdtempSync(join(tmpdir(), "ocw-legacy-"));
  dirs.push(home);
  return home;
};

const server = "https://ocw.example.com";
const deviceId = randomUUID();
const organizationId = randomUUID();
const deviceToken = `ocwd_${"a".repeat(43)}`;
const deviceCode = "D".repeat(43);

function stub(outcomes: Array<{ status: number; body: unknown }>) {
  const seen: Array<{ path: string; body: unknown; type: string | null }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ path, body, type: new Headers(init?.headers).get("content-type") });
    if (path === "/api/v1/devices/pairings")
      return Response.json({
        deviceCode,
        userCode: "ABCD-EFGH",
        verificationUri: "https://web.example.com/settings/devices",
        verificationUriComplete: "https://web.example.com/settings/devices?pair=ABCD-EFGH",
        expiresIn: 600,
        interval: 1,
      });
    const next = outcomes.shift() ?? { status: 400, body: { error: { code: "expired_token" } } };
    return Response.json(next.body, { status: next.status });
  }) as typeof fetch;
  return { seen, fetchFn };
}

describe("legacy pairing fallback", () => {
  it("pairs a device without a protected signer by device code and stores the token as v0.6.8 did", async () => {
    const home = scratch();
    const { seen, fetchFn } = stub([
      { status: 400, body: { error: { code: "authorization_pending" } } },
      {
        status: 200,
        body: {
          deviceId,
          organizationId,
          deviceToken,
          name: "rack-1",
          webUrl: "https://web.example.com",
          organizationName: "Acme",
          ownerName: "Ada",
        },
      },
    ]);
    const lines: string[] = [];
    const result = await pairByDeviceCode({
      home,
      serverUrl: server,
      name: "rack",
      fetchFn,
      sleep: async () => {},
      out: (l) => lines.push(l),
      warn: (l) => lines.push(l),
    });
    expect(result).toMatchObject({ deviceId, organizationId, name: "rack-1", serverUrl: server });
    expect(result.deviceKeyRef).toBeUndefined();
    expect(seen[0]).toMatchObject({
      path: "/api/v1/devices/pairings",
      type: "application/json",
      body: { name: "rack", platform: process.platform },
    });
    expect(seen.slice(1).every((s) => s.path === "/api/v1/devices/pairings/token")).toBe(true);
    expect(seen[1]?.body).toEqual({ deviceCode });
    const text = lines.join("\n");
    expect(text).toContain("ABCD-EFGH");
    expect(text).toContain("legacy transition mode");
    expect(text).not.toContain(deviceToken);
    expect(text).not.toContain(deviceCode);
    const tokenFile = join(home, "device-token");
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(deviceToken);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(join(home, "runtime.json"), "utf8"));
    expect(saved).toMatchObject({
      serverUrl: server,
      deviceId,
      organizationId,
      deviceName: "rack-1",
      webUrl: "https://web.example.com",
      pairedWith: { organization: "Acme", owner: "Ada" },
    });
    expect(saved.deviceKeyRef).toBeUndefined();
  });

  it.each([{ intent: "upgrade" as const }, { typedCode: "ABCD-EFGH" }])(
    "never falls back for %o",
    async (extra) => {
      const home = scratch();
      const { seen, fetchFn } = stub([]);
      await expect(
        pairByDeviceCode({ home, serverUrl: server, fetchFn, sleep: async () => {}, ...extra }),
      ).rejects.toThrow(/protected/i);
      expect(seen).toHaveLength(0);
    },
  );

  it("never re-pairs a device that holds a protected reference with a token", async () => {
    const home = scratch();
    writeFileSync(
      join(home, "runtime.json"),
      JSON.stringify({ serverUrl: server, deviceKeyRef: randomUUID(), deviceId, organizationId }),
      { mode: 0o600 },
    );
    const { seen, fetchFn } = stub([]);
    await expect(
      pairByDeviceCode({ home, serverUrl: server, fetchFn, sleep: async () => {} }),
    ).rejects.toThrow(/protected/i);
    expect(seen).toHaveLength(0);
    expect(existsSync(join(home, "device-token"))).toBe(false);
  });

  it("writes nothing when the owner denies or the server refuses legacy devices", async () => {
    for (const code of ["access_denied", "expired_token"]) {
      const home = scratch();
      const { fetchFn } = stub([{ status: 400, body: { error: { code } } }]);
      await expect(
        pairByDeviceCode({
          home,
          serverUrl: server,
          fetchFn,
          sleep: async () => {},
          warn: () => {},
          out: () => {},
        }),
      ).rejects.toBeInstanceOf(PairingError);
      expect(existsSync(join(home, "device-token"))).toBe(false);
      expect(existsSync(join(home, "runtime.json"))).toBe(false);
    }
  });
});

describe("legacy token source", () => {
  it("reads the environment first, then the named file, the configured path and the managed file", async () => {
    const home = scratch();
    const managed = join(home, "device-token");
    const other = join(home, "other-token");
    writeFileSync(managed, `${deviceToken}\n`, { mode: 0o600 });
    writeFileSync(other, `ocwd_${"b".repeat(43)}`, { mode: 0o600 });
    const env = { OCW_DEVICE_TOKEN: ` ocwd_${"c".repeat(43)} `, OCW_DEVICE_TOKEN_FILE: other };
    expect(await readLegacyDeviceToken(home, {}, captureLegacyTokenSource(env))).toBe(
      `ocwd_${"c".repeat(43)}`,
    );
    expect(await readLegacyDeviceToken(home, {}, { envFile: other })).toBe(`ocwd_${"b".repeat(43)}`);
    expect(await readLegacyDeviceToken(home, { deviceTokenPath: other }, {})).toBe(`ocwd_${"b".repeat(43)}`);
    expect(await readLegacyDeviceToken(home, {}, {})).toBe(deviceToken);
  });

  it("returns nothing for a missing, linked or malformed token", async () => {
    const home = scratch();
    expect(await readLegacyDeviceToken(home, {}, {})).toBeNull();
    const real = join(home, "real");
    writeFileSync(real, deviceToken, { mode: 0o600 });
    symlinkSync(real, join(home, "device-token"));
    expect(await readLegacyDeviceToken(home, {}, {})).toBeNull();
    writeFileSync(real, "short", { mode: 0o600 });
    expect(await readLegacyDeviceToken(home, { deviceTokenPath: real }, {})).toBeNull();
  });
});

describe("legacy token exchange", () => {
  const endpoint = `${server}/api/v1/devices/token`;
  it("exchanges the token for an unbound JWT with the token as Bearer", async () => {
    let auth: string | null = null;
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization");
      return Response.json({ token: "jwt-fixture", expiresAt });
    }) as typeof fetch;
    const issued = await exchangeLegacyToken(endpoint, deviceToken, AbortSignal.timeout(1000), fetchFn);
    expect(auth).toBe(`Bearer ${deviceToken}`);
    expect(issued).toEqual({ token: "jwt-fixture", expiresAtMs: Date.parse(expiresAt) });
  });

  it.each([401, 403])("reports HTTP %s as a refused legacy device", async (status) => {
    const fetchFn = (async () => Response.json({}, { status })) as unknown as typeof fetch;
    const failure = exchangeLegacyToken(endpoint, deviceToken, AbortSignal.timeout(1000), fetchFn);
    await expect(failure).rejects.toBeInstanceOf(LegacyDeviceRefusedError);
    await expect(failure).rejects.not.toThrow(deviceToken);
  });
});
