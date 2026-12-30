// ADR-0199. A process number means nothing after the computer restarts: another program may have it. What keeps one
// also keeps which start of the system it was written in, compared for equality and never by the clock.
import { type ExecFileSyncOptionsWithStringEncoding, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import { win32 } from "node:path";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const options: ExecFileSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  timeout: 3000,
  stdio: ["ignore", "pipe", "ignore"],
};

function read(): string | null {
  try {
    if (process.platform === "darwin") {
      const id = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        ...options,
        windowsHide: true,
        env: {},
      }).trim();
      return uuid.test(id) ? id.toLowerCase() : null;
    }
    if (process.platform === "linux") {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return uuid.test(id) ? id.toLowerCase() : null;
    }
    if (process.platform === "win32") {
      // Windows counts its starts here. A start it does not count (fast startup) reads as the same one and keeps the veto.
      const root = process.env.SystemRoot ?? "C:\\Windows";
      const out = execFileSync(
        win32.join(root, "System32", "reg.exe"),
        [
          "query",
          "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters",
          "/v",
          "BootId",
        ],
        { ...options, windowsHide: true, env: { SystemRoot: root } },
      );
      const count = /\bBootId\s+REG_DWORD\s+0x([0-9a-f]{1,8})\b/i.exec(out)?.[1];
      return count ? `windows-${count.toLowerCase()}` : null;
    }
  } catch {
    /* Unknown: the process number keeps its veto. */
  }
  return null;
}

export interface Boot {
  /** This start of the system, or null when the system does not say. */
  session: string | null;
  /** When it began, by a clock that may have been set since. */
  at: number;
}
let session: string | null = null;
let reads = 0;
export function currentBoot(): Boot {
  // One failed read must not decide for as long as the app runs, nor may a system without an answer be asked for ever.
  if (session === null && reads < 3) {
    reads++;
    session = read();
  }
  return { session, at: Date.now() - uptime() * 1000 };
}

/** The clock may have been corrected between the record and now. */
const CLOCK_MARGIN_MS = 120_000;

/** Only certain when both sides name their start. A record from before this field is old only when it is clearly older
 * than this start. Anything in doubt is not. */
export function fromEarlierBoot(
  record: { startedAt: string; boot?: string | undefined },
  boot: Boot,
): boolean {
  if (record.boot !== undefined) return boot.session !== null && record.boot !== boot.session;
  return Date.parse(record.startedAt) < boot.at - CLOCK_MARGIN_MS;
}
