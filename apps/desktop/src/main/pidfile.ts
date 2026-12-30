// Main-process ownership. A PID is a veto on launch, never permission to
// control a process. Positive authority always comes from a fresh local proof.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { LocalControlAuthority } from "@ocw/contracts/local-control-proof";
import { z } from "zod";
import { type Boot, currentBoot, fromEarlierBoot } from "../../../local-runtime/src/boot-session.js";
import {
  assertControlPresent,
  reserveInstallation,
  unixControlHome,
} from "../../../local-runtime/src/singleton.js";
import { DaemonStatusPayload } from "../shared/ipc";
import {
  authenticatedControlStatus,
  ControlAbsent,
  ControlRefused,
  controlSocketPath,
} from "./control-client";

const pid = z.int().positive().max(0x7fffffff);
const legacy = z.strictObject({ pid, startedAt: z.iso.datetime() });
const receipt = legacy.extend({
  phase: z.enum(["claim", "daemon"]),
  instanceId: z.uuid(),
  /** The start of the system it was written in (ADR-0199). Absent in older records or when the system does not say. */
  boot: z.string().min(1).max(64).optional(),
});
const record = z.union([receipt, legacy]);
type RecordFile = z.infer<typeof record>;
const scopeSchema = z.strictObject({
  installationId: z.uuid(),
  generation: z.int().positive(),
  deviceId: z.uuid().nullable(),
  deviceGeneration: z.int().positive().nullable(),
  appVersion: z.string().min(1).max(64),
});
export type DesktopScope = z.infer<typeof scopeSchema>;
const status = DaemonStatusPayload.extend({
  desktopOwner: scopeSchema.extend({ pid, role: z.literal("supervised"), protocol: z.literal(1) }),
});
export type VerifiedDaemon = DesktopScope & { pid: number; instanceId: string };
export type OwnerProbe =
  | { state: "running"; owner: VerifiedDaemon; report: DaemonStatusPayload; previousEnrollment?: true }
  /** A survivor another version of this app launched (an ordinary quit detaches it): the same protected
   * installation, generation and device, positively verified. Never adopted; only retired through an idle hold. */
  | { state: "other_version"; owner: VerifiedDaemon; report: DaemonStatusPayload }
  | { state: "absent" | "unavailable" | "locked" | "external" | "starting" };

/** ADR-0199: why nothing was started, as a fixed code for the log and the menu. Never an error's own text or a path. */
export type StartRefusal =
  /** The launch record cannot be read or is not private. */
  | "launch_record_unreadable"
  /** The process in the launch record is alive, or cannot be checked, and does not answer. */
  | "process_not_answering"
  /** Something else is at the control endpoint, or a socket without a launch record. */
  | "endpoint_unverified"
  /** The installation's lock was not granted. */
  | "installation_lock_refused";

const unknown = () => new Error("Runtime ownership unavailable");
const unix = process.platform !== "win32";

export function pidfilePath(home: string) {
  return join(home, "desktop-daemon.pid");
}
function directory(path: string) {
  if (unix) return unixControlHome(controlSocketPath(dirname(path)));
  controlSocketPath(dirname(path));
  return lstatSync(dirname(path), { bigint: true });
}
function privateEntry(stat: ReturnType<typeof directory>) {
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.size > 2048n ||
    (unix && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o7777n) !== 0o600n))
  )
    throw unknown();
}

/** Preserve unreadable and ambiguous records. The legacy record can only
 * block startup while its PID might be alive. It cannot authorize adoption. */
export function readPidfile(path: string): RecordFile | null {
  if (!lstatSync(dirname(path), { throwIfNoEntry: false })) return null;
  const root = directory(path);
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return null;
  privateEntry(before);
  const fd = openSync(path, constants.O_RDONLY | (unix ? constants.O_NONBLOCK | constants.O_NOFOLLOW : 0));
  try {
    const current = fstatSync(fd, { bigint: true });
    privateEntry(current);
    const parent = directory(path);
    if (
      before.ino !== current.ino ||
      before.dev !== current.dev ||
      parent.ino !== root.ino ||
      parent.dev !== root.dev
    )
      throw unknown();
    return record.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}

function same(a: RecordFile | null, b: RecordFile | null) {
  return isDeepStrictEqual(a, b);
}
function replace(path: string, before: RecordFile | null, after: z.infer<typeof receipt>) {
  const root = directory(path);
  const temp = join(dirname(path), `desktop-pid-${randomUUID()}`);
  const body = `${JSON.stringify(receipt.parse(after))}\n`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, body);
    // A power cut must not leave an empty record: it would stop every later start.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    const parent = directory(path);
    if (parent.ino !== root.ino || parent.dev !== root.dev || !same(before, readPidfile(path)))
      throw unknown();
    renameSync(temp, path);
  } catch (error) {
    // Never remove a changed entry, even in the installation's private directory.
    try {
      if (same(readPidfile(temp), after)) unlinkSync(temp);
    } catch {}
    throw error;
  }
}

/** Only used to veto the launching shell's deferred, one-shot handoff.
 * A receipt alone can neither adopt a process nor authorize a command. */
export function hasLaunchReceipt(home: string, instanceId: string, id: number) {
  try {
    const file = readPidfile(pidfilePath(home));
    return (
      !!file &&
      "instanceId" in file &&
      file.phase === "daemon" &&
      file.pid === id &&
      file.instanceId === instanceId
    );
  } catch {
    return false;
  }
}

export function processState(id: number) {
  try {
    process.kill(pid.parse(id), 0);
    return "live";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}
function matches(a: DesktopScope, b: DesktopScope) {
  return (
    a.installationId === b.installationId &&
    a.generation === b.generation &&
    a.appVersion === b.appVersion &&
    a.deviceId === b.deviceId &&
    a.deviceGeneration === b.deviceGeneration
  );
}
function pointsAt(file: RecordFile | null, owner: VerifiedDaemon) {
  return (
    !!file &&
    "instanceId" in file &&
    file.phase === "daemon" &&
    file.pid === owner.pid &&
    file.instanceId === owner.instanceId
  );
}
interface Inputs {
  home: string;
  control: LocalControlAuthority["control"];
  scope: () => DesktopScope | null;
  boot?: () => Boot;
}

export class DesktopOwnership {
  private readonly file: string;
  private readonly socket: string;
  private launched: VerifiedDaemon | undefined;
  /** Of the last `probe` or `claim`: null when it was not refused. */
  refusal: StartRefusal | null = null;
  constructor(private readonly deps: Inputs) {
    this.file = pidfilePath(deps.home);
    this.socket = controlSocketPath(deps.home);
  }

  /** Whether the recorded process may still be there. A number from an earlier start of the system belongs to another
   * program or to none, so it vetoes nothing (ADR-0199). It never proves an owner: the lock and the endpoint do. */
  private recorded(file: RecordFile) {
    const boot = (this.deps.boot ?? currentBoot)();
    return fromEarlierBoot(file, boot) ? "dead" : processState(file.pid);
  }

  private current(): DesktopScope | null {
    const scope = scopeSchema.safeParse(this.deps.scope());
    const control = this.deps.control();
    if (
      !scope.success ||
      control?.kind !== "desktop-control-v1" ||
      control.installationId !== scope.data.installationId ||
      control.generation !== scope.data.generation
    )
      return null;
    return scope.data;
  }

  /** Retirement may target the positively verified pre-pairing instance only
   * while the same protected installation and application still authorize it. */
  async probe(previous?: VerifiedDaemon, retiring = false): Promise<OwnerProbe> {
    this.refusal = null;
    try {
      const before = this.current();
      if (!before) return { state: "locked" };
      let file: RecordFile | null;
      try {
        file = readPidfile(this.file);
      } catch {
        this.refusal = "launch_record_unreadable";
        return { state: "unavailable" };
      }
      if (previous && !pointsAt(file, previous)) return { state: "unavailable" };
      // A fast approval can finish before the first poll. The launching
      // shell also knows the exact public identity it handed to this PID.
      const prior = previous ?? (this.launched && pointsAt(file, this.launched) ? this.launched : undefined);
      const expected = prior && retiring ? prior : before;
      if (
        expected.installationId !== before.installationId ||
        expected.generation !== before.generation ||
        expected.appVersion !== before.appVersion
      )
        return { state: "unavailable" };
      const expectedId = file && "instanceId" in file ? file.instanceId : undefined;
      let answer: Awaited<ReturnType<typeof authenticatedControlStatus>>;
      try {
        answer = await authenticatedControlStatus(
          {
            control: this.deps.control,
            ...(expectedId ? { instanceId: expectedId } : {}),
          },
          this.socket,
          5000,
        );
      } catch (error) {
        if (!same(file, readPidfile(this.file))) return { state: "unavailable" };
        const live = file ? this.recorded(file) : null;
        if (error instanceof ControlAbsent) {
          if (live === "live") return { state: previous ? "unavailable" : "starting" };
          if (live !== "unknown") return { state: "absent" };
        }
        if (error instanceof ControlRefused && live === "dead" && expectedId) return { state: "absent" };
        this.refusal = live === null || live === "dead" ? "endpoint_unverified" : "process_not_answering";
        // A private, witnessed endpoint with no desktop receipt belongs outside
        // this supervisor. This classification never grants control or reports it online.
        if (unix && !file && !previous && !(error instanceof ControlRefused)) {
          assertControlPresent(this.socket);
          this.refusal = null;
          return { state: "external" };
        }
        return { state: "unavailable" };
      }
      if (!file) return { state: "external" };
      const now = this.current();
      if (!now) return { state: "locked" };
      const { desktopOwner: meta, ...report } = status.parse(answer.result);
      const owner = { ...expected, pid: meta.pid, instanceId: answer.instanceId };
      // Only the app version may differ, and only for a first, unbound probe of a launch this shell did not make.
      const otherVersion =
        !prior &&
        !retiring &&
        meta.appVersion !== expected.appVersion &&
        matches(meta, { ...expected, appVersion: meta.appVersion });
      if (
        !same(file, readPidfile(this.file)) ||
        !pointsAt(file, owner) ||
        !matches(now, before) ||
        (!otherVersion && !matches(meta, expected)) ||
        (previous && !matches(previous, expected)) ||
        report.paired !== (meta.deviceId !== null) ||
        processState(meta.pid) !== "live"
      )
        return { state: "unavailable" };
      if (otherVersion)
        return { state: "other_version", owner: { ...owner, appVersion: meta.appVersion }, report };
      return {
        state: "running",
        owner,
        report,
        ...(!matches(expected, before) ? { previousEnrollment: true as const } : {}),
      };
    } catch {
      return { state: "unavailable" };
    }
  }

  /** The launcher briefly reserves the daemon's native installation lease.
   * A live receipt bridges release to child acquisition, including the gap
   * before the child can accept authenticated commands. No startup sweeps run. */
  async claim(
    spawn: (instanceId: string) => { readonly pid?: number | undefined },
    allowed: () => boolean,
  ): Promise<boolean> {
    const instanceId = randomUUID();
    const { session } = (this.deps.boot ?? currentBoot)();
    const marker = {
      phase: "claim" as const,
      pid: process.pid,
      instanceId,
      startedAt: new Date().toISOString(),
      ...(session ? { boot: session } : {}),
    };
    let before: DesktopScope | null;
    let prior: RecordFile | null;
    this.refusal = "launch_record_unreadable";
    try {
      before = this.current();
      if (!before || !allowed()) {
        this.refusal = null;
        return false;
      }
      prior = readPidfile(this.file);
      this.refusal = "process_not_answering";
      if (prior && this.recorded(prior) !== "dead") return false;
      this.refusal = "installation_lock_refused";
      const lease = await reserveInstallation(this.deps.home);
      try {
        lease.check();
        const now = this.current();
        if (!allowed() || !now || !matches(now, before) || (prior && this.recorded(prior) !== "dead"))
          return false;
        lease.check();
        replace(this.file, prior, marker);
      } finally {
        await lease.close();
      }
    } catch {
      return false;
    }
    this.refusal = null;
    let launched = false;
    try {
      const now = this.current();
      if (!allowed() || !now || !matches(before, now) || !same(marker, readPidfile(this.file))) return false;
      const child = spawn(instanceId);
      if (child.pid === undefined) return true;
      launched = true;
      replace(this.file, marker, { ...marker, phase: "daemon", pid: child.pid });
      this.launched = { ...now, pid: child.pid, instanceId };
      return true;
    } finally {
      if (!launched && same(readPidfile(this.file), marker)) unlinkSync(this.file);
    }
  }

  /** A verified exit and native lease release must agree. Never unlink a
   * successor's receipt or turn a lost control reply into a stop. */
  async retire(owner?: VerifiedDaemon): Promise<boolean> {
    try {
      const file = readPidfile(this.file);
      if ((owner && !pointsAt(file, owner)) || (file && this.recorded(file) !== "dead")) return false;
      const lease = await reserveInstallation(this.deps.home);
      try {
        lease.check();
        if (!same(file, readPidfile(this.file))) return false;
        if (file) {
          if (this.recorded(file) !== "dead") return false;
          lease.check();
          unlinkSync(this.file);
        }
        return true;
      } finally {
        await lease.close();
      }
    } catch {
      return false;
    }
  }
}
