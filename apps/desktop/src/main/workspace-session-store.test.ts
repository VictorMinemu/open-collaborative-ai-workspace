import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokenCipher } from "./config-store";
import {
  createWorkspaceSessionStore,
  SESSION_COOKIE_VALUE,
  type StoredWorkspaceSession,
} from "./workspace-session-store";

// A reversible, non-identity stand-in for safeStorage: the plaintext must never reach the disk.
const xor = (bytes: Buffer) => Buffer.from(bytes.map((b) => b ^ 0x5a));
function fakeCipher(overrides: Partial<TokenCipher> = {}): TokenCipher {
  return {
    isAvailable: vi.fn(() => true),
    encrypt: vi.fn((plain: string) => xor(Buffer.from(plain, "utf8"))),
    decrypt: vi.fn((sealed: Buffer) => xor(sealed).toString("utf8")),
    ...overrides,
  };
}

const NOW = 1_800_000_000_000;
const now = () => NOW;
const secure: StoredWorkspaceSession = {
  api: "https://api.example.test",
  name: "__Secure-ocw.session_token",
  value: "tok.Abc123-session_value%2B",
  expires: NOW + 7 * 24 * 3600 * 1000,
};
const plain: StoredWorkspaceSession = {
  api: "http://localhost:4000",
  name: "ocw.session_token",
  value: "localValue.123",
  expires: NOW + 3600 * 1000,
};

let root: string;
let dir: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocw-wss-"));
  dir = join(root, "userData");
  file = join(dir, "workspace-session.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Write a file exactly as the store would, sealing any inner JSON with the fake cipher. */
function plant(inner: unknown, outer?: unknown) {
  const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
  return store.save(secure).then(() => {
    const body = outer ?? {
      version: 1,
      sealed: xor(Buffer.from(JSON.stringify(inner), "utf8")).toString("base64"),
    };
    writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
    chmodSync(file, 0o600);
  });
}

describe("workspace session store", () => {
  it("round-trips one sealed cookie for its API origin", async () => {
    const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
    await store.save(secure);
    expect(await store.load(secure.api)).toEqual(secure);
    await store.save(plain);
    expect(await store.load(plain.api)).toEqual(plain);
  });

  it("returns null without calling the cipher when no file exists", async () => {
    const cipher = fakeCipher();
    const store = createWorkspaceSessionStore(dir, cipher, now);
    expect(await store.load(secure.api)).toBeNull();
    expect(cipher.isAvailable).not.toHaveBeenCalled();
    expect(cipher.decrypt).not.toHaveBeenCalled();
  });

  it("never stores with the weak basic_text backend and deletes an older file", async () => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    expect(existsSync(file)).toBe(true);
    const weak = fakeCipher({ backend: () => "basic_text" });
    const store = createWorkspaceSessionStore(dir, weak, now);
    expect(await store.load(secure.api)).toBeNull();
    expect(weak.decrypt).not.toHaveBeenCalled();
    await store.save(secure);
    expect(existsSync(file)).toBe(false);
    expect(weak.encrypt).not.toHaveBeenCalled();
  });

  it.each([
    ["isAvailable is false", { isAvailable: () => false }],
    ["an unknown Linux backend", { backend: () => "unknown" }],
    [
      "isAvailable throws",
      {
        isAvailable: () => {
          throw new Error("locked");
        },
      },
    ],
  ])("treats %s as unavailable: load is null, save deletes, nothing throws", async (_label, overrides) => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    const cipher = fakeCipher(overrides as Partial<TokenCipher>);
    const store = createWorkspaceSessionStore(dir, cipher, now);
    await expect(store.load(secure.api)).resolves.toBeNull();
    expect(existsSync(file)).toBe(true);
    await expect(store.save(secure)).resolves.toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(cipher.encrypt).not.toHaveBeenCalled();
  });

  it.each(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"])(
    "stores with the %s keyring",
    async (backend) => {
      const store = createWorkspaceSessionStore(dir, fakeCipher({ backend: () => backend }), now);
      await store.save(secure);
      expect(await store.load(secure.api)).toEqual(secure);
    },
  );

  it.each([
    ["corrupt outer JSON", undefined, "{not json"],
    ["a wrong outer schema", undefined, { version: 2, sealed: "AAAA" }],
    ["an extra outer key", undefined, { version: 1, sealed: "AAAA", extra: true }],
    ["invalid inner JSON", "RAW", undefined],
    ["a wrong inner schema", { ...secure, extra: 1 }, undefined],
    ["a cookie name outside the API scheme", { ...secure, name: "ocw.session_token" }, undefined],
    ["a value outside the shared pattern", { ...secure, value: "bad value;" }, undefined],
    ["an api that is not a normalized origin", { ...secure, api: "https://api.example.test/" }, undefined],
  ])("deletes a file with %s and returns null", async (_label, inner, outer) => {
    if (inner === "RAW") {
      await plant(null, { version: 1, sealed: xor(Buffer.from("{nope", "utf8")).toString("base64") });
    } else {
      await plant(inner, outer);
    }
    const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
    await expect(store.load(secure.api)).resolves.toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("deletes a file it cannot decrypt", async () => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    const store = createWorkspaceSessionStore(
      dir,
      fakeCipher({
        decrypt: () => {
          throw new Error("denied");
        },
      }),
      now,
    );
    await expect(store.load(secure.api)).resolves.toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("deletes an expired cookie", async () => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    const later = createWorkspaceSessionStore(dir, fakeCipher(), () => secure.expires);
    expect(await later.load(secure.api)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("returns null for another API origin and keeps the file", async () => {
    const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
    await store.save(secure);
    expect(await store.load("https://other.example.test")).toBeNull();
    expect(existsSync(file)).toBe(true);
    expect(await store.load(secure.api)).toEqual(secure);
  });

  it.each([
    ["an http API with the __Secure- name", { ...plain, name: "__Secure-ocw.session_token" }],
    ["an https API without the __Secure- name", { ...secure, name: "ocw.session_token" }],
    ["a value outside the shared pattern", { ...secure, value: "a b" }],
    ["an empty value", { ...secure, value: "" }],
    ["a non-integer expiry", { ...secure, expires: 1.5 }],
    ["a non-normalized api", { ...secure, api: "HTTPS://api.example.test" }],
  ])("refuses to save %s", async (_label, cookie) => {
    const cipher = fakeCipher();
    const store = createWorkspaceSessionStore(dir, cipher, now);
    await expect(store.save(cookie as StoredWorkspaceSession)).resolves.toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(cipher.encrypt).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("writes a 0600 file in a 0700 folder", async () => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === "win32")("deletes a file readable by others", async () => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    chmodSync(file, 0o644);
    expect(await createWorkspaceSessionStore(dir, fakeCipher(), now).load(secure.api)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "never follows a symbolic link and removes only the link",
    async () => {
      await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
      const target = join(root, "elsewhere.json");
      writeFileSync(target, readFileSync(file), { mode: 0o600 });
      rmSync(file);
      symlinkSync(target, file);
      expect(await createWorkspaceSessionStore(dir, fakeCipher(), now).load(secure.api)).toBeNull();
      expect(existsSync(file)).toBe(false);
      expect(existsSync(target)).toBe(true);
    },
  );

  it("never writes the cookie value to disk", async () => {
    await createWorkspaceSessionStore(dir, fakeCipher(), now).save(secure);
    const bytes = readFileSync(file);
    expect(bytes.includes(Buffer.from(secure.value))).toBe(false);
    expect(bytes.toString("utf8")).not.toContain(secure.value);
    expect(bytes.toString("latin1")).not.toContain(secure.value);
  });

  it("settles concurrent calls in call order and never rejects", async () => {
    const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
    const calls = [store.save(secure), store.clear(), store.save(plain)];
    await expect(Promise.all(calls)).resolves.toEqual([undefined, undefined, undefined]);
    expect(await store.load(plain.api)).toEqual(plain);
    const last = [store.save(secure), store.save(plain), store.clear()];
    await Promise.all(last);
    expect(await store.load(plain.api)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it("clear ignores a missing file", async () => {
    const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("never rejects when the folder cannot be written", async () => {
    writeFileSync(dir, "not a folder");
    const store = createWorkspaceSessionStore(dir, fakeCipher(), now);
    await expect(store.save(secure)).resolves.toBeUndefined();
    await expect(store.load(secure.api)).resolves.toBeNull();
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("exports the shared cookie value pattern", () => {
    expect(SESSION_COOKIE_VALUE.test("A".repeat(4096))).toBe(true);
    expect(SESSION_COOKIE_VALUE.test("A".repeat(4097))).toBe(false);
    expect(SESSION_COOKIE_VALUE.test("a;b")).toBe(false);
  });
});
