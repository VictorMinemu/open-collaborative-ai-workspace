import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { DeviceGrantRecoveryRequest } from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type ServiceKeyState, serviceDeviceKeys } from "../device-key-store.js";
import { rotateDeviceKey } from "../pair.js";
import { rotationPeer } from "../testing-key-rotation.js";
import {
  ACCOUNT_FILE_DIR,
  accountFileAuthority,
  accountFileControlProvider,
  accountFileProfile,
} from "./account-file-custody.js";

const posix = process.platform !== "win32" && typeof process.getuid === "function";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const origin = "https://ocw.example.test";
const unavailable = "Protected device key unavailable";

function home() {
  const root = mkdtempSync(join(tmpdir(), "ocw-custody-"));
  roots.push(root);
  const dir = join(root, ".ocw");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function bound(dir: string, deviceId = randomUUID()) {
  const authority = await accountFileAuthority({ home: dir, origin });
  const keys = serviceDeviceKeys(authority.context, authority.provider);
  const signer = await keys.prepare(1);
  const recovery: DeviceGrantRecoveryRequest = {
    organizationId: randomUUID(),
    ownerUserId: randomUUID(),
    clientId: "ocw-runtime",
    deviceId,
    generation: 1,
    fingerprint: signer.fingerprint,
    approvalId: randomUUID(),
  };
  await keys.remember(recovery);
  await keys.promote({
    organizationId: recovery.organizationId,
    deviceId,
    generation: 1,
    recoveryId: recovery.approvalId,
  });
  return { authority, keys, recovery };
}

describe.runIf(posix)("account-file key custody (ADR-0110)", () => {
  it("attests the runtime account with the same-account isolation, never root", () => {
    const profile = accountFileProfile();
    expect(profile).toEqual({
      manager: "none",
      account: userInfo().username,
      uid: process.getuid!(),
      kind: "account-file",
      isolation: "same-account",
    });
  });

  it("creates nothing until a key is prepared, then keeps it in 0600 files under a 0700 folder", async () => {
    const dir = home();
    const authority = await accountFileAuthority({ home: dir, origin });
    expect(await authority.provider.read(authority.context)).toBeNull();
    const { recovery } = await bound(dir);
    const custody = join(dir, ACCOUNT_FILE_DIR);
    expect(lstatSync(custody).mode & 0o7777).toBe(0o700);
    const files = readdirSync(custody).filter((name) => !name.endsWith(".lock"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const name of files) {
      const stat = lstatSync(join(custody, name));
      expect(stat.isFile() && (stat.mode & 0o7777) === 0o600 && stat.uid === process.getuid!()).toBe(true);
    }
    // The public reference stays stable across resolutions, and the active key opens and signs.
    const again = await accountFileAuthority({ home: dir, origin, reference: authority.context.reference });
    const keys = serviceDeviceKeys(again.context, again.provider);
    const { signer, recovery: active } = await keys.active();
    expect(active).toEqual(recovery);
    expect(signer.fingerprint).toBe(recovery.fingerprint);
    expect(await again.keyStatus!()).toBe("present");
    // No private key material is kept in the public state file.
    expect(readFileSync(join(custody, "state.json"), "utf8")).not.toContain("PRIVATE KEY");
  });

  it("refuses a different reference, a group-readable folder, a symlinked folder and a loose key file", async () => {
    const dir = home();
    const { authority } = await bound(dir);
    await expect(accountFileAuthority({ home: dir, origin, reference: randomUUID() })).rejects.toThrow(
      unavailable,
    );
    const custody = join(dir, ACCOUNT_FILE_DIR);
    const keys = () => serviceDeviceKeys(authority.context, authority.provider);

    chmodSync(custody, 0o750);
    await expect(keys().active()).rejects.toThrow(unavailable);
    chmodSync(custody, 0o700);
    await expect(keys().active()).resolves.toBeTruthy();

    const keyFile = readdirSync(custody).find((name) => name.startsWith("key-"))!;
    chmodSync(join(custody, keyFile), 0o644);
    await expect(keys().active()).rejects.toThrow(unavailable);
    expect(authority.provider.authorize(authority.context, randomUUID(), "0".repeat(64))).toBe(false);
    chmodSync(join(custody, keyFile), 0o600);

    // A symlinked custody folder is never followed, even to a folder with the right mode.
    const elsewhere = join(dir, "..", "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    rmSync(custody, { recursive: true });
    symlinkSync(elsewhere, custody);
    await expect(keys().active()).rejects.toThrow(unavailable);
    await expect(accountFileAuthority({ home: dir, origin })).rejects.toThrow(unavailable);
  });

  it("refuses a symlinked state file and never replaces it", async () => {
    const dir = home();
    const { authority } = await bound(dir);
    const custody = join(dir, ACCOUNT_FILE_DIR);
    const state = join(custody, "state.json");
    const copy = join(dir, "copy.json");
    writeFileSync(copy, readFileSync(state), { mode: 0o600 });
    rmSync(state);
    symlinkSync(copy, state);
    await expect(serviceDeviceKeys(authority.context, authority.provider).active()).rejects.toThrow(
      unavailable,
    );
    expect(lstatSync(state).isSymbolicLink()).toBe(true);
  });

  it("reports a lost key only when the active key file is gone", async () => {
    const dir = home();
    const { authority } = await bound(dir);
    const custody = join(dir, ACCOUNT_FILE_DIR);
    const keyFile = readdirSync(custody).find((name) => name.startsWith("key-"))!;
    rmSync(join(custody, keyFile));
    expect(await authority.keyStatus!()).toBe("lost");
    chmodSync(custody, 0o755);
    expect(await authority.keyStatus!()).toBe("locked");
  });

  it("writes atomically: a stale revision never overwrites a newer record", async () => {
    const dir = home();
    const { authority } = await bound(dir);
    const { provider, context } = authority;
    const current = (await provider.read(context)) as ServiceKeyState;
    expect(await provider.replace(context, randomUUID(), { ...current, revision: randomUUID() })).toBe(false);
    expect(((await provider.read(context)) as { revision: string }).revision).toBe(current.revision);
    const custody = join(dir, ACCOUNT_FILE_DIR);
    expect(readdirSync(custody).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("rotates the key and deletes the superseded key file", async () => {
    const dir = home();
    const serverUrl = "https://ocw.example.test";
    const { authority, recovery } = await bound(dir);
    writeFileSync(
      join(dir, "runtime.json"),
      JSON.stringify({
        serverUrl,
        deviceId: recovery.deviceId,
        organizationId: recovery.organizationId,
        deviceKeyRef: authority.context.reference,
        deviceName: "Ubuntu server",
      }),
      { mode: 0o600 },
    );
    const custody = join(dir, ACCOUNT_FILE_DIR);
    const before = readdirSync(custody).filter((name) => name.startsWith("key-"));
    const peer = rotationPeer(serverUrl, recovery);
    const result = await rotateDeviceKey({
      home: dir,
      serverUrl,
      fetchFn: peer.fetchFn,
      out: () => {},
      authority,
    });
    expect(result.generation).toBe(2);
    const after = readdirSync(custody).filter((name) => name.startsWith("key-"));
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]);
    const { recovery: active } = await serviceDeviceKeys(authority.context, authority.provider).active();
    expect(active.generation).toBe(2);
  });

  it("provisions and authorizes the local control record in the same folder", async () => {
    const dir = home();
    const control = accountFileControlProvider(dir);
    const scope = "a".repeat(64);
    expect(await control.readControl(scope)).toBeNull();
    const record = {
      revision: randomUUID(),
      scope,
      credential: {
        kind: "service-control-v1" as const,
        installationId: randomUUID(),
        generation: 1,
        token: "b".repeat(64),
      },
    };
    expect(await control.replaceControl(scope, null, record)).toBe(true);
    expect(await control.replaceControl(scope, null, { ...record, revision: randomUUID() })).toBe(false);
    expect(control.authorizeControl(scope, record.revision)).toBe(true);
    expect(control.authorizeControl(scope, randomUUID())).toBe(false);
    expect(control.authorizeControl("c".repeat(64), record.revision)).toBe(false);
    const file = join(dir, ACCOUNT_FILE_DIR, "control.json");
    expect(lstatSync(file).mode & 0o7777).toBe(0o600);
    chmodSync(file, 0o640);
    expect(control.authorizeControl(scope, record.revision)).toBe(false);
    await expect(control.readControl(scope)).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
  });
});
