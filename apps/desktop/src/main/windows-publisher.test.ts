import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkWindowsInstaller, checkWindowsSignature, windowsPublisher } from "./windows-publisher";

const pin = { name: "Synthetic Publisher", certificateSha256: "ae".repeat(32) };
const valid = {
  status: "Valid",
  signatureType: "Authenticode",
  publisherName: pin.name,
  certificateSha256: pin.certificateSha256,
  chainTrusted: true,
  timestampTrusted: true,
};
const artifact = {
  name: "OCW-v1.2.3-windows-x64-setup.exe",
  size: 5,
  sha512: createHash("sha512").update("final").digest("base64"),
};
let directory: string;
let file: string;
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "ocw-publisher-")));
  file = join(directory, artifact.name);
  writeFileSync(file, "final");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("Windows publisher and final installer bytes", () => {
  it("rejects an unapproved certificate before calling native code", () => {
    const inspect = vi.fn(() => valid);
    expect(() => windowsPublisher()).toThrow();
    for (const bad of [
      null,
      {},
      { ...pin, certificateSha256: "bad" },
      { ...pin, name: "*" },
      { ...pin, extra: true },
    ]) {
      expect(() => checkWindowsSignature(file, bad, inspect)).toThrow(
        /^Windows publisher verification failed$/,
      );
    }
    expect(inspect).not.toHaveBeenCalled();
  });
  it("checks the signed SHA-512 again even when a trusted publisher signed a replacement of the same size", () => {
    const read = vi.fn(() => valid);
    expect(() => checkWindowsInstaller(file, artifact, pin, read)).not.toThrow();
    writeFileSync(file, "alter");
    expect(() => checkWindowsInstaller(file, artifact, pin, read)).toThrow(
      /^Windows publisher verification failed$/,
    );
  });
  it.each([
    { publisherName: "Other" },
    { certificateSha256: "de".repeat(32) },
    { chainTrusted: false },
    { timestampTrusted: false },
    { status: "NotSigned" },
    { status: "UnknownError" },
    { signatureType: "Catalog" },
    { extra: "unexpected" },
  ])("rejects incomplete or mismatched native evidence %j", (patch) => {
    expect(() => checkWindowsInstaller(file, artifact, pin, () => ({ ...valid, ...patch }))).toThrow(
      /^Windows publisher verification failed$/,
    );
  });
  it("refuses a change during verification and never emits raw process details", () => {
    expect(() =>
      checkWindowsSignature(file, pin, () => {
        writeFileSync(file, "changed");
        return valid;
      }),
    ).toThrow(/^Windows publisher verification failed$/);
    expect(() =>
      checkWindowsSignature(file, pin, () => {
        throw Object.assign(new Error(directory), { code: "ETIMEDOUT" });
      }),
    ).toThrow(/^Windows publisher verification failed$/);
  });
});
