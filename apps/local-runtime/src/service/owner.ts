// A unit's manager and the protected status endpoint must agree before a
// change can stop a service. Only an inactive unit and an absent endpoint
// allow an offline install. Never signal an unrelated process.
import { join } from "node:path";
import { z } from "zod";
import { type Boot, currentBoot, fromEarlierBoot } from "../boot-session.js";
import { controlSocketPath, type ServiceControlClient } from "../control-socket.js";
import { type ProtectedRelease, protectedRunningBuild } from "../maintenance/supervision.js";

export const RUNTIME_ALREADY_RUNS =
  "a runtime already runs on this account (the desktop app or a hand-started `ocw-runtime run`); stop it, then re-run";
export const DESKTOP_OWNS_RUNTIME =
  "the desktop app supervises the runtime on this account; use the desktop app or the service, not both";

/** A missed deadline leaves ownership unknown. */
export const OWNER_PROBE_TIMEOUT_MS = 2_000;

/** `<OCW_HOME>/desktop-daemon.pid` as `apps/desktop/src/main/pidfile.ts` writes it (read only, not imported). */
const DesktopPidfile = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string(),
  boot: z.string().optional(),
});

export type OwnerConflict =
  | { kind: "none" }
  | { kind: "socket" | "desktop" | "unknown" | "busy"; message: string };

export interface OwnerDeps {
  controlRequest: ServiceControlClient;
  /** A file's text, or null when it does not exist (the caller maps machine paths). */
  readText: (path: string) => Promise<string | null>;
  /** `process.kill(pid, 0)`. */
  kill: (pid: number, signal: 0) => void;
  /** This start of the system (default: `currentBoot`). */
  boot?: () => Boot;
  /** A manager report is corroborated by the authenticated runtime. */
  serviceActive: boolean | null;
  protectedOwner?: ProtectedOwner;
}

/** The supervisor corroborates the authenticated peer and its live installation
 * lease. Neither the manager nor the account's files can supply this evidence. */
export interface ProtectedOwner {
  running: ProtectedRelease;
  candidate?: ProtectedRelease;
  matchesOwner(running: ProtectedRelease): boolean;
  checkLease(): boolean;
}

async function verifiedOwner(home: string, paired: boolean, owner?: ProtectedOwner) {
  if (owner === undefined) return true;
  const { running, candidate } = owner;
  if (!paired || owner.checkLease() !== true || owner.matchesOwner(running) !== true) return false;
  if (!(await protectedRunningBuild(running, running.entry, home))) return false;
  if (
    candidate &&
    (candidate.installationId !== running.installationId ||
      candidate.generation <= running.generation ||
      candidate.entry === running.entry ||
      !(await protectedRunningBuild(candidate, candidate.entry, home)))
  )
    return false;
  return owner.checkLease() === true && owner.matchesOwner(running) === true && running.verify() === true;
}

function alive(pid: number, kill: OwnerDeps["kill"]): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another account.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function desktopDaemonAlive(home: string, deps: OwnerDeps): Promise<boolean> {
  const text = await deps.readText(join(home, "desktop-daemon.pid"));
  if (text === null) return false;
  let parsed: z.infer<typeof DesktopPidfile>;
  try {
    const result = DesktopPidfile.safeParse(JSON.parse(text));
    if (!result.success) return false;
    parsed = result.data;
  } catch {
    return false;
  }
  // ADR-0199: a process number from an earlier start of the system belongs to another program or to none.
  return !fromEarlierBoot(parsed, (deps.boot ?? currentBoot)()) && alive(parsed.pid, deps.kill);
}

export const ServiceDaemonStatus = z.object({
  host: z.literal("service"),
  paired: z.boolean(),
  sessions: z.array(z.unknown()),
  /** What a restart would cut right now, as the daemon counts it for its own updates. Absent in an older one. */
  appUpdate: z.object({ running: z.number().int().nonnegative() }).optional().catch(undefined),
});

const uncertain: OwnerConflict = {
  kind: "unknown",
  message: "Cannot verify the runtime owner. Check the service account and protected storage.",
};

export async function runtimeOwnerConflict(
  home: string,
  deps: OwnerDeps,
  /** `turns`: nothing at work (an open session comes back after a restart). `sessions`: none open at all. */
  requireNo?: "turns" | "sessions",
): Promise<OwnerConflict> {
  const desktop = await desktopDaemonAlive(home, deps).catch(() => null);
  if (desktop === null) return uncertain;
  if (desktop) return { kind: "desktop", message: DESKTOP_OWNS_RUNTIME };
  if (deps.serviceActive === null) return uncertain;
  try {
    const reply = await deps.controlRequest(
      controlSocketPath(home),
      { cmd: "status" },
      OWNER_PROBE_TIMEOUT_MS,
    );
    if (!deps.serviceActive) return { kind: "socket", message: RUNTIME_ALREADY_RUNS };
    const status = ServiceDaemonStatus.safeParse(reply.result);
    if (!reply.ok || !status.success || !(await verifiedOwner(home, status.data.paired, deps.protectedOwner)))
      return uncertain;
    const working = status.data.appUpdate?.running;
    if (requireNo === "turns" && working !== undefined) {
      if (working > 0)
        return { kind: "busy", message: "The runtime is working. Try again when it has finished." };
    } else if (requireNo && status.data.sessions.length > 0)
      return {
        kind: "busy",
        message: "The runtime still has active sessions. Try again when all sessions have stopped.",
      };
    return { kind: "none" };
  } catch (error) {
    return deps.protectedOwner === undefined &&
      !deps.serviceActive &&
      (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
      ? { kind: "none" }
      : uncertain;
  }
}

/** Recheck immediately before an automatic restart, even after the owner
 * check succeeded. A disappeared or changed service might still be busy. */
export async function runtimeIdle(
  home: string,
  deps: Pick<OwnerDeps, "controlRequest" | "protectedOwner">,
): Promise<boolean> {
  try {
    const reply = await deps.controlRequest(
      controlSocketPath(home),
      { cmd: "status" },
      OWNER_PROBE_TIMEOUT_MS,
    );
    const status = ServiceDaemonStatus.safeParse(reply.result);
    return (
      reply.ok &&
      status.success &&
      status.data.sessions.length === 0 &&
      (await verifiedOwner(home, status.data.paired, deps.protectedOwner))
    );
  } catch {
    return false;
  }
}
