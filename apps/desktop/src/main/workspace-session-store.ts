// ADR-0138: the main process alone seals the installed workspace's one session cookie with OS secure storage, so a
// quit, relaunch or update keeps the member signed in. In-memory network jars stay as ADR-0081 defines them.
// This module never logs: the value, the ciphertext and the paths stay out of every log.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { normalizeServerUrl } from "../shared/urls";
import { STRONG_LINUX_KEYRINGS, type TokenCipher } from "./config-store";

/** The session cookie value the API mints; the transport's strict cookie check uses this one definition. */
export const SESSION_COOKIE_VALUE = /^[A-Za-z0-9_.%+/=-]{1,4096}$/;

const FILE = "workspace-session.json";
const MAX_BYTES = 16 * 1024;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function normalized(api: string) {
  try {
    return normalizeServerUrl(api) === api;
  } catch {
    return false;
  }
}

export const StoredWorkspaceSession = z
  .strictObject({
    api: z.string().max(2048).refine(normalized),
    name: z.enum(["ocw.session_token", "__Secure-ocw.session_token"]),
    value: z.string().regex(SESSION_COOKIE_VALUE),
    expires: z.number().int().positive(),
  })
  .refine((cookie) => (cookie.name === "__Secure-ocw.session_token") === cookie.api.startsWith("https:"));
export type StoredWorkspaceSession = z.infer<typeof StoredWorkspaceSession>;

const Sealed = z.strictObject({ version: z.literal(1), sealed: z.string().min(1).max(MAX_BYTES).base64() });

export interface WorkspaceSessionPersistence {
  load(api: string): Promise<StoredWorkspaceSession | null>;
  save(cookie: StoredWorkspaceSession): Promise<void>;
  clear(): Promise<void>;
}

class Invalid extends Error {}

/** One sealed cookie in `dir/workspace-session.json` (0600, folder 0700, temp file + rename). Never rejects. */
export function createWorkspaceSessionStore(
  dir: string,
  cipher: TokenCipher,
  now: () => number = Date.now,
): WorkspaceSessionPersistence {
  const file = join(dir, FILE);
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>, fallback: T): Promise<T> => {
    const run = queue.then(task).catch(() => fallback);
    queue = run;
    return run;
  };

  /** Strong: available, and on Linux a real keyring. `basic_text` is weak and anything else unavailable. */
  const strong = () => {
    try {
      if (!cipher.isAvailable()) return false;
      if (!cipher.backend) return true;
      return STRONG_LINUX_KEYRINGS.includes(cipher.backend());
    } catch {
      return false;
    }
  };
  const remove = () => unlink(file).catch(() => undefined);

  async function readSealed() {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(file, readFlags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Invalid();
    }
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > MAX_BYTES ||
        (process.getuid && process.getuid() !== stat.uid) ||
        (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
      )
        throw new Invalid();
      const text = await handle.readFile("utf8");
      if (text.length > MAX_BYTES) throw new Invalid();
      const outer = Sealed.safeParse(JSON.parse(text));
      if (!outer.success) throw new Invalid();
      return outer.data.sealed;
    } catch {
      throw new Invalid();
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async function load(api: string) {
    let sealed: string | null;
    try {
      sealed = await readSealed();
    } catch {
      await remove();
      return null;
    }
    if (sealed === null || !strong()) return null;
    let cookie: StoredWorkspaceSession;
    try {
      const parsed = StoredWorkspaceSession.safeParse(
        JSON.parse(cipher.decrypt(Buffer.from(sealed, "base64"))),
      );
      if (!parsed.success || parsed.data.expires <= now()) throw new Invalid();
      cookie = parsed.data;
    } catch {
      await remove();
      return null;
    }
    return cookie.api === api ? cookie : null;
  }

  async function save(input: StoredWorkspaceSession) {
    const parsed = StoredWorkspaceSession.safeParse(input);
    if (!parsed.success) return;
    if (!strong()) {
      await remove();
      return;
    }
    const sealed = cipher.encrypt(JSON.stringify(parsed.data)).toString("base64");
    const body = `${JSON.stringify({ version: 1, sealed })}\n`;
    if (body.length > MAX_BYTES) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
      await chmod(tmp, 0o600);
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  return {
    load: (api) => serial(() => load(api), null),
    save: (cookie) => serial(() => save(cookie), undefined),
    clear: () => serial(remove, undefined),
  };
}
