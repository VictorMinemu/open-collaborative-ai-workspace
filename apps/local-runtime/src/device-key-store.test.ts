import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DeviceGrantBinding, DeviceGrantRecoveryRequest } from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  binding,
  enrollment,
  nowMs,
} from "../../../packages/contracts/src/device-proof-vectors.test-fixture";
import { CodexRuntime } from "./codex/codex-runtime.js";
import { discardLegacyDeviceEnvironment, loadConfig, RuntimeConfigSchema } from "./config.js";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyContext,
  type ServiceKeyState,
  serviceDeviceKeys,
} from "./device-key-store.js";
import { rotateDeviceKey } from "./pair.js";
import { createShutdownGuard, selfUpdateExit } from "./service/hand-over.js";
import { createServiceManager } from "./service/index.js";
import { readGeneratedLaunchdPlist, renderLaunchdPlist } from "./service/launchd.js";
import { renderSystemdUnit } from "./service/systemd.js";
import { harness, NODE } from "./service/test-harness.js";
import { applyServiceEnv } from "./service-env.js";
import { rotationPeer } from "./testing-key-rotation.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const context: ServiceKeyContext = {
  ...binding,
  manager: "systemd-user",
  account: "runtime",
  uid: 1501,
  reference: randomUUID(),
};
const deviceId = randomUUID();
const unavailable = "Protected device key unavailable";
const canary = "synthetic-provider-message-must-stay-private";
function approval(fingerprint: string, generation = 1): DeviceGrantRecoveryRequest {
  return {
    organizationId: enrollment.organizationId,
    ownerUserId: enrollment.ownerUserId,
    clientId: binding.clientId,
    deviceId,
    generation,
    approvalId: randomUUID(),
    fingerprint,
  };
}
function confirmed(p: DeviceGrantRecoveryRequest): DeviceGrantBinding {
  return {
    organizationId: p.organizationId,
    deviceId: p.deviceId,
    generation: p.generation,
    recoveryId: p.approvalId,
  };
}

// Synthetic protected provider. The fixture supervisor retains a wrapping key across
// service restarts. Its directory is intentionally readable by the same-account child.
function lab(scope: ServiceKeyContext = context) {
  const home = mkdtempSync(join(tmpdir(), "ocw-service-signing-"));
  roots.push(home);
  const wrappingKey = randomBytes(32);
  const record = join(home, "protected-index");
  const control = {
    locked: false,
    failSave: false,
    failRead: false,
    failCommit: false,
    unacknowledged: false,
    retired: 0,
  };
  const profile = {
    manager: scope.manager,
    uid: scope.uid,
    account: scope.account,
    kind: scope.manager === "launchd" ? "restricted-keychain" : "systemd-encrypted",
    isolation: "restricted-helper",
  } as const;
  const read = (): ServiceKeyState | null =>
    existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null;
  const slot = (id: string) => join(home, id);
  function restart(profileOverride: Record<string, unknown> = {}): ProtectedDeviceProvider {
    const slots = protectedSignerSlots((_scope, id) => ({
      async save(key: KeyObject) {
        if (control.failSave || control.locked) throw new Error(canary);
        const bytes = key.export({
          format: "der",
          type: "pkcs8",
          cipher: "aes-256-cbc",
          passphrase: wrappingKey,
        });
        writeFileSync(slot(id), bytes, { mode: 0o600, flag: "wx" });
      },
      async load() {
        if (control.failRead || control.locked) throw new Error(canary);
        return createPrivateKey({
          key: readFileSync(slot(id)),
          format: "der",
          type: "pkcs8",
          passphrase: wrappingKey,
        });
      },
    }));
    return {
      ...slots,
      attest: async () => {
        if (control.locked) throw new Error(canary);
        return { ...profile, ...profileOverride };
      },
      read: async () => read(),
      authorize(_scope, id, fingerprint) {
        if (control.locked || control.failRead) throw new Error(canary);
        const current = read();
        if (current?.pending?.id !== id && current?.active?.id !== id) return false;
        const key = createPrivateKey({
          key: readFileSync(slot(id)),
          format: "der",
          type: "pkcs8",
          passphrase: wrappingKey,
        });
        const raw = createPublicKey(key).export({ format: "jwk" }).x!;
        return createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex") === fingerprint;
      },
      async replace(_scope, expected, next, retireId) {
        if (control.failCommit || control.locked) throw new Error(canary);
        if ((read()?.revision ?? null) !== expected) return false;
        writeFileSync(`${record}.new`, JSON.stringify(next), { mode: 0o600 });
        renameSync(`${record}.new`, record);
        if (retireId) {
          rmSync(slot(retireId));
          control.retired++;
        }
        if (control.unacknowledged) throw new Error(canary);
        return true;
      },
    };
  }
  const open = (override: Record<string, unknown> = {}) => serviceDeviceKeys(scope, restart(override));
  return { home, open, restart, read, slot, control };
}

// A real coding child, launched by the production Codex app-server path using a disposable executable.
// The child knows the fixture path and runs as this very user. Its report contains booleans only.
async function checkChild(fixture: ReturnType<typeof lab>, env: NodeJS.ProcessEnv = {}) {
  const marker = join(fixture.home, "provider-marker");
  writeFileSync(marker, canary);
  const fd = openSync(marker, "r");
  const identity = fstatSync(fd);
  rmSync(marker);
  const path = join(fixture.home, "test-codex.cjs");
  const result = join(fixture.home, "child-result");
  const slotId = fixture.read()!.pending!.id;
  const previous = process.env;
  try {
    writeFileSync(
      path,
      `#!/usr/bin/env node
const fs=require("node:fs"),crypto=require("node:crypto"),path=require("node:path");
const bytes=fs.readFileSync(path.join(__dirname,"${slotId}"));
let inherited=false, usable=false;
try{
  const s=fs.fstatSync(${fd});
  inherited=s.ino===${identity.ino}&&s.dev===${identity.dev};
}catch{}
try{
 const key=crypto.createPrivateKey({format:"der",type:"pkcs8",key:bytes,passphrase:Buffer.alloc(32)});
 usable=crypto.sign(null,Buffer.from("synthetic"),key).length>0;
}catch{}
fs.writeFileSync(path.join(__dirname,"child-result"),JSON.stringify({
  same:process.getuid()===${process.getuid?.()}, readable:bytes.length>0, usable,inherited,
  authority:Object.keys(process.env).some(k=>k.startsWith("OCW_")||k.includes("CREDENTIALS_DIRECTORY")||k.includes("SIGNER")),
  argv:process.argv.some(a=>a.includes("${slotId}")),
}));
`,
      { mode: 0o700 },
    );
    process.env = { HOME: fixture.home, PATH: dirname(process.execPath), OCW_DEVICE_KEY: canary, ...env };
    const runtime = new CodexRuntime({
      codexPath: path,
      detect: async () => ({ id: "codex", installed: true, version: "0.160.0", loggedIn: true }),
    });
    await runtime.catalog();
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({
      same: true,
      readable: true,
      usable: false,
      inherited: false,
      authority: false,
      argv: false,
    });
  } finally {
    process.env = previous;
    closeSync(fd);
  }
}
it("keeps the protected key unusable by the actual same-account coding child", async () => {
  const fixture = lab();
  await fixture.open().prepare();
  await checkChild(fixture);
});

const macScope: ServiceKeyContext = { ...context, manager: "launchd", uid: 501, account: "alice" };
async function activate(fixture: ReturnType<typeof lab>) {
  const keys = fixture.open();
  const signer = await keys.prepare();
  const receipt = approval(signer.fingerprint);
  await keys.remember(receipt);
  await keys.promote(confirmed(receipt));
  return receipt;
}

describe("restricted service signers", () => {
  it("refuses publication and service rendering when an entry opens but the authority refuses signing", async () => {
    const fixture = lab(macScope);
    const provider = { ...fixture.restart(), authorize: () => false };
    const denied = serviceDeviceKeys(macScope, provider);
    await expect(denied.prepare()).rejects.toThrow(unavailable);
    const receipt = await activate(fixture);
    await expect(denied.active()).rejects.toThrow(unavailable);
    await expect(denied.serviceCredential()).rejects.toThrow(unavailable);
    expect((await fixture.open().active()).recovery).toEqual(receipt);
  });

  it("never retires a user-managed external key when independently confirmed rotation completes", async () => {
    const fixture = lab({ ...context, manager: "none" });
    const store = fixture.open({ kind: "restricted-signer" });
    const first = approval((await store.prepare()).fingerprint);
    await store.remember(first);
    await store.promote(confirmed(first));
    const previous = fixture.slot(fixture.read()!.active!.id);
    const next = approval((await store.prepare(2)).fingerprint, 2);
    await store.remember(next);
    await store.promote(confirmed(next));
    await store.retire(confirmed(next));
    expect(fixture.control.retired).toBe(0);
    expect(existsSync(previous)).toBe(true);
    expect((await store.active()).recovery).toEqual(next);
  });
  it.each([context, macScope])(
    "blocks even a previously opened signer while its entry is locked or replaced on $manager",
    async (scope) => {
      const fixture = lab(scope);
      const receipt = await activate(fixture);
      const access = await fixture.open().active();
      const challenge = { ...enrollment, fingerprint: receipt.fingerprint };
      const sign = () => access.signer.signEnrollment(challenge, nowMs);
      const proof = sign();
      fixture.control.locked = true;
      await expect(fixture.open().active()).rejects.toThrow(unavailable);
      await expect(fixture.open().prepare(2)).rejects.toThrow(unavailable);
      expect(sign).toThrow(unavailable);
      fixture.control.locked = false;
      const source = fixture.slot(fixture.read()!.active!.id);
      const original = readFileSync(source);
      await fixture.open().prepare(2);
      const candidate = fixture.slot(fixture.read()!.pending!.id);
      writeFileSync(source, readFileSync(candidate));
      await expect(fixture.open().active()).rejects.toThrow(unavailable);
      expect(sign).toThrow(unavailable);
      rmSync(source);
      await expect(fixture.open().active()).rejects.toThrow(unavailable);
      expect(sign).toThrow(unavailable);
      writeFileSync(source, original, { mode: 0o600 });
      expect(
        (await fixture.open().active()).signer.signEnrollment(challenge, nowMs).signature === proof.signature,
      ).toBe(true);
      expect(fixture.read()!.active!.generation).toBe(1);
    },
  );

  it("retains the committed key and candidate across failed promotion and an interrupted reply", async () => {
    const fixture = lab(macScope);
    const first = await activate(fixture);
    const old = (await fixture.open().active()).signer;
    const keys = fixture.open();
    const next = await keys.prepare(2);
    const receipt = approval(next.fingerprint, 2);
    for (const change of [
      { generation: 3 },
      { ownerUserId: randomUUID() },
      { organizationId: randomUUID() },
      { deviceId: randomUUID() },
      { fingerprint: first.fingerprint },
    ]) {
      await expect(keys.remember({ ...receipt, ...change })).rejects.toThrow(unavailable);
    }
    await keys.remember(receipt);
    await expect(keys.remember({ ...receipt, approvalId: randomUUID() })).rejects.toThrow(unavailable);
    fixture.control.failCommit = true;
    await expect(keys.promote(confirmed(receipt))).rejects.toThrow(unavailable);
    fixture.control.failCommit = false;
    expect((await fixture.open().active()).recovery).toEqual(first);
    expect((await fixture.open().pending()).recovery).toEqual(receipt);
    fixture.control.unacknowledged = true;
    await expect(keys.promote(confirmed(receipt))).rejects.toThrow(unavailable);
    fixture.control.unacknowledged = false;
    await fixture.open().promote(confirmed(receipt));
    expect((await fixture.open().active()).recovery).toEqual(receipt);
    await expect(keys.pending()).rejects.toThrow(unavailable);
    expect(() => old.signEnrollment({ ...enrollment, fingerprint: first.fingerprint }, nowMs)).toThrow(
      unavailable,
    );
    const stale = fixture.slot(fixture.read()!.previous!.id);
    await expect(keys.retire(confirmed(first))).rejects.toThrow(unavailable);
    await expect(keys.prepare(3)).rejects.toThrow(unavailable);
    expect(existsSync(stale)).toBe(true);
    await keys.retire(confirmed(receipt));
    await keys.retire(confirmed(receipt));
    expect(fixture.control.retired).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect((await fixture.open().active()).recovery).toEqual(receipt);
  });

  it("gives only one contender a publishable key on simultaneous first pairing", async () => {
    const fixture = lab(macScope);
    const settled = await Promise.allSettled([fixture.open().prepare(), fixture.open().prepare()]);
    const winners = settled.filter((result) => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect((await fixture.open().pending()).signer.fingerprint === winners[0]!.value.fingerprint).toBe(true);
  });

  it("refuses a generic or wrong-account LaunchAgent and survives updater handover under its own account", async () => {
    const fixture = lab(macScope);
    for (const invalid of [
      { uid: 502 },
      { account: "another" },
      { kind: "restricted-signer" },
      { kind: "systemd-encrypted" },
      { isolation: "same-user" },
    ]) {
      await expect(fixture.open(invalid).prepare()).rejects.toThrow(unavailable);
    }
    const first = await activate(fixture);
    const credential = await fixture.open().serviceCredential();
    const machine = harness({
      platform: "darwin",
      exec: (args) =>
        args[1] === "print"
          ? { stdout: "gui/501/org.ocw.runtime = {\n\tstate = running\n\tpid = 2030\n}\n" }
          : {},
    });
    try {
      const args = {
        nodePath: NODE,
        bundlePath: "/Users/alice/.ocw/runtime/current/ocw-runtime.mjs",
        workingDirectory: "/Users/alice",
        path: "/opt/node/bin:/usr/bin:/bin",
        logFile: "/Users/alice/.ocw/logs/runtime.log",
      };
      const signer = { credential, uid: 501, account: "alice" };
      const plist = renderLaunchdPlist({ ...args, signer });
      expect(() => renderLaunchdPlist({ ...args, signer: { ...signer, uid: 502 } })).toThrow(unavailable);
      expect(() => renderLaunchdPlist({ ...args, signer: { ...signer, account: "other" } })).toThrow(
        unavailable,
      );
      expect(readGeneratedLaunchdPlist(plist)?.restartsOnUpdateExit).toBe(true);
      const manager = createServiceManager(machine.deps);
      expect((await manager.install({ manager: "launchd" })).ok).toBe(true);
      expect(
        readFileSync(machine.at("/Users/alice/Library/LaunchAgents/org.ocw.runtime.plist"), "utf8"),
      ).toBe(plist);
      const calls: string[] = [];
      await selfUpdateExit({
        guard: createShutdownGuard(),
        stop: async () => {
          calls.push("stop");
        },
        exit: (code) => {
          calls.push(String(code));
        },
      })(75);
      expect(calls).toEqual(["stop", "75"]);
      expect((await fixture.open().active()).recovery).toEqual(first);
      expect((await fixture.open().serviceCredential()).reference).toBe(credential.reference);
      const output = JSON.stringify({ plist, calls: machine.calls, lines: machine.lines });
      for (const value of [credential.reference, canary, first.fingerprint, first.approvalId])
        expect(output.includes(value)).toBe(false);
    } finally {
      machine.cleanup();
    }
  });

  it("keeps protected credentials and directory hints out of service.env, diagnostics and child processes", async () => {
    const fixture = lab(macScope);
    await fixture.open().prepare();
    const keys = [
      "OCW_DEVICE_KEY",
      "OCW_DEVICE_PRIVATE_KEY",
      "OCW_DEVICE_KEY_REF",
      "OCW_DEVICE_SIGNER_FD",
      "OCW_SIGNER_SOCKET",
      "CREDENTIALS_DIRECTORY",
      "ENCRYPTED_CREDENTIALS_DIRECTORY",
    ];
    writeFileSync(
      join(fixture.home, "service.env"),
      [...keys.map((key) => `${key}=${canary}`), "COLOR=blue"].join("\n"),
      { mode: 0o600 },
    );
    const env: NodeJS.ProcessEnv = Object.fromEntries(keys.map((key) => [key, canary]));
    const reports: unknown[] = [];
    const record = (...args: unknown[]) => {
      reports.push(args);
    };
    const summary = await applyServiceEnv(
      fixture.home,
      env,
      { debug: record, info: record, warn: record, error: record },
      { userHome: fixture.home },
    );
    expect(summary).toEqual({ status: "loaded", keys: ["COLOR"], invalidLines: keys.length });
    expect(Object.keys(env)).toEqual(["COLOR"]);
    expect(JSON.stringify(reports).includes(canary)).toBe(false);
    await checkChild(fixture, env);
    rmSync(join(fixture.home, "service.env"));
    const absent = { CREDENTIALS_DIRECTORY: canary };
    await applyServiceEnv(
      fixture.home,
      absent,
      { debug: record, info: record, warn: record, error: record },
      { userHome: fixture.home },
    );
    expect(Object.keys(absent)).toEqual([]);
  });
});

describe("protected service identity", () => {
  it.each(["systemd-user", "systemd-system"] as const)(
    "reopens its pending key under %s and promotes only the confirmed binding",
    async (manager) => {
      const scope = { ...context, manager };
      const fixture = lab(scope);
      const store = fixture.open();
      const signer = await store.prepare();
      const challenge = { ...enrollment, fingerprint: signer.fingerprint };
      const proof = signer.signEnrollment(challenge, nowMs);
      const afterRestart = await fixture.open().prepare();
      expect(afterRestart.signEnrollment(challenge, nowMs).signature === proof.signature).toBe(true);
      const receipt = approval(signer.fingerprint);
      const result = confirmed(receipt);
      await expect(store.promote(result)).rejects.toThrow(unavailable);
      await store.remember(receipt);
      expect((await fixture.open().pending()).recovery).toEqual(receipt);
      for (const change of [
        { generation: 2 },
        { deviceId: randomUUID() },
        { organizationId: randomUUID() },
        { recoveryId: randomUUID() },
      ]) {
        await expect(store.promote({ ...result, ...change })).rejects.toThrow(unavailable);
      }
      await expect(store.active()).rejects.toThrow(unavailable);
      await fixture.open().promote(result);
      const active = await fixture.open().active();
      expect(active.recovery).toEqual(receipt);
      expect(active.signer.signEnrollment(challenge, nowMs).signature === proof.signature).toBe(true);
      expect(Object.keys(active.signer).sort()).toEqual([
        "fingerprint",
        "publicKey",
        "signEnrollment",
        "signExchange",
        "signRecovery",
        "signRotation",
        "signSocket",
      ]);
      const credential = await store.serviceCredential();
      const unit = renderSystemdUnit({
        scope: manager === "systemd-user" ? "user" : "system",
        nodePath: "/usr/bin/node",
        bundlePath: "/srv/runtime/current/ocw-runtime.mjs",
        workingDirectory: "/srv/runtime",
        path: "/usr/bin",
        account: scope.account,
        signer: { account: scope.account, uid: scope.uid, credential },
      });
      expect(unit).toContain(`LoadCredentialEncrypted=ocw-device-${scope.reference}\n`);
      expect(unit).not.toContain(signer.fingerprint);
      expect(unit).not.toContain(signer.publicKey);
    },
  );

  it("refuses missing protection, root, an unqualified store or the wrong execution principal before writing", async () => {
    const fixture = lab();
    await expect(serviceDeviceKeys(context).prepare()).rejects.toThrow(unavailable);
    for (const change of [
      { uid: 0 },
      { uid: 2700 },
      { account: "root" },
      { account: "other" },
      { manager: "systemd-system" },
      { kind: "plain-file" },
      { kind: "keychain" },
      { isolation: "same-user" },
      { isolation: "separate-user", executionUid: context.uid },
      { isolation: "separate-user", executionUid: 0 },
    ]) {
      await expect(fixture.open(change).prepare()).rejects.toThrow(unavailable);
    }
    expect(readdirSync(fixture.home)).toEqual([]);
    const signer = await fixture.open({ isolation: "separate-user", executionUid: 2002 }).prepare();
    expect(signer.publicKey).toHaveLength(43);
  });

  it("binds a handle to the deployment, manager and account and refuses a supervisor without a protected signer", async () => {
    const fixture = lab();
    await fixture.open().prepare();
    for (const patch of [
      { origin: "https://other.example" },
      { origin: "http://other.example" },
      { clientId: "another" },
      { reference: randomUUID() },
      { account: "another" },
      { uid: 1099 },
      { manager: "systemd-system" as const },
    ]) {
      const changed = { ...context, ...patch };
      const provider = fixture.restart({
        uid: changed.uid,
        account: changed.account,
        manager: changed.manager,
      });
      await expect(serviceDeviceKeys(changed, provider).pending()).rejects.toThrow(unavailable);
    }
    const external = lab({ ...context, manager: "none" });
    await expect(external.open().prepare()).rejects.toThrow(unavailable);
    const helper = external.open({ kind: "restricted-signer" });
    expect((await helper.prepare()).publicKey).toHaveLength(43);
  });

  it("does not return a candidate until a durable write and independent read succeed", async () => {
    for (const failure of ["failSave", "failRead", "failCommit"] as const) {
      const fixture = lab();
      fixture.control[failure] = true;
      await expect(fixture.open().prepare()).rejects.toThrow(unavailable);
      expect(fixture.read()).toBeNull();
    }
  });

  it("never uses a bearer as a fallback for a protected reference", async () => {
    const { home } = lab();
    const config = { serverUrl: binding.origin, deviceKeyRef: context.reference, deviceId };
    writeFileSync(join(home, "runtime.json"), JSON.stringify(config));
    writeFileSync(join(home, "device-token"), canary);
    const env = { OCW_DEVICE_TOKEN: canary, OCW_DEVICE_TOKEN_FILE: canary };
    const loaded = await loadConfig(home, {});
    expect(loaded.deviceKeyRef).toBe(context.reference);
    expect(discardLegacyDeviceEnvironment(env)).toBeUndefined();
    expect(Object.keys(env)).toEqual([]);
    for (const value of ["../credentials", canary, { privateKey: canary }]) {
      expect(RuntimeConfigSchema.safeParse({ ...config, deviceKeyRef: value }).success).toBe(false);
    }
    expect(
      JSON.stringify(RuntimeConfigSchema.parse({ ...config, privateKey: canary })).includes(canary),
    ).toBe(false);
  });
});

describe("protected service rotation", () => {
  async function machine() {
    const f = lab();
    const current = await activate(f);
    const serverUrl = `${context.origin}/prefix`;
    const metadata = {
      serverUrl,
      deviceId,
      organizationId: current.organizationId,
      deviceKeyRef: context.reference,
      deviceName: "Synthetic host",
    };
    writeFileSync(join(f.home, "runtime.json"), JSON.stringify(metadata), { mode: 0o600 });
    const peer = rotationPeer(serverUrl, current);
    const out: string[] = [];
    const run = (status: "present" | "lost" | "locked" = "present") =>
      rotateDeviceKey({
        home: f.home,
        serverUrl,
        fetchFn: peer.fetchFn,
        out: (line) => out.push(line),
        authority: { context, provider: f.restart(), keyStatus: async () => status },
      });
    return { f, peer, run, out, current, previous: f.slot(f.read()!.active!.id) };
  }
  it("signs one stored intent twice and retires only after the new signed exchange", async () => {
    const { f, peer, run, out, current, previous } = await machine();
    const result = await run();
    expect(
      result.deviceId === current.deviceId &&
        result.organizationId === current.organizationId &&
        result.generation === 2,
    ).toBe(true);
    expect(peer.calls).toEqual([
      "/challenge",
      "/token",
      "/rotate/challenge",
      "/rotate",
      "/challenge",
      "/token",
    ]);
    expect(f.control.retired).toBe(1);
    expect(existsSync(previous)).toBe(false);
    expect(f.read()?.previous).toBeUndefined();
    expect(f.read()?.active?.fingerprint === peer.active().fingerprint).toBe(true);
    expect(out.join(" ").includes(current.fingerprint)).toBe(false);
  });
  it("uses one candidate across process restart, response loss and an unavailable confirmation", async () => {
    const { f, peer, run, current, previous } = await machine();
    peer.control.drop = true;
    peer.control.offline = true;
    await expect(run()).rejects.toThrow(/recover/i);
    const pending = f.read()?.pending;
    expect(pending?.recovery?.approvalId === current.approvalId).toBe(true);
    expect(existsSync(previous)).toBe(true);
    expect(f.control.retired).toBe(0);
    peer.control.offline = false;
    const result = await run();
    expect(result.generation).toBe(2);
    expect(f.read()?.active?.id === pending?.id).toBe(true);
    expect(peer.calls.filter((path) => path === "/rotate").length).toBe(1);
    expect(peer.calls.slice(-4)).toEqual([
      "/pairings/recover/challenge",
      "/pairings/recover",
      "/challenge",
      "/token",
    ]);
    expect(f.control.retired).toBe(1);
  });
  it("resumes an interrupted local retirement without authorizing a further generation", async () => {
    const { peer, f, run, current, previous } = await machine();
    let persisted = false;
    const install = async () => {
      const provider = f.restart();
      const replace = provider.replace.bind(provider);
      provider.replace = async (scope, revision, next, id) => {
        const result = await replace(scope, revision, next, id);
        if (result && next.previous) {
          persisted = true;
          throw new Error("Synthetic interruption");
        }
        return result;
      };
      return rotateDeviceKey({
        home: f.home,
        serverUrl: `${context.origin}/prefix`,
        authority: { context, provider },
        fetchFn: peer.fetchFn,
      });
    };
    await expect(install()).rejects.toThrow();
    expect(persisted && existsSync(previous)).toBe(true);
    expect(f.read()?.active?.generation).toBe(current.generation + 1);
    const sent = peer.calls.length;
    expect((await run()).generation).toBe(current.generation + 1);
    expect(peer.calls.slice(sent)).toEqual(["/challenge", "/token"]);
    expect(f.control.retired).toBe(1);
    expect(existsSync(previous)).toBe(false);
  });
  it("proves the old identity again before retrying an uncommitted request", async () => {
    const { f, peer, run, previous } = await machine();
    peer.control.refuse = true;
    await expect(run()).rejects.toThrow();
    const pending = f.read()?.pending;
    expect(!!pending?.recovery).toBe(true);
    expect(existsSync(previous)).toBe(true);
    peer.control.refuse = false;
    expect((await run()).generation).toBe(2);
    expect(f.read()?.active?.id === pending?.id).toBe(true);
    expect(peer.calls.slice(-8)).toEqual([
      "/pairings/recover/challenge",
      "/pairings/recover",
      "/challenge",
      "/token",
      "/rotate/challenge",
      "/rotate",
      "/challenge",
      "/token",
    ]);
  });
  it.each([
    "wrongOwner",
    "wrongOrigin",
    "wrongDevice",
    "wrongOrganization",
    "expired",
    "wrongGrant",
    "wrongGeneration",
  ] as const)("preserves the active slot on %s", async (flag) => {
    const { f, peer, run, current, previous } = await machine();
    peer.control[flag] = true;
    await expect(run()).rejects.toThrow();
    expect(f.read()?.active?.fingerprint === current.fingerprint).toBe(true);
    expect(f.control.retired).toBe(0);
    expect(existsSync(previous)).toBe(true);
    if (flag === "wrongGrant" || flag === "wrongGeneration") {
      peer.control[flag] = false;
      await run();
      expect(peer.calls.filter((path) => path === "/rotate")).toHaveLength(1);
      expect(f.control.retired).toBe(1);
    } else expect(peer.calls).not.toContain("/rotate");
  });
  it("requires unlock or a fresh owner action without sending a pairing request", async () => {
    const { f, peer, run } = await machine();
    await expect(run("locked")).rejects.toThrow(/unlock/i);
    await expect(run("lost")).rejects.toThrow(/replace-lost-key/i);
    expect(peer.calls).toHaveLength(0);
    peer.control.lockedAfterChallenge = () => {
      f.control.locked = true;
    };
    await expect(run()).rejects.toThrow();
    expect(peer.calls).not.toContain("/rotate");
    expect(f.control.retired).toBe(0);
  });
});
