// ADR-0128 (principle 7): the owner of this computer chooses a folder that already exists, in the desktop's native picker
// or by looking through their home folder from the web. The server gets each folder's own name and a random reference
// that only this running daemon can turn back into a path. References live in memory, expire and are bounded. Only real
// folders under the home folder are listed: no files, links, hidden folders, OCW state or ~/Library. The rule a chosen
// folder must pass is the one every project passes (`projectDirRefusal`), checked again when the project is made.

import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  DEVICE_FOLDERS_MAX,
  type DeviceFolder,
  DeviceFolderName,
  type FoldersListResult,
} from "@ocw/contracts";
import { projectDirRefusal } from "./project-dir.js";

/** How long a reference stays valid; looking into a folder again gives new ones. */
export const FOLDER_CHOICE_TTL_MS = 30 * 60_000;
const MAX_CHOICES = 5_000;
/** Under the Device Link's frame limit (256 KiB) with room for the envelope. */
const MAX_LIST_BYTES = 200 * 1024;
/** Folders that hold no project of their own: package folders macOS shows as one file, and dependency trees. */
const SKIPPED = /(?:\.(?:app|bundle|framework|photoslibrary|musiclibrary|tvlibrary)|^node_modules)$/i;
/** macOS asks the person before a program reads these: never touched just to draw a badge. */
const ASKS_FIRST = new Set(["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"]);

export type FolderChoiceErrorCode = "folder_unavailable" | "folder_refused";
export class FolderChoiceError extends Error {
  constructor(readonly code: FolderChoiceErrorCode) {
    super(code);
    this.name = "FolderChoiceError";
  }
}

export interface FolderChoicesOptions {
  /** Folders that are never listed or chosen (the OCW home). */
  forbidden: string[];
  /** Real paths of the folders that are already projects here. */
  registered: () => readonly string[];
  home?: string;
  now?: () => number;
}

export class FolderChoices {
  private readonly choices = new Map<string, { path: string; expiresAt: number }>();
  constructor(private readonly opts: FolderChoicesOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private remember(path: string): string {
    const id = randomUUID();
    this.choices.set(id, { path, expiresAt: this.now() + FOLDER_CHOICE_TTL_MS });
    // Oldest first: a Map keeps insertion order.
    for (const old of this.choices.keys()) {
      if (this.choices.size <= MAX_CHOICES) break;
      this.choices.delete(old);
    }
    return id;
  }

  /** The one project rule against real paths: true for a folder that can't be a project. */
  private async rule(): Promise<(real: string) => boolean> {
    const home = resolve(this.opts.home ?? homedir());
    const realOf = (p: string) => realpath(p).catch(() => p);
    const forbidden = await Promise.all([join(home, ".ocw"), ...this.opts.forbidden].map(realOf));
    const realHome = await realOf(home);
    return (real) => projectDirRefusal(real, realHome, forbidden) !== null;
  }

  /** The folder behind `id`, still a real folder in the same place and allowed. Throws a fixed code, never a path. */
  async resolve(id: string): Promise<string> {
    const choice = this.choices.get(id);
    if (!choice || choice.expiresAt <= this.now()) throw new FolderChoiceError("folder_unavailable");
    // A folder replaced by a link since it was listed is not the folder the person saw.
    const real = await realpath(choice.path).catch(() => null);
    if (real !== choice.path || !(await lstat(real)).isDirectory())
      throw new FolderChoiceError("folder_unavailable");
    if ((await this.rule())(real)) throw new FolderChoiceError("folder_refused");
    return real;
  }

  /** The native picker's folder (desktop, local control only): may be anywhere a project may be. */
  async offer(path: string): Promise<{ folder: string; name: string; project: boolean }> {
    const real = await realpath(resolve(path)).catch(() => {
      throw new FolderChoiceError("folder_unavailable");
    });
    if (!(await lstat(real)).isDirectory()) throw new FolderChoiceError("folder_unavailable");
    if ((await this.rule())(real)) throw new FolderChoiceError("folder_refused");
    return {
      folder: this.remember(real),
      name: basename(real),
      project: this.opts.registered().includes(real),
    };
  }

  /** The folders inside the one behind `id` (null = the home folder). */
  async list(id: string | null): Promise<FoldersListResult> {
    let dir: string;
    try {
      dir = id === null ? await realpath(this.opts.home ?? homedir()) : await this.resolve(id);
    } catch {
      return { ok: false, reason: "gone" };
    }
    let names: string[];
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.test(e.name))
        .map((e) => e.name)
        .filter((n) => DeviceFolderName.safeParse(n).success);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return {
        ok: false,
        reason: code === "EPERM" || code === "EACCES" ? "denied" : code === "ENOENT" ? "gone" : "failed",
      };
    }
    names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
    const refused = await this.rule();
    const registered = new Set(this.opts.registered());
    const folders: DeviceFolder[] = [];
    let bytes = 0;
    let truncated = false;
    for (const name of names) {
      const path = join(dir, name);
      if (refused(path)) continue;
      bytes += Buffer.byteLength(JSON.stringify(name)) + 100;
      if (folders.length === DEVICE_FOLDERS_MAX || bytes > MAX_LIST_BYTES) {
        truncated = true;
        break;
      }
      const quiet = id === null && ASKS_FIRST.has(name);
      folders.push({
        id: this.remember(path),
        name,
        git:
          !quiet &&
          (await lstat(join(path, ".git")).then(
            () => true,
            () => false,
          )),
        project: registered.has(path),
      });
    }
    return { ok: true, folders, truncated };
  }
}
