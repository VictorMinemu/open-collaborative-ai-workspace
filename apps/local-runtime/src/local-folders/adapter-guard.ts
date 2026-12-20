import { posix } from "node:path";
import {
  folderPathRefusal,
  type PermissionMode,
  POOL_PROVIDER_OF_RUNTIME,
  type RuntimeId,
} from "@ocw/contracts";
import type { RuntimeAccount, StartSessionOptions } from "../runtime.js";
import { FolderFault } from "./native.js";

/** Constructed inside the isolated adapter process. Only the supervisor
 * holds the actual proxy credential. This sentinel has no authority outside
 * the private network namespace. */
export const WORKER_AUTH = "ocw-internal";
export interface FolderAdapterGrant {
  runtime: RuntimeId;
  sessionId: string;
  model: string | null;
  cwd: string;
  baseUrl: string;
  check: () => void;
}
export const workerEnv = () => ({ HOME: "/home/worker", TMPDIR: "/tmp", LANG: "C.UTF-8", PATH: "/usr/bin" });
export function assertWorkerProxy(g: FolderAdapterGrant, account: RuntimeAccount | null | undefined) {
  g.check();
  if (
    account?.kind !== "proxy" ||
    account.provider !== POOL_PROVIDER_OF_RUNTIME[g.runtime] ||
    account.token !== WORKER_AUTH ||
    account.baseUrl !== g.baseUrl ||
    !(Date.parse(account.expiresAt) > Date.now())
  )
    throw new FolderFault("denied");
}
export function assertWorkerMode(
  g: FolderAdapterGrant,
  patch: { model?: string | null; permissionMode?: PermissionMode },
) {
  g.check();
  if (
    (patch.model !== undefined && patch.model !== g.model) ||
    patch.permissionMode === "auto" ||
    patch.permissionMode === "fullAccess"
  )
    throw new FolderFault("denied");
}
export function assertWorkerLaunch(opts: StartSessionOptions, runtime: RuntimeId) {
  const g = opts.folderIsolation;
  if (!g) return;
  if (
    g.runtime !== runtime ||
    g.sessionId !== opts.sessionId ||
    g.cwd !== opts.cwd ||
    g.model !== (opts.model ?? null) ||
    opts.resumeRuntimeSessionId ||
    opts.browser ||
    opts.fastMode ||
    opts.sessionTools?.offered
  )
    throw new FolderFault("denied");
  assertWorkerProxy(g, opts.account);
  assertWorkerMode(g, opts);
}
export function workerFileAllowed(cwd: string, path: string) {
  if (path.includes("\\") || path.split("/").includes("..")) return false;
  const name = posix.relative(cwd, posix.resolve(cwd, path));
  return !!name && !folderPathRefusal(name);
}
