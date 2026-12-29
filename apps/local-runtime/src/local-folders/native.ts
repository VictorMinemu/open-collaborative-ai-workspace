import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { FolderArtifact as Artifact } from "@ocw/contracts";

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
export async function loadFolderHelper(directory: string, metadata: unknown): Promise<FolderHelper | null> {
  try {
    const parsed = Artifact.safeParse(metadata);
    if (
      !parsed.success ||
      parsed.data.platform !== process.platform ||
      parsed.data.arch !== process.arch ||
      !isAbsolute(directory) ||
      (await realpath(directory)) !== directory
    )
      return null;
    const parent = await lstat(directory);
    if (!parent.isDirectory() || (parent.mode & 0o022) !== 0) return null;
    const path = join(directory, "ocw-folders");
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 1024 * 1024 ||
      (info.mode & 0o7222) !== 0 ||
      (info.mode & 0o100) === 0 ||
      (info.uid !== process.getuid?.() && info.uid !== 0)
    )
      return null;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
  op: Operation | "retire",
  fields: string[],
  bytes: Uint8Array = Buffer.alloc(0),
) {
  if (bytes.length > 1024 * 1024 || fields.some((s) => s.includes("\0") || Buffer.byteLength(s) > 8192))
    throw new FolderFault("limit");
  if (!(await loadFolderHelper(helper.directory, helper.artifact))) throw new FolderFault("unsupported");
  return new Promise<NativeFile>((resolve, reject) => {
    const fail = (code: (typeof refusal)[number] = "io") => reject(new FolderFault(code));
    const child = spawn(join(helper.directory, "ocw-folders"), [], {
      env: {},
      cwd: helper.directory,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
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
      const child = spawn(join(helper.directory, "ocw-folders"), [], {
        env: {},
        cwd: helper.directory,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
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
