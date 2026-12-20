import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, duplexPair } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { receiveDesktopLaunch } from "../../../local-runtime/src/desktop-identity.js";
import { ConfigStore, type TokenCipher } from "./config-store";
import { buildDaemonEnv, prepareDesktopLaunch } from "./daemon-launch";
import { signedLaunchFixture } from "./testing-signed-launch.js";

const dirs: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-install-control-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const cipher: TokenCipher = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(Buffer.from(plain).toString("hex")),
  decrypt: (bytes) => Buffer.from(bytes.toString(), "hex").toString(),
};
const account = () => "synthetic-account";
const apiUrl = "https://api.example.test";
async function installed(dir = root(), encryption = cipher) {
  const store = new ConfigStore(dir, encryption, account);
  await store.load();
  await store.migrate();
  return store;
}

describe("protected installation authority", () => {
  it("reopens the installation across restart without exposing the token or inheriting management variables", async () => {
    const dir = root();
    const first = await installed(dir);
    const original = await first.controlAuthority();
    const second = await installed(dir);
    const reopened = await second.controlAuthority();
    expect(
      reopened.installationId === original.installationId &&
        reopened.generation === 1 &&
        reopened.token === original.token,
    ).toBe(true);
    expect(original.kind).toBe("desktop-control-v1");
    expect(/^[0-9a-f]{64}$/.test(original.token)).toBe(true);
    const env = buildDaemonEnv(
      { OCW_CONTROL_TOKEN: original.token, ocw_control_generation: "1", OCW_DESKTOP_CONTROL: original.token },
      { apiUrl, electronAsNode: false },
    );
    expect(Object.keys(env).some((k) => /control/i.test(k))).toBe(false);
    expect(statSync(second.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "desktop.control")).mode & 0o777).toBe(0o600);
    expect(
      [
        readFileSync(second.file, "utf8"),
        readFileSync(join(dir, "desktop.control"), "utf8"),
        JSON.stringify(second.config),
        JSON.stringify(second.identity()),
        JSON.stringify(env),
      ].every((value) => !value.includes(original.token)),
    ).toBe(true);
    const other = await (await installed()).controlAuthority();
    expect(other.installationId !== original.installationId && other.token !== original.token).toBe(true);
  });
  it("rejects a profile copy and a different account even if the cipher can decrypt it", async () => {
    const dir = root(),
      copy = root();
    const first = await installed(dir);
    await first.update({ apiUrl, webUrl: apiUrl });
    const bytes = readFileSync(first.file);
    for (const [where, owner] of [
      [copy, account],
      [dir, () => "other-account"],
    ] as const) {
      const moved = new ConfigStore(where, cipher, owner);
      if (where === copy) {
        writeFileSync(moved.file, bytes, { mode: 0o600 });
        writeFileSync(join(copy, "desktop.control"), readFileSync(join(dir, "desktop.control")), {
          mode: 0o600,
        });
      }
      await moved.load();
      expect(moved.storageState()).toBe("corrupt");
      await expect(moved.migrate()).rejects.toThrow();
      await expect(moved.controlAuthority()).rejects.toThrow();
      expect(readFileSync(moved.file).equals(bytes)).toBe(true);
    }
  });
  it("keeps management stable on upgrade but refuses a replay of the retired bearer or a rejected signed profile", async () => {
    const dir = root();
    const current = await installed(dir);
    const initial = await current.controlAuthority();
    const deviceId = randomUUID(),
      organizationId = randomUUID();
    const workspace = { apiUrl, webUrl: apiUrl, deviceName: "Synthetic desktop" };
    await current.update(workspace);
    await current.setDevice({
      deviceId,
      organizationId,
      deviceName: workspace.deviceName,
      token: randomUUID(),
    });
    const previous = readFileSync(current.file);
    const legacy = current.rejectionHandler();
    const draft = await current.preparePairing({ ...workspace, intent: "upgrade" });
    const grant = {
      deviceId,
      organizationId,
      clientId: "ocw-desktop",
      fingerprint: draft.signer.fingerprint,
      ownerUserId: randomUUID(),
      approvalId: randomUUID(),
      generation: 1,
    };
    await current.remember(draft.signer.fingerprint, grant);
    await current.promote(draft.signer.fingerprint, {
      deviceId,
      organizationId,
      generation: 1,
      recoveryId: grant.approvalId,
    });
    await legacy();
    expect(current.storageState()).toBe("signed");
    expect(await current.sameControl(initial)).toBe(true);
    const approved = readFileSync(current.file);
    writeFileSync(current.file, previous);
    expect(current.launchIdentity() === null).toBe(true);
    const rolled = new ConfigStore(dir, cipher, account);
    await rolled.load();
    expect(rolled.launchIdentity() === null).toBe(true);
    await expect(rolled.migrate()).rejects.toThrow();
    writeFileSync(current.file, approved);
    await current.rejectionHandler()();
    writeFileSync(current.file, approved);
    const restored = new ConfigStore(dir, cipher, account);
    await restored.load();
    expect(restored.storageState()).toBe("revoked");
    expect(restored.launchIdentity() === null).toBe(true);
  });

  it("keeps rejection across a restart if an unlocked launch ends after the keyring locks", async () => {
    const dir = root();
    let locked = false;
    const current = await installed(dir, { ...cipher, isAvailable: () => !locked });
    await current.update({ apiUrl, webUrl: apiUrl });
    await current.setDevice({
      deviceId: randomUUID(),
      organizationId: randomUUID(),
      deviceName: "Synthetic",
      token: randomUUID(),
    });
    const before = readFileSync(current.file);
    const rejected = current.rejectionHandler();
    const sealed = () => JSON.parse(readFileSync(join(dir, "desktop.control"), "utf8")).encrypted;
    const ciphertext = sealed();
    locked = true;
    await rejected();
    expect(ciphertext === sealed()).toBe(true);
    expect(readFileSync(current.file).equals(before)).toBe(true);
    const next = await installed(dir);
    expect(next.storageState()).toBe("revoked");
    expect(next.token() === null).toBe(true);
  });

  it("requires verified retirement before reset and rejects both stale generations and a restored old profile", async () => {
    const dir = root();
    const first = await installed(dir);
    const original = await first.controlAuthority();
    const prior = readFileSync(first.file);
    await expect(first.unpair()).rejects.toThrow();
    await expect(first.unpair(async () => false)).rejects.toThrow();
    expect(readFileSync(first.file).equals(prior)).toBe(true);
    let retired = false;
    await first.unpair(async () => {
      retired = true;
      return true;
    });
    expect(retired).toBe(true);
    const next = await installed(dir);
    const fresh = await next.controlAuthority();
    expect(
      fresh.installationId === original.installationId &&
        fresh.token !== original.token &&
        fresh.generation === 2,
    ).toBe(true);
    expect(await next.sameControl(original)).toBe(false);
    expect(await next.sameControl({ ...original, generation: 2 })).toBe(false);
    expect(await next.sameControl({ ...fresh, generation: 1 })).toBe(false);
    expect(await next.sameControl(fresh)).toBe(true);
    writeFileSync(next.file, prior);
    await expect(next.controlAuthority()).rejects.toThrow();
    const stale = new ConfigStore(dir, cipher, account);
    await stale.load();
    expect(stale.storageState()).toBe("corrupt");
    await expect(stale.controlAuthority()).rejects.toThrow();
    await expect(stale.migrate()).rejects.toThrow();
  });
  it("does not overwrite a locked record or leave a partially effective reset", async () => {
    let locked = false;
    const dir = root();
    const first = await installed(dir, { ...cipher, isAvailable: () => !locked });
    const before = readFileSync(first.file);
    const old = await first.controlAuthority();
    locked = true;
    let attempts = 0;
    await expect(
      first.unpair(async () => {
        attempts++;
        return true;
      }),
    ).rejects.toThrow();
    expect(attempts).toBe(0);
    await expect(first.controlAuthority()).rejects.toThrow();
    expect(readFileSync(first.file).equals(before)).toBe(true);
    locked = false;
    await expect(
      first.unpair(async () => {
        locked = true;
        return true;
      }),
    ).rejects.toThrow();
    expect(readFileSync(first.file).equals(before)).toBe(true);
    const reopened = new ConfigStore(dir, cipher, account);
    await reopened.load();
    await reopened.migrate();
    const fresh = await reopened.controlAuthority();
    expect(fresh.generation === old.generation + 1 && fresh.token !== old.token).toBe(true);
    expect(await reopened.sameControl(old)).toBe(false);
  });
});

describe("optional private management handoff", () => {
  const expected = { pid: 37, parentPid: process.pid, apiUrl };
  const identity = () => signedLaunchFixture(apiUrl);
  it("omits control by default, separates the folder proof, and accepts a tagged one-use section only with the matching consumer", async () => {
    const authority = await (await installed()).controlAuthority();
    const subject = identity();
    let previous: string | undefined;
    for (const include of [false, true, true]) {
      const launch = prepareDesktopLaunch(subject, include ? authority : undefined);
      const [main, child] = duplexPair();
      const receive = receiveDesktopLaunch(child, { ...expected, acceptControl: true });
      await launch.transfer(main, expected.pid);
      const result = await receive;
      expect(result?.identity?.kind === "signed" && result.identity.privateKey === subject.privateKey).toBe(
        true,
      );
      expect(include ? result?.control?.token === authority.token : !result?.control).toBe(true);
      expect(
        launch.folderSecret !== previous &&
          launch.folderSecret !== authority.token &&
          authority.token !== subject.privateKey,
      ).toBe(true);
      previous = launch.folderSecret!;
      expect(main.destroyed && child.destroyed).toBe(true);
      const [again, unused] = duplexPair();
      await expect(launch.transfer(again, expected.pid)).rejects.toThrow();
      expect(again.destroyed).toBe(true);
      unused.destroy();
    }
    const [parent, child] = duplexPair();
    const controlOnly = prepareDesktopLaunch(null, authority);
    const result = receiveDesktopLaunch(child, { ...expected, acceptControl: true });
    await controlOnly.transfer(parent, expected.pid);
    const received = await result;
    expect(
      received?.identity === null &&
        received.folderSecret === null &&
        received.control.token === authority.token,
    ).toBe(true);
  });
  it("sends the optional section over a real anonymous pipe without passing secrets or descriptors to a coding child", async () => {
    const dir = root();
    const authority = await (await installed(dir)).controlAuthority();
    const device = identity();
    const launch = prepareDesktopLaunch(device, authority);
    const loader = createRequire(new URL("../../../local-runtime/package.json", import.meta.url)).resolve(
      "tsx",
    );
    const probe = [
      'const fs=require("node:fs");',
      "for (const fd of [3,4]) { try { if(fs.fstatSync(fd).isSocket())process.exit(1); }catch{} }",
      "process.stdout.write(JSON.stringify([process.argv,process.env]));",
    ].join("\n");
    const source = [
      'import {spawnSync} from "node:child_process";',
      'import {Socket} from "node:net";',
      `import {receiveDesktopLaunch} from ${JSON.stringify(new URL("../../../local-runtime/src/desktop-identity.ts", import.meta.url).href)};`,
      "const pipe=new Socket({fd:4,readable:true,writable:true});",
      'const received=await receiveDesktopLaunch(pipe,{pid:process.pid,parentPid:process.ppid,apiUrl:"https://api.example.test",acceptControl:true});',
      "if (!pipe.destroyed || !received?.control || !received.folderSecret) process.exit(31);",
      `const child=spawnSync(process.execPath,["-e",${JSON.stringify(probe)}],{encoding:"utf8"});`,
      "if(child.status!==0)process.exit(32);",
      "for(const s of [received.control.token,received.identity.privateKey,received.folderSecret]) if (child.stdout.includes(s))process.exit(33);",
      "process.exit(0);",
    ].join("\n");
    const args = ["--import", loader, "--input-type=module", "--eval", source];
    const env = { HOME: dir, OCW_HOME: dir };
    const visible = JSON.stringify({ args, env });
    expect(
      [authority.token, device.privateKey, launch.folderSecret!].every((s) => !visible.includes(s)),
    ).toBe(true);
    const child = spawn(process.execPath, args, {
      env,
      cwd: dir,
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      timeout: 12_000,
    });
    const closed = new Promise<number | null>((resolve, reject) =>
      child.once("close", resolve).once("error", reject),
    );
    try {
      const pipe = child.stdio[4];
      if (!(pipe instanceof Duplex) || !child.pid) throw new Error("Missing anonymous pipe");
      await launch.transfer(pipe, child.pid);
      expect(await closed).toBe(0);
      expect(pipe.destroyed).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }, 15_000);

  it("refuses unknown tags, duplicates, truncation, mixed generations, reused secrets and unmatched consumers", async () => {
    const authority = await (await installed()).controlAuthority();
    for (const mode of ["unknown", "duplicate", "truncated", "malformed", "folder", "unmatched"]) {
      const [main, child] = duplexPair();
      const receipt =
        mode === "unmatched"
          ? receiveDesktopLaunch(child, expected)
          : receiveDesktopLaunch(child, { ...expected, acceptControl: true });
      const refused = expect(receipt).rejects.toThrow("Desktop handoff refused");
      main.once("data", (nonce: Buffer) => {
        const control =
          mode === "unknown"
            ? { ...authority, kind: "unexpected" }
            : mode === "malformed"
              ? { ...authority, generation: 0 }
              : authority;
        const raw = JSON.stringify({
          version: 1,
          nonce: nonce.toString("hex"),
          pid: expected.pid,
          parentPid: expected.parentPid,
          identity: identity(),
          folderSecret: mode === "folder" ? authority.token : randomBytes(32).toString("hex"),
          control,
        });
        main.end(
          mode === "duplicate"
            ? `${raw.slice(0, -1)},"control":${JSON.stringify(control)}}`
            : mode === "truncated"
              ? raw.slice(0, -8)
              : raw,
        );
      });
      await refused;
      expect(child.destroyed).toBe(true);
      main.destroy();
    }
  });
});
