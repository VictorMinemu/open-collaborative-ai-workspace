import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const identity = { name: "Synthetic Publisher", certificateSha256: "ad".repeat(32) };
const trusted = {
  status: "Valid",
  signatureType: "Authenticode",
  publisherName: identity.name,
  certificateSha256: identity.certificateSha256,
  chainTrusted: true,
  timestampTrusted: true,
};
const target = { platform: "win32", arch: "x64", release: true };
const version = "1.2.3";
const artifact = "OCW-v1.2.3-windows-x64-setup.exe";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const yaml = createRequire(createRequire(import.meta.url).resolve("electron-updater"))("js-yaml");
const defaults = yaml.load(readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8"));
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-win-test-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Inert PE fixtures, solely for the signing adapter's layout and byte checks.
function image(machine = 0x8664) {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ");
  bytes.writeUInt32LE(80, 60);
  bytes.write("PE", 80);
  bytes.writeUInt16LE(machine, 84);
  bytes.writeUInt16LE(machine === 0x8664 ? 0x20b : 0x10b, 104);
  bytes.write("fixture", 400);
  return bytes;
}

function put(name: string, bytes = image()) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

function native() {
  const signed = new Set<string>();
  const sign = vi.fn((file: string) => {
    const bytes = readFileSync(file);
    const directory = bytes.readUInt16LE(104) === 0x20b ? 248 : 232;
    bytes.writeUInt32LE(bytes.length, directory);
    bytes.writeUInt32LE(16, directory + 4);
    const result = Buffer.concat([bytes, Buffer.from("signed fixture!!")]);
    writeFileSync(file, result);
    signed.add(digest(result));
  });
  const inspect = vi.fn((file: string): unknown => (signed.has(digest(readFileSync(file))) ? trusted : null));
  return { sign, inspect };
}

type Config = {
  win: {
    verifyUpdateCodeSignature: boolean;
    signtoolOptions: {
      publisherName: string[];
      sign: (input: { path: string; hash: string }) => Promise<void>;
    };
  };
  forceCodeSigning: boolean;
  nsis: { perMachine: boolean };
};
type Tools = {
  windowsRelease(
    options: typeof target,
    pin?: unknown,
    boundary?: ReturnType<typeof native>,
  ):
    | {
        configure(base: unknown, release: string, version: string): Config;
        finish(): void;
        signDesktopHelpers(helpers: unknown): void;
        signNested(stage: string): void;
      }
    | undefined;
  checkWindowsPublisher(value: unknown, identity?: unknown): void;
};
async function scripts(): Promise<Tools> {
  return import(new URL("../../scripts/windows-release.mjs", import.meta.url).href);
}

describe("the protected Windows release", () => {
  it("keeps the ordinary, Linux and Mac paths free of signing and refuses unprovisioned release trust", async () => {
    const { windowsRelease } = await scripts();
    for (const options of [
      { ...target, release: false },
      { ...target, platform: "darwin" },
      { ...target, platform: "linux" },
    ]) {
      expect(windowsRelease(options)).toBeUndefined();
    }
    expect(() => windowsRelease(target)).toThrow();
    expect(() => windowsRelease({ ...target, arch: "arm64" }, identity, native())).toThrow();
    expect(defaults.win.verifyUpdateCodeSignature).toBe(false);
    expect(defaults.nsis.perMachine).toBe(false);
  });

  it("requires exactly the approved publisher in the protected packaged config", async () => {
    const { checkWindowsPublisher } = await scripts();
    expect(() => checkWindowsPublisher([identity.name], identity)).not.toThrow();
    for (const other of [
      null,
      undefined,
      {},
      [],
      [identity.name, identity.name],
      ["Other"],
      ["*"],
      ["Synthetic*"],
      [`${identity.name} `],
      identity.name,
    ]) {
      expect(() => checkWindowsPublisher(other, identity)).toThrow();
    }
    for (const name of ["", "*", "?", "Synthetic*", " synthetic", "CN=Other", "x\ny"]) {
      expect(() => checkWindowsPublisher([name], { ...identity, name })).toThrow();
    }
  });

  it("refuses a machine installer, a second target or a feed selecting the release identity", async () => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    for (const config of [
      { ...defaults, nsis: { ...defaults.nsis, perMachine: true } },
      { ...defaults, win: { ...defaults.win, target: [...defaults.win.target, ...defaults.win.target] } },
      { ...defaults, publish: [{ ...defaults.publish[0], publisherName: [identity.name] }] },
      { ...defaults, win: { ...defaults.win, signtoolOptions: { publisherName: [identity.name] } } },
    ]) {
      expect(() => windowsRelease(target, identity, boundary)!.configure(config, root, version)).toThrow();
    }
    expect(boundary.sign).not.toHaveBeenCalled();
  });

  it("refuses input drift before any helper signing and retains the unsigned metadata on a signing failure", async () => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    const windows = windowsRelease(target, identity, boundary)!;
    const bytes = image();
    const row = {
      platform: "win32",
      arch: "x64",
      basename: "ocw-control.exe",
      sha256: digest(bytes),
      bytes: bytes.length,
      base64: bytes.toString("base64"),
    };
    expect(() =>
      windows.signDesktopHelpers({ control: { targets: [{ ...row, sha256: "ab".repeat(32) }] } }),
    ).toThrow();
    expect(boundary.sign).not.toHaveBeenCalled();
    const copy = structuredClone(row);
    boundary.sign.mockImplementation(() => {
      throw new Error(root);
    });
    expect(() => windows.signDesktopHelpers({ control: { targets: [row] } })).toThrow(
      /^Windows release refused$/,
    );
    expect(row).toEqual(copy);
  });

  it("requires signed app, uninstaller and final per-user NSIS in order, without mutating defaults", async () => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    const windows = windowsRelease(target, identity, boundary)!;
    const base = structuredClone(defaults);
    const settings = windows.configure(base, root, version);
    expect(base).toEqual(defaults);
    expect(settings).toMatchObject({
      forceCodeSigning: true,
      nsis: { perMachine: false, oneClick: true, packElevateHelper: false, allowElevation: false },
      win: {
        target: [{ target: "nsis", arch: ["x64"] }],
        verifyUpdateCodeSignature: true,
        signtoolOptions: { publisherName: [identity.name], signingHashAlgorithms: ["sha256"] },
      },
    });
    const run = (file: string) => settings.win.signtoolOptions.sign({ path: file, hash: "sha256" });
    const installer = put(artifact, image(0x14c));
    const app = put("win-unpacked/OCW.exe");
    const uninstaller = put(artifact.replace(/exe$/, "__uninstaller.exe"), image(0x14c));
    await expect(run(installer)).rejects.toThrow();
    await run(app);
    expect(() => windows.finish()).toThrow();
    await expect(run(installer)).rejects.toThrow();
    await run(uninstaller);
    await run(installer);
    expect(() => windows.finish()).not.toThrow();
    expect(boundary.sign.mock.calls.map(([path]) => basename(path))).toEqual([
      "OCW.exe",
      basename(uninstaller),
      artifact,
    ]);
    writeFileSync(installer, image());
    expect(() => windows.finish()).toThrow();
  });

  it.each([
    { status: "NotSigned" },
    { signatureType: "Catalog" },
    { chainTrusted: false },
    { timestampTrusted: false },
    { publisherName: "Other" },
    { certificateSha256: "01".repeat(32) },
  ])("requires Authenticode, chain, timestamp and exact certificate %j", async (patch) => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    boundary.inspect.mockReturnValue({ ...trusted, ...patch });
    const windows = windowsRelease(target, identity, boundary)!;
    const settings = windows.configure(defaults, root, version);
    await expect(
      settings.win.signtoolOptions.sign({ path: put("win-unpacked/OCW.exe"), hash: "sha256" }),
    ).rejects.toThrow(/^Windows release refused$/);
  });

  it("binds the checked x64 control and checkout images to signed payloads before sealing", async () => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    const windows = windowsRelease(target, identity, boundary)!;
    const bytes = image();
    const metadata = { platform: "win32", arch: "x64", bytes: bytes.length, sha256: digest(bytes) };
    const controlRow = { ...metadata, basename: "ocw-control.exe", base64: bytes.toString("base64") };
    const checkoutRow = {
      metadata: { ...metadata, basename: "ocw-checkout.exe" },
      bytes: bytes.toString("base64"),
    };
    const file = put("ocw-checkout.exe", bytes);
    windows.signDesktopHelpers({
      outDir: root,
      checkout: { purpose: "desktop", artifacts: [checkoutRow] },
      control: { targets: [controlRow] },
    });
    const signed = readFileSync(file);
    expect(checkoutRow.bytes).toBe(signed.toString("base64"));
    expect(checkoutRow.metadata).toMatchObject({ bytes: signed.length, sha256: digest(signed) });
    expect(controlRow.base64).not.toEqual(bytes.toString("base64"));
    expect(controlRow.sha256).toBe(digest(Buffer.from(controlRow.base64, "base64")));
    expect(boundary.sign).toHaveBeenCalledTimes(2);
    put("another.node");
    windows.signNested(root);
    expect(boundary.sign).toHaveBeenCalledTimes(3);
    expect(readFileSync(file)).toEqual(signed);
  });

  it("signs the folder companion once and verifies it without re-signing (ADR-0107)", async () => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    const windows = windowsRelease(target, identity, boundary)!;
    const bytes = image();
    const metadata = { platform: "win32", arch: "x64", bytes: bytes.length, sha256: digest(bytes) };
    const controlRow = { ...metadata, basename: "ocw-control.exe", base64: bytes.toString("base64") };
    const folderHelper = { platform: "win32", arch: "x64", protocol: 1, sha256: digest(bytes) };
    const file = put("ocw-folders.exe", bytes);
    put("ocw-checkout.exe", bytes);
    const checkoutRow = {
      metadata: { ...metadata, basename: "ocw-checkout.exe" },
      bytes: bytes.toString("base64"),
    };
    windows.signDesktopHelpers({
      outDir: root,
      checkout: { purpose: "desktop", artifacts: [checkoutRow] },
      control: { targets: [controlRow] },
      folderHelper,
    });
    const signed = readFileSync(file);
    expect(signed).not.toEqual(bytes);
    expect(folderHelper.sha256).toBe(digest(signed));
    expect(boundary.sign).toHaveBeenCalledTimes(3);
    windows.signNested(root);
    expect(boundary.sign).toHaveBeenCalledTimes(3);
    expect(readFileSync(file)).toEqual(signed);
    chmodSync(file, 0o600);
    writeFileSync(file, bytes);
    expect(() => windows.signNested(root)).toThrow();
  });

  it("rejects wrong architectures and substitution during signing", async () => {
    const { windowsRelease } = await scripts();
    const boundary = native();
    const windows = windowsRelease(target, identity, boundary)!;
    const file = put("test.exe", image(0xaa64));
    expect(() => windows.signNested(root)).toThrow();
    expect(boundary.sign).not.toHaveBeenCalled();
    writeFileSync(file, image());
    const sign = boundary.sign.getMockImplementation()!;
    boundary.sign.mockImplementation((path) => {
      const bytes = readFileSync(path);
      bytes[400] = 42;
      writeFileSync(path, bytes);
      sign(path);
    });
    expect(() => windows.signNested(root)).toThrow();
  });
});
