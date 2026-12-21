import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LegacyUpgradeUnavailable, PairingError, upgradeLegacyDevice } from "../pair.js";
import { ACCOUNT_FILE_DIR, accountFileAuthority } from "./account-file-custody.js";

// ADR-0110: a v0.6.8 device binds its own key on start. Against a workspace that cannot take the bind, it stays
// exactly as it was: same token, same registration, at most one prepared key.
const posix = process.platform !== "win32" && typeof process.getuid === "function";
const TOKEN = `ocwd_${"T".repeat(43)}`;
const DEVICE_ID = "3f0c1a8e-6c55-4b8e-9d0e-0d3c6d8b9a11";
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

async function workspace(
  answer: (path: string, auth: string | undefined, body: string) => [number, unknown],
) {
  const seen: Array<{ path: string; auth?: string; body: string }> = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const path = req.url ?? "";
      seen.push({ path, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body });
      const [status, reply] = answer(path, req.headers.authorization, body);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function legacyHome(serverUrl: string) {
  const root = mkdtempSync(join(tmpdir(), "ocw-upgrade-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, ".ocw");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "device-token"), TOKEN, { mode: 0o600 });
  writeFileSync(join(home, "runtime.json"), JSON.stringify({ serverUrl, deviceId: DEVICE_ID }), {
    mode: 0o600,
  });
  return home;
}

describe.runIf(posix)("legacy self-upgrade on start (ADR-0110)", () => {
  it("keeps a device legacy when the workspace does not offer the bind, on every start", async () => {
    const api = await workspace(() => [404, { error: { code: "not_found" } }]);
    const home = legacyHome(api.url);
    const before = readFileSync(join(home, "runtime.json"), "utf8");
    for (let start = 0; start < 2; start++) {
      const authority = await accountFileAuthority({ home, origin: new URL(api.url).origin });
      await expect(
        upgradeLegacyDevice({ home, serverUrl: api.url, deviceId: DEVICE_ID, token: TOKEN, authority }),
      ).rejects.toBeInstanceOf(LegacyUpgradeUnavailable);
    }
    expect(readFileSync(join(home, "runtime.json"), "utf8")).toBe(before);
    expect(readFileSync(join(home, "device-token"), "utf8")).toBe(TOKEN);
    const keys = readdirSync(join(home, ACCOUNT_FILE_DIR)).filter((name) => name.startsWith("key-"));
    expect(keys.length).toBeLessThanOrEqual(1);
    // The token travels only as the bearer, never in a body.
    expect(api.seen.map((r) => r.path)).toEqual([
      "/api/v1/devices/legacy-upgrade/challenge",
      "/api/v1/devices/legacy-upgrade/challenge",
    ]);
    expect(api.seen.every((r) => r.auth === `Bearer ${TOKEN}` && !r.body.includes(TOKEN))).toBe(true);
  });

  it("refuses a challenge for a key it did not offer and saves nothing", async () => {
    const api = await workspace(() => [
      200,
      {
        version: 1,
        algorithm: "Ed25519",
        purpose: "upgrade",
        audience: "ocw-device",
        clientId: "ocw-runtime",
        origin: "http://127.0.0.1:1",
        fingerprint: "0".repeat(64),
        challengeId: "8a4f5a0e-2f43-4e8e-8a55-6f9b8f0c1d22",
        approvalId: "8a4f5a0e-2f43-4e8e-8a55-6f9b8f0c1d23",
        deviceId: DEVICE_ID,
        generation: 1,
        ownerUserId: "8a4f5a0e-2f43-4e8e-8a55-6f9b8f0c1d24",
        organizationId: "8a4f5a0e-2f43-4e8e-8a55-6f9b8f0c1d25",
        nonce: "n".repeat(43),
        expiresAt: Date.now() + 30_000,
      },
    ]);
    const home = legacyHome(api.url);
    const before = readFileSync(join(home, "runtime.json"), "utf8");
    const authority = await accountFileAuthority({ home, origin: new URL(api.url).origin });
    await expect(
      upgradeLegacyDevice({ home, serverUrl: api.url, deviceId: DEVICE_ID, token: TOKEN, authority }),
    ).rejects.toBeInstanceOf(PairingError);
    expect(api.seen).toHaveLength(1);
    expect(readFileSync(join(home, "runtime.json"), "utf8")).toBe(before);
    expect(readFileSync(join(home, "device-token"), "utf8")).toBe(TOKEN);
  });
});
