// ADR-0107: one protocol, every host. These cases run against whichever helper
// build-folders.mjs produces for the executing OS (main.c on macOS and Linux,
// windows.c on Windows x64), so the same expectations hold for both sources.
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { qualifyFolderHelper } from "./artifact.js";
import { folderHelperName, helperPrivate, loadFolderHelper } from "./native.js";
import { nativeFixture } from "./native-fixture.js";

const windows = process.platform === "win32";
const identity = /^[a-f0-9]+\.[a-f0-9]+(\/[a-f0-9]+\.[a-f0-9]+)*$/;

describe("folder helper protocol", () => {
  it("pins root and vault, lists, reads and reports chained identities", async () => {
    const { root, fs } = await nativeFixture();
    expect(fs.identity).toMatch(identity);
    expect(fs.vaultIdentity).toMatch(identity);
    await mkdir(join(root, "data"));
    await writeFile(join(root, "data", "rows.csv"), "a,b\n1,2\n");
    const listing = await fs.list("", 100);
    expect(listing.bytes.toString("utf8")).toBe("ddata\0");
    const read = await fs.read("data/rows.csv", 64 * 1024);
    expect(read.bytes.toString("utf8")).toBe("a,b\n1,2\n");
    expect(read.identity).toMatch(identity);
    expect(read.parent).toMatch(identity);
    expect((await fs.check()).identity).toBe(fs.identity);
  });

  it("enforces the read and list limits in the helper itself", async () => {
    const { root, fs } = await nativeFixture();
    await writeFile(join(root, "big"), Buffer.alloc(2048, 97));
    await writeFile(join(root, "other"), "x");
    await expect(fs.read("big", 1024)).rejects.toThrow("limit");
    await expect(fs.list("", 1)).rejects.toThrow("limit");
  });

  it("refuses traversal, streams and separators before any open", async () => {
    const { fs } = await nativeFixture();
    for (const path of ["..", "../outside", "a/../b", "file:stream", "a\\b", "", "a//b"])
      await expect(fs.read(path, 1024)).rejects.toThrow(/^(invalid|missing)$/);
  });

  it("stages privately, publishes exclusively and never replaces an existing name", async () => {
    const { root, fs } = await nativeFixture();
    const slot = crypto.randomUUID();
    const staged = await fs.stage(slot, Buffer.from("new text"), 0o600);
    expect(staged.mode).toBe(0o600);
    expect(staged.bytes.toString()).toBe("new text");
    await fs.absent("result.txt");
    await fs.publish("result.txt", slot, staged.identity);
    expect(await readFile(join(root, "result.txt"), "utf8")).toBe("new text");
    await expect(fs.absent("result.txt")).rejects.toThrow("conflict");
    const again = crypto.randomUUID();
    await fs.stage(again, Buffer.from("other"), 0o600);
    await expect(fs.publish("result.txt", again)).rejects.toThrow("conflict");
    expect(await readFile(join(root, "result.txt"), "utf8")).toBe("new text");
  });

  it("reserves the exact prior file into the vault and restores it only to an empty name", async () => {
    const { root, fs } = await nativeFixture();
    await writeFile(join(root, "notes.md"), "before");
    const before = await fs.read("notes.md", 1024);
    const slot = crypto.randomUUID();
    await expect(fs.reserve("notes.md", slot, "0.0")).rejects.toThrow("conflict");
    await fs.reserve("notes.md", slot, before.identity);
    await fs.absent("notes.md");
    expect((await fs.recovery(slot)).bytes.toString()).toBe("before");
    await fs.restore("notes.md", slot, before.identity);
    expect(await readFile(join(root, "notes.md"), "utf8")).toBe("before");
  });

  it("holds one exclusive lock per root until release", async () => {
    const { fs } = await nativeFixture();
    const lock = await fs.lock();
    lock.assertHeld();
    await expect(fs.lock()).rejects.toThrow("busy");
    await lock.release();
    const next = await fs.lock();
    await next.release();
  });

  // No named kernel object another account could pre-create: the lock is a
  // no-share, delete-on-close file inside the private vault.
  it.runIf(windows)("locks through a private vault file that disappears on release", async () => {
    const { vault, fs } = await nativeFixture();
    const lock = await fs.lock();
    const held = (await readdir(vault)).filter((n) => n.startsWith(".ocw-lock-"));
    expect(held).toHaveLength(1);
    await expect(readFile(join(vault, held[0]!))).rejects.toThrow();
    await lock.release();
    await vi.waitFor(async () =>
      expect((await readdir(vault)).filter((n) => n.startsWith(".ocw-lock-"))).toEqual([]),
    );
    const again = await fs.lock();
    await again.release();
  });

  it("qualifies a working helper and refuses one that cannot run", async () => {
    const { base, helper } = await nativeFixture();
    expect(await qualifyFolderHelper(helper, base)).toBe(true);
    const broken = Object.freeze({ ...helper, directory: join(base, "absent") });
    expect(await qualifyFolderHelper(broken, base)).toBe(false);
    expect(await loadFolderHelper(join(base, "absent"), helper.artifact)).toBeNull();
  });

  it("qualifies a Windows helper only if it also decides privacy natively", async () => {
    const { base, helper } = await nativeFixture();
    // The POSIX helper has no "private" op, so a win32 host must refuse it.
    expect(await qualifyFolderHelper(helper, base, "win32")).toBe(windows);
  });

  it.runIf(windows)("decides private paths from the owner and DACL", async () => {
    const { base, helper } = await nativeFixture();
    const dir = join(base, "state");
    await mkdir(dir);
    expect(await helperPrivate(helper, dir)).toBe(true);
    execFileSync("icacls.exe", [dir, "/grant", "*S-1-1-0:(M)"]);
    expect(await helperPrivate(helper, dir)).toBe(false);
    expect(await helperPrivate(helper, "relative")).toBe(false);
  });

  it("names the helper per host", () => {
    expect(folderHelperName("win32")).toBe("ocw-folders.exe");
    expect(folderHelperName("darwin")).toBe("ocw-folders");
    expect(folderHelperName("linux")).toBe("ocw-folders");
  });

  it.runIf(process.platform !== "linux")("refuses a case variant of a stored name", async () => {
    const { root, fs } = await nativeFixture();
    await writeFile(join(root, "Report.txt"), "x");
    await expect(fs.read("report.txt", 1024)).rejects.toThrow("conflict");
    expect((await fs.read("Report.txt", 1024)).bytes.toString()).toBe("x");
  });

  it.runIf(!windows)("refuses a symbolic link as a leaf and as a parent", async () => {
    const { base, root, fs } = await nativeFixture();
    await mkdir(join(base, "elsewhere"));
    await writeFile(join(base, "elsewhere", "secret"), "no");
    await symlink(join(base, "elsewhere"), join(root, "dir"));
    await symlink(join(base, "elsewhere", "secret"), join(root, "leaf"));
    await expect(fs.read("leaf", 1024)).rejects.toThrow("conflict");
    await expect(fs.read("dir/secret", 1024)).rejects.toThrow(/^(conflict|missing)$/);
  });

  // Windows-only names. The POSIX helper treats them as ordinary names.
  it.runIf(windows)("refuses device names, trailing dots and spaces, and 8.3 aliases", async () => {
    const { root, fs } = await nativeFixture();
    for (const path of ["CON", "nul.txt", "COM1", "lpt9.log", "name.", "name ", "CONIN$"])
      await expect(fs.read(path, 1024)).rejects.toThrow("invalid");
    await writeFile(join(root, "a-long-file-name.txt"), "x");
    const short = execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", "/b", root], { encoding: "utf8" });
    if (/~\d/.test(short)) await expect(fs.read("A-LONG~1.TXT", 1024)).rejects.toThrow("conflict");
  });

  it.runIf(windows)("refuses a junction, a symbolic link and an alternate data stream", async () => {
    const { base, root, fs } = await nativeFixture();
    await mkdir(join(base, "elsewhere"));
    await writeFile(join(base, "elsewhere", "secret"), "no");
    await symlink(join(base, "elsewhere"), join(root, "junction"), "junction");
    await expect(fs.read("junction/secret", 1024)).rejects.toThrow(/^(conflict|missing)$/);
    await expect(fs.list("", 100)).rejects.toThrow("conflict");
    execFileSync("cmd.exe", ["/d", "/c", "rmdir", join(root, "junction")]);
    await writeFile(join(root, "tagged.txt"), "x");
    await writeFile(join(root, "tagged.txt:Zone.Identifier"), "[ZoneTransfer]");
    const read = await fs.read("tagged.txt", 1024);
    // Reading is allowed; replacing a file with a second stream is not.
    await expect(fs.reserve("tagged.txt", crypto.randomUUID(), read.identity)).rejects.toThrow("unsupported");
  });
});

it("keeps the helper's own file name in the build output", async () => {
  const { base } = await nativeFixture();
  await expect(readFile(join(base, folderHelperName()))).resolves.toBeInstanceOf(Buffer);
});
