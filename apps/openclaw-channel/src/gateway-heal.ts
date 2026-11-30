import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentChannelRuntimeHealReport } from "./agent-channel-protocol.js";

/**
 * 07.13.1.1.1 (D-03, RESEARCH root cause B): OpenClaw 2026.9.7 keeps its agent-database owners in a process-global
 * singleton (openclaw-agent-execution-Cr5IVXlL.mjs:373). Once a bot's database file disappears under an open owner,
 * every later turn of that bot fails with one of these errors until the process is replaced; OpenClaw's own gateway
 * restart is in-process inside a container and keeps the stale owner. The messages are pinned by
 * testing/fixtures/openclaw-2026.9.7-failure-copies.json (`identityErrors`, file and line in /app/dist).
 */
export const ADMISSION_IDENTITY_ERROR = "Session database changed while waiting for admission";
export const AGENT_DB_IDENTITY_ERRORS: readonly string[] = [
  "Agent creation no longer owns its originally observed target",
  "Agent database borrower belongs to another physical file",
  ADMISSION_IDENTITY_ERROR,
];

/** The record of this cell's self-restarts, in OpenClaw's state dir (the cell's volume). */
export const HEAL_RECORD_FILE = "ocw-heal.json";
/** At most one restart in this window… */
export const HEAL_MIN_INTERVAL_MS = 15 * 60_000;
/** …and at most HEAL_MAX_PER_DAY in 24 hours. */
export const HEAL_MAX_PER_DAY = 4;
const DAY_MS = 24 * 60 * 60_000;
/** How long the API report may hold the restart. */
export const HEAL_REPORT_TIMEOUT_MS = 5_000;
/** Between the decision and the signal, so the bot's restart sentence gets posted. */
export const HEAL_KILL_GRACE_MS = 3_000;

/**
 * The fixture message an error a dispatch threw carries (its message, or a cause's, up to three levels), else null.
 * Only Error objects count: reply text never reaches this (T-07.13.1.1.1-10-01).
 */
export function agentDbIdentityMessage(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const found = AGENT_DB_IDENTITY_ERRORS.find(
      (m) => current instanceof Error && current.message.includes(m),
    );
    if (found) return found;
    current = current.cause;
  }
  return null;
}

export function isAgentDbIdentityError(error: unknown): boolean {
  return agentDbIdentityMessage(error) !== null;
}

/**
 * Consecutive identity errors of one bot before a heal: 3 when every error of the streak is the admission one (it can
 * also come from a database swapped once, then fine), else 2.
 */
export function identityStreakThreshold(messages: readonly string[]): number {
  return messages.length > 0 && messages.every((m) => m === ADMISSION_IDENTITY_ERROR) ? 3 : 2;
}

export type HealOutcome = "restarting" | "refused";

export type GatewayHeal = {
  /**
   * Asks for one restart of this gateway process for `agentId`. Refused at once without the deployment flag or past the
   * rate limit; otherwise `drain()` must resolve (no other turn in flight, new turns held) before the record is written
   * and the signal scheduled. A drain that rejects (timeout) is refused and nothing is killed. Never throws.
   */
  request(req: { agentId: string; drain: () => Promise<void> }): Promise<HealOutcome>;
};

export type GatewayHealOptions = {
  /** OpenClaw's state dir (the cell volume): the record lives there and survives the restart. */
  stateDir: string;
  /** Only `OCW_CELL_RESTARTABLE=1` enables the restart (compose.yaml's `openclaw` service, beside its restart policy). */
  env?: Readonly<Record<string, string | undefined>>;
  /** The audit report (`POST /runtime-heal`); best effort, bounded by `reportTimeoutMs`. */
  report?: (body: AgentChannelRuntimeHealReport) => Promise<void>;
  /** Stops this process so the container's supervisor starts a fresh one. */
  kill?: () => void;
  now?: () => number;
  log?: { info?: (m: string) => void; warn?: (m: string) => void };
  graceMs?: number;
  reportTimeoutMs?: number;
};

type HealRecord = { restarts: string[] };

class UnreadableRecord extends Error {}

async function readRecord(file: string): Promise<HealRecord> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { restarts: [] };
    throw new UnreadableRecord("record not readable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UnreadableRecord("record is not JSON");
  }
  const restarts = (parsed as { restarts?: unknown } | null)?.restarts;
  if (
    !Array.isArray(restarts) ||
    !restarts.every((r) => typeof r === "string" && Number.isFinite(Date.parse(r)))
  ) {
    throw new UnreadableRecord("record has the wrong shape");
  }
  return { restarts };
}

async function writeRecord(file: string, record: HealRecord): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

export function createGatewayHeal(opts: GatewayHealOptions): GatewayHeal {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? {};
  const kill = opts.kill ?? (() => process.kill(process.pid, "SIGTERM"));
  const graceMs = opts.graceMs ?? HEAL_KILL_GRACE_MS;
  const reportTimeoutMs = opts.reportTimeoutMs ?? HEAL_REPORT_TIMEOUT_MS;
  const file = path.join(opts.stateDir, HEAL_RECORD_FILE);
  /** One heal at a time: concurrent requests share its drain and outcome. */
  let inFlight: Promise<HealOutcome> | null = null;
  /** The signal is scheduled: later requests (before the process stops) answer `restarting` again. */
  let restarting = false;
  let lastRefusalReportAt = Number.NEGATIVE_INFINITY;

  async function report(body: AgentChannelRuntimeHealReport): Promise<void> {
    if (!opts.report) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        opts.report(body),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, reportTimeoutMs);
        }),
      ]);
    } catch {
      log.warn?.(`runtime heal report for bot ${body.agentId ?? "-"} not sent`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function refuse(agentId: string, why: string): Promise<HealOutcome> {
    log.warn?.(`gateway restart refused for bot ${agentId} (${why})`);
    if (now() - lastRefusalReportAt >= HEAL_MIN_INTERVAL_MS) {
      lastRefusalReportAt = now();
      await report({ reason: "agent_db_identity", agentId, restarting: false });
    }
    return "refused";
  }

  async function decide(agentId: string, drain: () => Promise<void>): Promise<HealOutcome> {
    if (env.OCW_CELL_RESTARTABLE !== "1") return refuse(agentId, "not enabled for this deployment");
    let record: HealRecord;
    try {
      record = await readRecord(file);
    } catch {
      return refuse(agentId, "restart record unreadable");
    }
    const t = now();
    const recent = record.restarts.map((r) => Date.parse(r)).filter((at) => t - at < DAY_MS);
    if (recent.some((at) => t - at < HEAL_MIN_INTERVAL_MS) || recent.length >= HEAL_MAX_PER_DAY) {
      return refuse(agentId, "rate limited");
    }
    try {
      await drain();
    } catch {
      return refuse(agentId, "other turns still running");
    }
    const at = now();
    try {
      // Written before the signal: a restart loop is bounded even if this process dies right after.
      await writeRecord(file, {
        restarts: [...recent.map((r) => new Date(r).toISOString()), new Date(at).toISOString()],
      });
    } catch {
      return refuse(agentId, "restart record not written");
    }
    restarting = true;
    log.warn?.(
      `restarting the OpenClaw gateway process after repeated agent database identity errors (bot ${agentId})`,
    );
    await report({ reason: "agent_db_identity", agentId, restarting: true });
    setTimeout(() => {
      try {
        kill();
      } catch {
        restarting = false;
        log.warn?.("gateway restart signal failed");
      }
    }, graceMs);
    return "restarting";
  }

  return {
    request({ agentId, drain }) {
      if (restarting) return Promise.resolve("restarting");
      if (inFlight) return inFlight;
      inFlight = decide(agentId, drain)
        .catch(() => "refused" as const)
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
  };
}
