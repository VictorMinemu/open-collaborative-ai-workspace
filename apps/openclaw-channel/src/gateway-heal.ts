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

/** Review HI-03: a triggering turn's event, kept in the record for one re-run by the fresh process. */
export type HealReplayFrame = { type: string; seq: number; data: unknown };
/** How long the signal waits for every restarting trigger to acknowledge (its handler returned). */
export const HEAL_ACK_TIMEOUT_MS = 10_000;
const REPLAY_MAX = 16;

export type GatewayHeal = {
  /**
   * Asks for one restart of this gateway process for `agentId`. Refused at once without the deployment flag or past the
   * rate limit; otherwise `drain()` must resolve (no other turn in flight, new turns held, no refresh or sign-in in
   * flight) before the record is written and the signal scheduled. A drain that rejects (timeout) is refused and nothing
   * is killed. Never throws.
   *
   * Review HI-03: `replay` is the trigger's event, recorded for one re-run after the restart (`takeReplay`), so the
   * trigger itself can be acknowledged (`acked` resolves once its handler returned and the stream committed it): the
   * turns that finished after it are then never replayed. The signal waits for every restarting request's `acked`
   * (bounded by `ackTimeoutMs`), then the grace.
   */
  request(req: {
    agentId: string;
    drain: () => Promise<void>;
    replay?: HealReplayFrame;
    acked?: Promise<void>;
  }): Promise<HealOutcome>;
  /** Review HI-03: the triggers recorded by the restart before this process, once (removed from the record). */
  takeReplay(): Promise<HealReplayFrame[]>;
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
  ackTimeoutMs?: number;
};

type HealRecord = { restarts: string[]; replay?: HealReplayFrame[] };

/** The record's replay list: well-formed frames only (at most REPLAY_MAX); anything else is dropped, never fatal. */
function replayOf(value: unknown): HealReplayFrame[] {
  if (!Array.isArray(value)) return [];
  const ok = value.every(
    (f) =>
      f !== null &&
      typeof f === "object" &&
      typeof (f as HealReplayFrame).type === "string" &&
      Number.isInteger((f as HealReplayFrame).seq) &&
      (f as HealReplayFrame).data !== null &&
      typeof (f as HealReplayFrame).data === "object",
  );
  return ok ? (value as HealReplayFrame[]).slice(0, REPLAY_MAX) : [];
}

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
  const replay = replayOf((parsed as { replay?: unknown }).replay);
  return replay.length > 0 ? { restarts, replay } : { restarts };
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
  const ackTimeoutMs = opts.ackTimeoutMs ?? HEAL_ACK_TIMEOUT_MS;
  /** Review HI-03: the triggers of the heal under way (recorded for replay) and their acknowledgements. */
  let pendingReplay: HealReplayFrame[] = [];
  let acks: Promise<void>[] = [];
  /** The record as last written by this restart (late triggers are appended to it). */
  let written: HealRecord | null = null;
  let writes: Promise<void> = Promise.resolve();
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
    let prior: HealRecord;
    try {
      prior = await readRecord(file);
    } catch {
      return refuse(agentId, "restart record unreadable");
    }
    const t = now();
    const recent = prior.restarts.map((r) => Date.parse(r)).filter((at) => t - at < DAY_MS);
    if (recent.some((at) => t - at < HEAL_MIN_INTERVAL_MS) || recent.length >= HEAL_MAX_PER_DAY) {
      return refuse(agentId, "rate limited");
    }
    try {
      await drain();
    } catch {
      return refuse(agentId, "other turns still running");
    }
    const at = now();
    const record: HealRecord = {
      restarts: [...recent.map((r) => new Date(r).toISOString()), new Date(at).toISOString()],
    };
    // A replay list the previous process never took is kept (each trigger is still owed its answer).
    const replay = [...(prior.replay ?? []), ...pendingReplay].slice(0, REPLAY_MAX);
    if (replay.length > 0) record.replay = replay;
    try {
      // Written before the signal: a restart loop is bounded even if this process dies right after.
      await writeRecord(file, record);
    } catch {
      return refuse(agentId, "restart record not written");
    }
    written = record;
    restarting = true;
    log.warn?.(
      `restarting the OpenClaw gateway process after repeated agent database identity errors (bot ${agentId})`,
    );
    await report({ reason: "agent_db_identity", agentId, restarting: true });
    void signalAfterAcks();
    return "restarting";
  }

  /** Review HI-03: every restarting trigger acknowledged (or the ack timeout), the late records written, then the grace. */
  async function signalAfterAcks(): Promise<void> {
    const deadline = now() + ackTimeoutMs;
    for (;;) {
      const seen = acks.length;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        Promise.all(acks).then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), Math.max(0, deadline - now()));
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        log.warn?.("gateway restart: a triggering turn did not acknowledge in time; restarting anyway");
        break;
      }
      if (acks.length === seen) break;
    }
    await writes;
    setTimeout(() => {
      try {
        kill();
      } catch {
        // Not restarting after all: the bridge's watch re-runs the acknowledged triggers in this process.
        restarting = false;
        pendingReplay = [];
        acks = [];
        written = null;
        log.warn?.("gateway restart signal failed");
      }
    }, graceMs);
  }

  /** A trigger that joined after the decision: appended to the written record before the signal. */
  function recordLate(frame: HealReplayFrame): void {
    writes = writes.then(async () => {
      if (!written) return;
      const replay = [...(written.replay ?? []), frame].slice(0, REPLAY_MAX);
      written = { ...written, replay };
      await writeRecord(file, written).catch(() => {
        log.warn?.("gateway restart: a late trigger was not recorded for replay");
      });
    });
  }

  return {
    request({ agentId, drain, replay, acked }) {
      if (acked) acks.push(acked);
      if (restarting) {
        if (replay) recordLate(replay);
        return Promise.resolve("restarting");
      }
      if (replay) pendingReplay.push(replay);
      if (inFlight) return inFlight;
      inFlight = decide(agentId, drain)
        .catch(() => "refused" as const)
        .then((outcome) => {
          if (outcome === "refused") {
            pendingReplay = [];
            acks = [];
          }
          return outcome;
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
    async takeReplay() {
      let record: HealRecord;
      try {
        record = await readRecord(file);
      } catch {
        return [];
      }
      const replay = record.replay ?? [];
      if (replay.length === 0) return [];
      try {
        await writeRecord(file, { restarts: record.restarts });
      } catch {
        // Not removed: never re-run (a second run would answer twice); the restart record stays as it is.
        log.warn?.("gateway restart: the replay list could not be cleared; not re-run");
        return [];
      }
      return replay;
    },
  };
}
