import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { FolderArtifact as Artifact } from "@ocw/contracts";
import { readWindowsAcl, sddlTrustedWriters, type WindowsAclReader } from "./windows-acl.js";

export interface FolderHelper {
  readonly directory: string;
  readonly artifact: Artifact;
}
const refusal = ["invalid", "unsupported", "conflict", "missing", "limit", "busy", "io"] as const;
export class FolderFault extends Error {
  constructor(
    readonly code: (typeof refusal)[number] | "denied" | "offline" | "stale" | "cancelled" | "expired",
  ) {
    super(code);
  }
}
export const sha256 = (raw: Uint8Array | string) => createHash("sha256").update(raw).digest("hex");
/** The helper's file name beside the daemon (ADR-0107). */
export const folderHelperName = (platform: NodeJS.Platform = process.platform) =>
  platform === "win32" ? "ocw-folders.exe" : "ocw-folders";
type PrivacyStats = { mode: number; uid: number; ino: number; ctimeMs: number };
/** Decides, natively, that a Windows path is owned by this user and accessible
 * only to this user, LocalSystem and Administrators (ADR-0107). */
export type WindowsPrivacyCheck = (path: string) => Promise<boolean>;
let windowsPrivacy: WindowsPrivacyCheck | null = null;
const privateIdentities = new Map<string, string>();
/** Registered only by a qualified Windows helper. Without one, Windows fails closed. */
export function registerWindowsPrivacy(check: WindowsPrivacyCheck | null) {
  windowsPrivacy = check;
  privateIdentities.clear();
}
/** POSIX: owner-only mode bits and this user's uid. Windows reports neither, so
 * the helper checks the owner and DACL of `path` itself; a change of security
 * descriptor changes the ctime, which invalidates the cached decision. */
export async function ownerOnly(
  path: string,
  st: PrivacyStats,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "win32") return !(st.mode & 0o077) && st.uid === process.getuid?.();
  const check = windowsPrivacy;
  if (!check) return false;
  const key = `${st.ino}:${st.ctimeMs}`;
  if (privateIdentities.get(path) === key) return true;
  const ok = await check(path).catch(() => false);
  if (ok && windowsPrivacy === check) {
    if (privateIdentities.size > 4096) privateIdentities.clear();
    privateIdentities.set(path, key);
  }
  return ok;
}
/** The mode the host can store. Windows keeps one bit: writable (0600) or read-only (0400). */
export function hostMode(mode: number, platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? (mode & 0o200 ? 0o600 : 0o400) : mode;
}
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;
/** An absolute root or vault the helper may pin. On Windows only a drive-letter
 * path with portable components: never UNC, device (`\\.\`, `\\?\`), stream
 * (`:`), `/`, `.`/`..`, a trailing dot or space or a device name (ADR-0107). */
export function folderHostPathRefusal(path: string, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32")
    return path.startsWith("/") && path.length > 1 && !path.includes("\0") ? null : "invalid";
  const drive = /^[A-Za-z]:\\(.+)$/.exec(path);
  if (!drive || Buffer.byteLength(path) >= 4096) return "invalid";
  for (const part of drive[1]!.split("\\")) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      Buffer.byteLength(part) > 255 ||
      [...part].some((c) => c.charCodeAt(0) < 32 || '/:*?"<>|'.includes(c)) ||
      /[. ]$/.test(part) ||
      WINDOWS_DEVICE.test(part.split(".")[0]!.trimEnd())
    )
      return "invalid";
  }
  return null;
}
/** `real` (from realpath) names `path` itself. Windows paths compare without
 * case: a link or junction changes the path, never only its case. */
export function samePhysical(real: string, path: string, platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? real.toLowerCase() === path.toLowerCase() : real === path;
}
/** Persist a rename in `dir`. NTFS logs directory metadata and refuses a flush
 * on a read-only directory handle; the journals reconcile either outcome. */
export async function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
interface HelperHost {
  platform?: NodeJS.Platform;
  arch?: string;
  readAcl?: WindowsAclReader;
}
const trustedHelpers = new Map<string, string>();
/** Windows: only this user, LocalSystem, Administrators or TrustedInstaller may
 * own or write the helper and its directory, so nobody else can replace the
 * verified bytes before they run. Cached per file and directory identity. */
async function windowsHelperTrusted(
  directory: string,
  path: string,
  identity: string,
  readAcl: WindowsAclReader,
) {
  if (trustedHelpers.get(path) === identity) return true;
  const { user, sddl } = await readAcl([directory, path]);
  if (sddl.length !== 2 || !sddl.every((d) => sddlTrustedWriters(d, user))) return false;
  trustedHelpers.set(path, identity);
  return true;
}
export async function loadFolderHelper(
  directory: string,
  metadata: unknown,
  host: HelperHost = {},
): Promise<FolderHelper | null> {
  try {
    const platform = host.platform ?? process.platform;
    const parsed = Artifact.safeParse(metadata);
    const windows = platform === "win32";
    if (
      !parsed.success ||
      parsed.data.platform !== platform ||
      parsed.data.arch !== (host.arch ?? process.arch) ||
      !isAbsolute(directory) ||
      !samePhysical(await realpath(directory), directory, platform)
    )
      return null;
    const parent = await lstat(directory);
    if (!parent.isDirectory() || (!windows && (parent.mode & 0o022) !== 0)) return null;
    const path = join(directory, folderHelperName(platform));
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 1024 * 1024 ||
      (!windows &&
        ((info.mode & 0o7222) !== 0 ||
          (info.mode & 0o100) === 0 ||
          (info.uid !== process.getuid?.() && info.uid !== 0)))
    )
      return null;
    if (
      windows &&
      !(await windowsHelperTrusted(
        directory,
        path,
        `${parent.ino}:${parent.ctimeMs}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}`,
        host.readAcl ?? readWindowsAcl,
      ))
    )
      return null;
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const actual = await file.stat();
      if (
        info.dev !== actual.dev ||
        info.ino !== actual.ino ||
        info.size !== actual.size ||
        sha256(await file.readFile()) !== parsed.data.sha256
      )
        return null;
    } finally {
      await file.close();
    }
    return Object.freeze({ directory, artifact: Object.freeze(parsed.data) });
  } catch {
    return null;
  }
}

export type NativeFile = { identity: string; parent: string; mode: number; bytes: Buffer };
type Operation =
  | "inventory"
  | "list"
  | "probe"
  | "pin"
  | "read"
  | "stage"
  | "staged"
  | "recovery"
  | "parents"
  | "extend"
  | "absent"
  | "reserve"
  | "restore"
  | "publish";
function frame(fields: (string | Uint8Array)[]) {
  const parts: Buffer[] = [];
  for (const field of fields) {
    const bytes = Buffer.from(field);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(bytes.length);
    parts.push(head, bytes);
  }
  return Buffer.concat(parts);
}
function parseReply(out: Buffer): NativeFile {
  const end = out.indexOf(10);
  const header = /^OCW1 ([a-f0-9./-]+) ([a-f0-9./-]+) (\d{1,3}) (\d{1,7})$/.exec(
    out.subarray(0, end).toString("ascii"),
  );
  if (!header || end < 0 || end > 16448 || Number(header[4]) !== out.length - end - 1)
    throw new FolderFault("invalid");
  return {
    identity: header[1] === "-" ? "" : header[1]!,
    parent: header[2] === "-" ? "" : header[2]!,
    mode: Number(header[3]),
    bytes: out.subarray(end + 1),
  };
}
async function invoke(
  helper: FolderHelper,
  op: Operation | "retire" | "private",
  fields: string[],
  bytes: Uint8Array = Buffer.alloc(0),
) {
  if (bytes.length > 1024 * 1024 || fields.some((s) => s.includes("\0") || Buffer.byteLength(s) > 8192))
    throw new FolderFault("limit");
  if (!(await loadFolderHelper(helper.directory, helper.artifact))) throw new FolderFault("unsupported");
  return new Promise<NativeFile>((resolve, reject) => {
    const fail = (code: (typeof refusal)[number] = "io") => reject(new FolderFault(code));
    const child = spawn(join(helper.directory, folderHelperName()), [], {
      env: {},
      cwd: helper.directory,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    const parts: Buffer[] = [];
    let length = 0;
    child.stdin.on("error", () => {});
    child.on("error", () => fail("unsupported"));
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 1024 * 1024 + 16449) {
        child.kill("SIGKILL");
        fail("limit");
        return;
      }
      parts.push(chunk);
    });
    child.stdout.on("error", () => fail());
    child.on("close", (code) => {
      if (code !== 0) return fail(refusal[(code ?? 0) - 10]);
      try {
        resolve(parseReply(Buffer.concat(parts)));
      } catch {
        fail("invalid");
      }
    });
    child.stdin.end(frame([op, ...fields, bytes]));
  });
}
/** Windows only (ADR-0107): the owner and DACL of one daemon-private path. */
export async function helperPrivate(helper: FolderHelper, path: string) {
  if (folderHostPathRefusal(path)) return false;
  return invoke(helper, "private", [path, "", "", "", "", randomUUID(), "", "", ""]).then(
    () => true,
    () => false,
  );
}
/** Never expose retirement on a selected FolderVolume. The enclosing
 * installation, both recorded ancestor chains and the nonce are mandatory. */
export async function retirePrivateCopy(
  helper: FolderHelper,
  directory: string,
  nonce: string,
  identity: string,
  vaultIdentity: string,
) {
  if (!isAbsolute(directory) || !directory.endsWith(sep + "folder-service") || !/^[0-9a-f-]{36}$/.test(nonce))
    throw new FolderFault("invalid");
  const base = join(directory, "copies", nonce);
  const done = await invoke(helper, "retire", [
    join(base, "work"),
    join(base, "vault"),
    identity,
    vaultIdentity,
    "",
    nonce,
    "",
    "",
    "",
  ]);
  if (done.identity !== identity || done.parent !== vaultIdentity) throw new FolderFault("stale");
}
export async function probeFolderVolume(helper: FolderHelper, root: string, vault: string) {
  if (
    folderHostPathRefusal(root) ||
    folderHostPathRefusal(vault) ||
    !isAbsolute(root) ||
    !isAbsolute(vault) ||
    root === vault ||
    root.startsWith(vault + sep) ||
    vault.startsWith(root + sep)
  )
    throw new FolderFault("unsupported");
  const pin = await invoke(helper, "probe", [root, vault, "", "", "", randomUUID(), "", "", ""]);
  const call = (
    op: Operation,
    path = "item",
    slot: string = randomUUID(),
    identity = "",
    parent = "",
    mode = 0,
    bytes?: Uint8Array,
  ) =>
    invoke(
      helper,
      op,
      [root, vault, pin.identity, pin.parent, path, slot, identity, parent, String(mode)],
      bytes,
    );
  return {
    identity: pin.identity,
    vaultIdentity: pin.parent,
    check: () => call("pin"),
    inventory: (path: string, limit = 2000) => call("inventory", path, randomUUID(), "", "", limit),
    list: (path: string, limit = 2000) => call("list", path, randomUUID(), "", "", limit),
    lock: async () => {
      if (!(await loadFolderHelper(helper.directory, helper.artifact))) throw new FolderFault("unsupported");
      const child = spawn(join(helper.directory, folderHelperName()), [], {
        env: {},
        cwd: helper.directory,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let released = false;
      const finished = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.stdin.on("error", () => {});
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new FolderFault("busy"));
          }, 5000);
          child.once("error", () => {
            clearTimeout(timer);
            reject(new FolderFault("unsupported"));
          });
          child.once("close", () => {
            clearTimeout(timer);
            reject(new FolderFault("busy"));
          });
          let data = Buffer.alloc(0);
          child.stdout.on("data", (chunk: Buffer) => {
            data = Buffer.concat([data, chunk]);
            if (data.length > 16449) {
              child.kill("SIGKILL");
              return;
            }
            if (data.includes(10)) {
              clearTimeout(timer);
              try {
                if (parseReply(data).identity !== pin.identity) throw new FolderFault("conflict");
                resolve();
              } catch {
                reject(new FolderFault("invalid"));
              }
            }
          });
          child.stdin.write(
            frame(["lock", root, vault, pin.identity, pin.parent, "", randomUUID(), "", "", "", ""]),
          );
        });
        return {
          assertHeld() {
            if (released || child.exitCode !== null || child.signalCode !== null)
              throw new FolderFault("busy");
          },
          async release() {
            released = true;
            child.stdin.end();
            await finished;
          },
        };
      } catch (error) {
        child.stdin.end();
        throw error;
      }
    },
    read: (path: string, limit = 1024 * 1024) => call("read", path, randomUUID(), "", "", limit),
    stage: (slot: string, bytes: Uint8Array, mode: number) =>
      call("stage", "item", slot, "", "", mode, bytes),
    staged: (slot: string) => call("staged", "item", slot),
    recovery: (slot: string) => call("recovery", "item", slot),
    absent: (path: string) => call("absent", path),
    // The unguarded variant is for a fresh, private service copy only.
    parents: (path: string, prefix?: string, slot: string = randomUUID()) =>
      prefix === undefined ? call("parents", path) : call("extend", path, slot, prefix),
    reserve: (path: string, slot: string, identity: string, parent?: string) =>
      call("reserve", path, slot, identity, parent),
    restore: (path: string, slot: string, identity?: string, parent?: string) =>
      call("restore", path, slot, identity, parent),
    publish: (path: string, slot: string, identity?: string, parent?: string) =>
      call("publish", path, slot, identity, parent),
  };
}
export type FolderVolume = Awaited<ReturnType<typeof probeFolderVolume>>;
