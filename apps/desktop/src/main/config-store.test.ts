import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigStore, type TokenCipher } from "./config-store";

// Reversible stand-in for safeStorage; the point is that the plaintext never hits the disk.
const cipher: TokenCipher = {
  isAvailable: () => true,
  encrypt: (s) => Buffer.from(`enc:${Buffer.from(s).toString("hex")}`),
  decrypt: (b) => Buffer.from(b.toString().slice(4), "hex").toString(),
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocw-cfg-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const workspace = {
  webUrl: "https://web.example.test",
  apiUrl: "https://api.example.test",
  deviceName: "Test laptop",
};

describe("protected desktop identity", () => {
  it("rechecks the active desktop control at each call without retaining a stale or locked authority", async () => {
    let locked = false;
    const holder = new ConfigStore(dir, { ...cipher, isAvailable: () => !locked });
    expect(holder.currentControlAuthority()).toBeNull();
    await holder.load();
    await holder.migrate();
    const first = holder.currentControlAuthority();
    expect(first?.generation).toBe(1);
    expect(await holder.sameControl(first)).toBe(true);
    locked = true;
    expect(holder.currentControlAuthority()).toBeNull();
    locked = false;
    const second = new ConfigStore(dir, cipher);
    await second.load();
    await second.unpair(async () => true);
    expect(holder.currentControlAuthority()).toBeNull();
    const rotated = second.currentControlAuthority();
    expect(rotated?.generation).toBe(2);
    expect(await second.sameControl(first)).toBe(false);
    expect(await second.sameControl(rotated)).toBe(true);
  });
  it("writes and reopens an encrypted pending key before pairing, promotes exactly once and keeps unrelated settings", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.load();
    await store.update({ ...workspace, quickChatShortcut: "alt-space" });
    const draft = await store.preparePairing({ ...workspace, intent: "new" });
    expect(store.paired).toBe(false);
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    const recovery = {
      approvalId: randomUUID(),
      organizationId: randomUUID(),
      ownerUserId: randomUUID(),
      deviceId: randomUUID(),
      clientId: "ocw-desktop",
      generation: 1,
      fingerprint: draft.signer.fingerprint,
    };
    await store.remember(draft.signer.fingerprint, recovery);
    const next = new ConfigStore(dir, cipher);
    await next.load();
    expect(next.identity().state).toBe("recovery");
    const recovered = await next.preparePairing({ ...workspace, intent: "new" });
    expect(recovered.signer.fingerprint === draft.signer.fingerprint).toBe(true);
    expect(recovered.recovery?.approvalId === recovery.approvalId).toBe(true);
    const binding = {
      organizationId: recovery.organizationId,
      deviceId: recovery.deviceId,
      generation: 1,
      recoveryId: recovery.approvalId,
    };
    await expect(next.promote(draft.signer.fingerprint, { ...binding, generation: 2 })).rejects.toThrow();
    await next.promote(draft.signer.fingerprint, binding);
    await expect(next.promote(draft.signer.fingerprint, binding)).rejects.toThrow();
    const again = new ConfigStore(dir, cipher);
    await again.load();
    expect(again.identity().state).toBe("signed");
    expect(again.config.quickChatShortcut).toBe("alt-space");
    expect(again.paired).toBe(true);
    expect(again.token()).toBeNull();
    const text = readFileSync(again.file, "utf8");
    expect(
      [draft.signer.fingerprint, draft.signer.publicKey, recovery.approvalId, "privateKey", "pkcs8"].some(
        (value) => text.includes(value),
      ),
    ).toBe(false);
    await expect(again.update({ apiUrl: "https://other.example.test" })).rejects.toThrow();
    await expect(again.preparePairing({ ...workspace, intent: "replace_lost_key" })).rejects.toThrow();
    await expect(
      again.setDevice({
        deviceId: recovery.deviceId,
        organizationId: recovery.organizationId,
        deviceName: "Test",
        token: "refused",
      }),
    ).rejects.toThrow();
  });

  it("keeps the previous encrypted record when locked or a round-trip fails", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.update(workspace);
    await store.setDevice({
      deviceId: randomUUID(),
      organizationId: randomUUID(),
      deviceName: workspace.deviceName,
      token: randomUUID(),
    });
    const before = readFileSync(store.file);
    for (const unusable of [
      { ...cipher, isAvailable: () => false },
      {
        ...cipher,
        decrypt: () => {
          throw new Error("protected detail");
        },
      },
    ]) {
      const next = new ConfigStore(dir, unusable);
      await next.load();
      expect(next.identity().state).toBe("locked");
      await expect(next.preparePairing({ ...workspace, intent: "upgrade" })).rejects.toThrow(
        /Secure storage/,
      );
      expect(readFileSync(next.file).equals(before)).toBe(true);
    }
  });

  it("refuses ambiguous legacy migration and leaves a damaged record untouched", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.update(workspace);
    await store.setDevice({
      deviceId: randomUUID(),
      organizationId: null,
      deviceName: workspace.deviceName,
      token: randomUUID(),
    });
    const before = readFileSync(store.file);
    await expect(store.preparePairing({ ...workspace, intent: "upgrade" })).rejects.toThrow();
    await expect(store.migrate()).rejects.toThrow();
    expect(readFileSync(store.file).equals(before)).toBe(true);
    writeFileSync(store.file, "{invalid");
    await store.load();
    expect(store.identity().state).toBe("locked");
    await expect(store.update(workspace)).rejects.toThrow();
    expect(readFileSync(store.file, "utf8") === "{invalid").toBe(true);
  });
});

describe("reopening protected storage", () => {
  async function legacy() {
    const store = new ConfigStore(dir, cipher);
    await store.update({
      ...workspace,
      onboarded: true,
      quickChatShortcut: "alt-space",
      lastAppVersion: "0.5.3",
    });
    await store.setDevice({
      deviceId: randomUUID(),
      organizationId: randomUUID(),
      deviceName: workspace.deviceName,
      token: randomUUID(),
    });
    return store;
  }

  it("distinguishes an absent backend, weak encryption and a locked account without changing any bytes", async () => {
    const old = await legacy();
    const before = readFileSync(old.file);
    for (const [failure, encryption] of [
      ["unavailable", { ...cipher, isAvailable: () => false }],
      [
        "locked",
        {
          ...cipher,
          decrypt: () => {
            throw new Error("Private system error");
          },
        },
      ],
    ] as const) {
      const next = new ConfigStore(dir, encryption);
      await next.load();
      expect(next.paired).toBe(true);
      expect(next.storageState()).toBe(failure);
      expect(next.identity().state).toBe("locked");
      expect(next.launchIdentity() === null).toBe(true);
      await expect(next.migrate()).rejects.toThrow(/Secure storage/);
      await expect(next.update({ onboarded: false })).rejects.toThrow();
      await expect(next.unpair()).rejects.toThrow();
      await expect(next.preparePairing({ ...workspace, intent: "new" })).rejects.toThrow();
      expect(readFileSync(next.file).equals(before)).toBe(true);
    }
  });

  // ADR-0078 transition mode: v0.6.8 stored its token with any available backend, including Linux's basic_text.
  // Keep that token usable so nobody is locked out, but never store a signed key there.
  it("keeps a v0.6.8 token usable on basic_text while refusing signed key storage there", async () => {
    const old = await legacy();
    const identity = old.launchIdentity();
    const weak = { ...cipher, backend: () => "basic_text" };
    const next = new ConfigStore(dir, weak);
    await next.load();
    expect(next.storageState()).toBe("legacy");
    await next.migrate();
    expect(next.storageState()).toBe("legacy");
    expect(next.identity().state).toBe("legacy");
    expect(JSON.stringify(next.launchIdentity()) === JSON.stringify(identity)).toBe(true);
    expect(next.currentControlAuthority()).not.toBeNull();
    const before = readFileSync(next.file);
    await expect(next.preparePairing({ ...workspace, intent: "upgrade" })).rejects.toThrow(/Secure storage/);
    expect(readFileSync(next.file).equals(before)).toBe(true);
    expect(next.storageState()).toBe("legacy");
    await next.unpair(async () => true);
    expect(next.storageState()).toBe("weak");
    expect(next.identity().state).toBe("locked");
    await expect(next.preparePairing({ ...workspace, intent: "new" })).rejects.toThrow(/Secure storage/);
  });

  it("still reports a fresh basic_text profile as weak and refuses to pair it", async () => {
    const next = new ConfigStore(dir, { ...cipher, backend: () => "basic_text" });
    await next.load();
    expect(next.storageState()).toBe("weak");
    expect(next.identity().state).toBe("locked");
    expect(next.launchIdentity()).toBeNull();
    await expect(next.preparePairing({ ...workspace, intent: "new" })).rejects.toThrow(/Secure storage/);
  });

  it("rejects incomplete and corrupt records without converting them into first enrollment", async () => {
    const next = new ConfigStore(dir, cipher);
    await next.load();
    expect(next.storageState()).toBe("unpaired");
    for (const text of [
      "{",
      "{}",
      '{"version":1,"encryptedToken":""}',
      '{"version":1,"encryptedToken":"%%%%"}',
      '{"version":2}',
      '{"version":1,"encryptedBinding":"dGVzdA=="}',
    ]) {
      writeFileSync(next.file, text);
      await next.load();
      expect(next.storageState()).toBe("corrupt");
      await expect(next.migrate()).rejects.toThrow();
      await expect(next.preparePairing({ ...workspace, intent: "new" })).rejects.toThrow();
      expect(readFileSync(next.file, "utf8") === text).toBe(true);
    }
  });

  it("migrates an accessible legacy record once, verifying the replacement before permitting a launch", async () => {
    const old = await legacy();
    const identity = old.launchIdentity();
    expect(identity?.kind).toBe("legacy");
    const before = readFileSync(old.file);
    let failed = false;
    const failing = new ConfigStore(dir, {
      ...cipher,
      decrypt: (bytes) => {
        if (!failed && !readFileSync(old.file).equals(before)) {
          failed = true;
          throw new Error("Access changed during migration");
        }
        return cipher.decrypt(bytes);
      },
    });
    await failing.load();
    await expect(failing.migrate()).rejects.toThrow(/Secure storage/);
    expect(failed).toBe(true);
    expect(readFileSync(old.file).equals(before)).toBe(true);
    const next = new ConfigStore(dir, cipher);
    await next.load();
    await next.migrate();
    expect(next.storageState()).toBe("legacy");
    expect(next.config.version).toBe(2);
    expect(next.config.quickChatShortcut).toBe("alt-space");
    expect(next.config.onboarded).toBe(true);
    expect(next.config.lastAppVersion).toBe("0.5.3");
    const after = readFileSync(next.file);
    const reopened = new ConfigStore(dir, cipher);
    await reopened.load();
    await reopened.migrate();
    expect(JSON.stringify(reopened.launchIdentity()) === JSON.stringify(identity)).toBe(true);
    expect(readFileSync(next.file).equals(after)).toBe(true);
    await expect(old.update({ onboarded: false })).rejects.toThrow();
    expect(readFileSync(next.file).equals(after)).toBe(true);
  });

  it("retains an interrupted candidate and its recovery binding across migration and unlock", async () => {
    const first = new ConfigStore(dir, cipher);
    const args = { ...workspace, intent: "new" as const };
    const draft = await first.preparePairing(args);
    expect(first.storageState()).toBe("pending");
    const reopened = new ConfigStore(dir, cipher);
    await reopened.load();
    await reopened.migrate();
    const resumed = await reopened.preparePairing(args);
    expect(resumed.signer.fingerprint === draft.signer.fingerprint).toBe(true);
    const recovery = {
      approvalId: randomUUID(),
      organizationId: randomUUID(),
      ownerUserId: randomUUID(),
      deviceId: randomUUID(),
      clientId: "ocw-desktop",
      generation: 1,
      fingerprint: draft.signer.fingerprint,
    };
    await reopened.remember(draft.signer.fingerprint, recovery);
    const bytes = readFileSync(first.file);
    let locked = true;
    const again = new ConfigStore(dir, {
      ...cipher,
      decrypt: (b) => {
        if (locked) throw new Error("locked");
        return cipher.decrypt(b);
      },
    });
    await again.load();
    expect(again.storageState()).toBe("locked");
    await expect(again.update({ lastAppVersion: "1.0.0" })).rejects.toThrow();
    expect(readFileSync(first.file).equals(bytes)).toBe(true);
    locked = false;
    expect(again.storageState()).toBe("recovery");
    const recovered = await again.preparePairing(args);
    expect(recovered.recovery?.approvalId === recovery.approvalId).toBe(true);
    await again.promote(draft.signer.fingerprint, { ...recovery, recoveryId: recovery.approvalId });
    expect(again.storageState()).toBe("signed");
    const mark = again.rejectionHandler();
    expect(again.storageState()).toBe("signed");
    await mark();
    expect(again.storageState()).toBe("revoked");
    const after = new ConfigStore(dir, cipher);
    await after.load();
    expect(after.storageState()).toBe("revoked");
    expect(after.launchIdentity() === null).toBe(true);
    await expect(after.preparePairing(args)).rejects.toThrow();
    await after.unpair(async () => true);
    await expect(
      after.setDevice({
        deviceId: randomUUID(),
        organizationId: randomUUID(),
        deviceName: workspace.deviceName,
        token: randomUUID(),
      }),
    ).rejects.toThrow();
    expect(after.storageState()).toBe("unpaired");
  });
});

describe("ConfigStore", () => {
  it("stores the token encrypted only, mode 0600, and round-trips it", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.load();
    expect(store.paired).toBe(false);
    await store.setDevice({
      deviceId: "d1",
      organizationId: "o1",
      deviceName: "Mac",
      token: "ocwdt_supersecret",
    });
    const raw = readFileSync(store.file, "utf8");
    expect(raw).not.toContain("ocwdt_supersecret");
    expect(statSync(store.file).mode & 0o777).toBe(0o600);

    const again = new ConfigStore(dir, cipher);
    await again.load();
    expect(again.paired).toBe(true);
    expect(again.token()).toBe("ocwdt_supersecret");
  });

  it("refuses to store a token without secure storage", async () => {
    const store = new ConfigStore(dir, { ...cipher, isAvailable: () => false });
    await expect(
      store.setDevice({ deviceId: "d", organizationId: null, deviceName: "m", token: "t".repeat(20) }),
    ).rejects.toThrow(/Secure storage/);
  });

  it("unpair forgets the token but keeps the server URL", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.update({ webUrl: "http://localhost:3000" });
    await store.setDevice({ deviceId: "d", organizationId: null, deviceName: "m", token: "t".repeat(20) });
    await store.unpair();
    expect(store.paired).toBe(false);
    expect(store.token()).toBeNull();
    expect(store.config.webUrl).toBe("http://localhost:3000");
  });

  it("keeps the AppImage's last file name (a plain name only) across a reload (07.13.1, Pitfall 6)", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.load();
    expect(store.config.lastAppImageName).toBeUndefined();
    await store.update({ webUrl: "http://localhost:3000" });
    await store.update({ lastAppImageName: "OCW-v0.5.2-linux-x86_64.AppImage" });
    const again = new ConfigStore(dir, cipher);
    await again.load();
    expect(again.config.lastAppImageName).toBe("OCW-v0.5.2-linux-x86_64.AppImage");

    // A path, or a name over 255 characters, is refused: the previous value stays.
    for (const bad of ["/home/me/OCW.AppImage", "..\\OCW.AppImage", "a/b", "x".repeat(256), ""]) {
      await again.update({ lastAppImageName: bad });
      expect(again.config.lastAppImageName, bad).toBe("OCW-v0.5.2-linux-x86_64.AppImage");
    }
    const third = new ConfigStore(dir, cipher);
    await third.load();
    expect(third.config.lastAppImageName).toBe("OCW-v0.5.2-linux-x86_64.AppImage");
  });

  // Review IN-07: the app's version at the last start, so the AppImage rename notice follows a real update only.
  it("keeps the app's last version (a plain version only) across a reload", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.load();
    expect(store.config.lastAppVersion).toBeUndefined();
    await store.update({ lastAppVersion: "0.5.3" });
    for (const bad of ["/opt/x", "v0.5.3", "0.5", "1.2.3; rm", "x".repeat(80)]) {
      await store.update({ lastAppVersion: bad });
      expect(store.config.lastAppVersion, bad).toBe("0.5.3");
    }
    const again = new ConfigStore(dir, cipher);
    await again.load();
    expect(again.config.lastAppVersion).toBe("0.5.3");
  });

  it("a stored AppImage name with a path is dropped on load, never the rest of the settings", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.update({ webUrl: "http://localhost:3000" });
    const { writeFileSync } = await import("node:fs");
    const raw = JSON.parse(readFileSync(store.file, "utf8")) as Record<string, unknown>;
    writeFileSync(store.file, JSON.stringify({ ...raw, lastAppImageName: "/opt/OCW.AppImage" }));
    await store.load();
    expect(store.config.lastAppImageName).toBeUndefined();
    expect(store.config.webUrl).toBe("http://localhost:3000");
  });

  it("survives a corrupt file", async () => {
    const store = new ConfigStore(dir, cipher);
    await store.update({ webUrl: "x" });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(store.file, "{nope");
    await store.load();
    expect(store.config.webUrl).toBeNull();
  });
});

it("keeps every v1 field and the encrypted token if the optional shortcut is malformed", async () => {
  const store = new ConfigStore(dir, cipher);
  await store.load();
  await store.setDevice({ deviceId: "d", organizationId: "o", deviceName: "Mac", token: "test-device" });
  await store.update({ webUrl: "https://example.test", onboarded: true, quickChatShortcut: "alt-space" });
  const saved = store.config;
  expect(saved.quickChatShortcut).toBe("alt-space");
  for (const value of [undefined, "Run bad input", true, "Control+X", null]) {
    writeFileSync(store.file, JSON.stringify({ ...saved, quickChatShortcut: value }));
    const next = new ConfigStore(dir, cipher);
    await next.load();
    expect(next.token()).toBe("test-device");
    expect(next.config).toEqual({ ...saved, quickChatShortcut: undefined });
  }
});

// ADR-0109: the update channel is this installation's own choice, stored beside the other desktop settings; an
// unreadable value is dropped on its own (the build's channel applies again), never the other settings.
it("stores the update channel per installation and drops only an unreadable one", async () => {
  const store = new ConfigStore(dir, cipher);
  await store.load();
  await store.setDevice({ deviceId: "d", organizationId: "o", deviceName: "Mac", token: "test-device" });
  await store.update({ webUrl: "https://example.test", updateChannel: "staging" });
  const again = new ConfigStore(dir, cipher);
  await again.load();
  expect(again.config.updateChannel).toBe("staging");
  await again.update({ updateChannel: "beta" as never });
  expect(again.config.updateChannel).toBe("staging");
  await again.update({ updateChannel: "stable" });
  expect(again.config.updateChannel).toBe("stable");
  const saved = again.config;
  for (const value of ["beta", 1, null, "Stable"]) {
    writeFileSync(again.file, JSON.stringify({ ...saved, updateChannel: value }));
    const next = new ConfigStore(dir, cipher);
    await next.load();
    expect(next.token()).toBe("test-device");
    expect(next.config).toEqual({ ...saved, updateChannel: undefined });
  }
});

it("keeps what was last seen of Open at login, and drops an unreadable record alone", async () => {
  const store = new ConfigStore(dir, cipher);
  await store.load();
  const loginItem = { offered: true, bootedAt: 1_800_000_000_000, version: "0.8.4", on: true };
  await store.update({ webUrl: "https://example.test", loginItem });
  expect(store.config.loginItem).toEqual(loginItem);
  await store.update({ loginItem: { ...loginItem, bootedAt: -1 } });
  expect(store.config.loginItem).toEqual(loginItem);
  const saved = JSON.parse(readFileSync(store.file, "utf8"));
  writeFileSync(store.file, JSON.stringify({ ...saved, loginItem: "yes" }));
  const again = new ConfigStore(dir, cipher);
  await again.load();
  expect(again.config).toEqual({ ...saved, loginItem: undefined });
});
