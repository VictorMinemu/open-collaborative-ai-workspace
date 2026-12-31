import {
  CHECKOUT_BUSY,
  CHECKOUT_BUSY_MESSAGE,
  CHECKOUT_GONE,
  CHECKOUT_GONE_MESSAGE,
  PROJECT_FOLDER_UNAVAILABLE,
  PROJECT_FOLDER_UNAVAILABLE_MESSAGE,
  SESSION_STILL_RUNNING,
  SESSION_STILL_RUNNING_MESSAGE,
  type WorkSession,
} from "@ocw/contracts";
import { devices, type Tx, tenantOf, workPrompts } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { requeueCut } from "./continuity";
import { matchesIssuedAttempt } from "./execution-grant";
import { launchTurnAllowed } from "./launch-context";
import { loadWorkZonePolicy } from "./policy";
import type { SessionRow, WorkSessionDeps, WorkSessionService } from "./service";
import { ACTIVE_STATES } from "./states";

/**
 * How Work Zone sessions come back after their process was lost (ADR-0200): the computer, the app or the runtime
 * restarted, or the CLI ended by itself.
 *
 * The turn that was cut returns to the head of its queue (`cutTurn`), and the session waits for a new process
 * (`work_sessions.start_wait`). Nothing is started where the loss is noticed: one distributor for each device
 * (`WorkSessionService.runReturns`, which asks `nextReturn` what comes next) starts a few sessions and lets a few cut
 * turns go on, and does so again whenever a start or a turn ends. All of it is rows, so a restart of the API loses
 * nothing: `work_session.pause_scan` offers every minute what still waits. Every right is decided again by the ordinary
 * paths (`restart`, `tryDispatch`).
 *
 * ADR-0210: a session that has to wait says for what and goes on by itself. It fails only for a reason that will not end.
 */

type Prompt = typeof workPrompts.$inferSelect;
export type StartWait = NonNullable<SessionRow["startWait"]>;

/** Starts in progress, and turns at work, up to which a device takes back what a restart cut. */
const RETURN_LIMIT = { desktop: 3, service: 6 } as const;
/** The server's own code: the agent's CLI is not ready on the computer (it is missing, or it is being updated). */
export const RUNTIME_NOT_READY = "runtime_not_ready";
/** A start without an answer for this long no longer holds a place: others must not wait for it. */
export const START_ANSWER_MINUTES = 5;

/** The cut that stops a turn, counted within `CUT_WINDOW_MS`: what it does may be what brings the computer down. */
const MAX_CUTS = 3;
const CUT_WINDOW_MS = 60 * 60_000;

/** Minutes before each new try of a start that failed for a moment; the last one repeats. */
const START_DELAY_MINUTES = [1, 2, 5, 10, 20, 30] as const;
const MAX_STARTS = 8;
/**
 * ADR-0210: the folder is only taken for now. After a crash the agent of before gives it back within seconds, so the
 * first tries come soon; later it is free when somebody else ends, and a long wait says nothing.
 */
const BUSY: ReadonlySet<string> = new Set([CHECKOUT_BUSY, SESSION_STILL_RUNNING]);
const BUSY_DELAY_SECONDS = [3, 10, 30, 60, 120, 300, 600] as const;
/** ADR-0210: reasons that end by themselves one day. The session says which one it is, and never fails for it. */
const LASTING: ReadonlySet<string> = new Set([...BUSY, PROJECT_FOLDER_UNAVAILABLE, RUNTIME_NOT_READY]);
/** A start of the platform's own that failed for a reason that nobody knows. */
const START_FAILED = "start_failed";
const MAX_UNKNOWN_STARTS = 4;
const LATE_FOLDER =
  "The project folder isn’t available on the computer yet (it may be on a disk that isn’t mounted).";
/** What a device answers when a start fails only for now, and what a person reads while the session waits. */
const TRANSIENT_START: ReadonlyMap<string, string> = new Map([
  // The folder is only late, or the device cannot tell (every runtime before ADR-0199).
  ["checkout_unavailable", LATE_FOLDER],
  [PROJECT_FOLDER_UNAVAILABLE, LATE_FOLDER],
  [SESSION_STILL_RUNNING, SESSION_STILL_RUNNING_MESSAGE],
  // ADR-0209: the answer in a repository until the last command of the agent of before the crash ends.
  [
    CHECKOUT_BUSY,
    "This session’s folder is still in use on the computer, by another session or by this one’s agent from before the restart.",
  ],
  [RUNTIME_NOT_READY, "This session’s agent isn’t ready on the computer yet."],
  [START_FAILED, "The agent could not start on the computer."],
]);
const START_TEXT: Readonly<Record<string, string>> = {
  [PROJECT_FOLDER_UNAVAILABLE]: PROJECT_FOLDER_UNAVAILABLE_MESSAGE,
  checkout_unavailable:
    "This session’s folder could not be opened on the computer. Check that it is still there, then try again.",
  [CHECKOUT_GONE]: CHECKOUT_GONE_MESSAGE,
  [CHECKOUT_BUSY]: CHECKOUT_BUSY_MESSAGE,
  [SESSION_STILL_RUNNING]: SESSION_STILL_RUNNING_MESSAGE,
};

/** Why a start failed, for people: a sentence, never a code. */
export function startFailureText(error: string | null) {
  if (!error) return "The session could not start";
  return (
    START_TEXT[error] ??
    (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(error)
      ? "This session could not start on the computer. Try again."
      : error)
  );
}

/**
 * The wait of the LOCKED session after its start failed with `error`; null = the failure is final. `start_wait` says that
 * the platform itself brings the session back (ADR-0210): then nobody is looking at it, so an unknown reason is tried
 * again a few times too. The first start of a new session, and one that a person asked for, answer that person at once.
 */
export function startRetry(s: SessionRow, error: string | null): StartWait | null {
  if (!error || s.folderPreparationId || error === CHECKOUT_GONE) return null;
  const known = TRANSIENT_START.has(error);
  if (!s.startWait && (!known || s.lastLocalSeq <= 0)) return null;
  const code = known ? error : START_FAILED;
  // Each reason has its own tries: a long wait for a folder says nothing about what came after it.
  const count = (s.startWait?.code === code ? s.startWait.count : 0) + 1;
  if (!LASTING.has(error) && count >= (known ? MAX_STARTS : MAX_UNKNOWN_STARTS)) return null;
  const nth = (delays: readonly number[]) => delays[Math.min(count, delays.length) - 1]!;
  const seconds = BUSY.has(error) ? nth(BUSY_DELAY_SECONDS) : nth(START_DELAY_MINUTES) * 60;
  return {
    count,
    at: new Date(Date.now() + seconds * 1000).toISOString(),
    code,
  };
}

/** What a waiting start of a device may wait for that another one's news can bring. */
const WAITED: Readonly<Record<"folder" | "runtime", readonly string[]>> = {
  folder: [...BUSY],
  runtime: [RUNTIME_NOT_READY],
};
/**
 * ADR-0210: a session of the device ended, or the device said what its agents can do now. Whoever waits there for a
 * folder, or for its agent, asks again at once.
 */
export async function askAgain(tx: Tx, deviceId: string, waitedFor: keyof typeof WAITED) {
  await tx.execute(sql`
    update app.work_sessions s set start_wait=s.start_wait||jsonb_build_object('at',${new Date().toISOString()}::text)
     where s.id in (select w.id from app.work_sessions w
       where w.organization_id=${tenantOf(tx).organizationId}::uuid and w.device_id=${deviceId}::uuid
         and w.status='provisioning' and w.start_wait->>'at' is not null
         and w.start_wait->>'code' in (${sql.join(
           WAITED[waitedFor].map((code) => sql`${code}`),
           sql`,`,
         )})
       for update skip locked)`);
}

const CUT = "This turn was cut when the computer or the app restarted.";
const CUT_TEXT = {
  unsure:
    "The computer restarted before it confirmed the last message. Check what was done, and send it again if it is still needed.",
  owner: `${CUT} The session has another owner now, so it did not go on. Send a message to continue.`,
  agent: `${CUT} A change of agent was waiting, so it did not go on. Send a message to continue.`,
  outside: `${CUT} It came from outside content, so it runs only once. Send a message to continue.`,
  stopped:
    "This turn was stopped because what it was allowed to do had changed, so it did not go on. Send a message to continue.",
  off: `${CUT} Send a message to continue.`,
  often: "This turn was cut three times within an hour, so it stopped. Send a message to continue.",
} as const;
const CUT_TEXTS: ReadonlySet<string | null> = new Set(Object.values(CUT_TEXT));

/** What the LOCKED session's person still has to read when it loses its process again before it said anything new. */
export const keptNote = (s: Pick<SessionRow, "startWait" | "lastError">) =>
  s.startWait?.at || CUT_TEXTS.has(s.lastError) ? s.lastError : null;

/**
 * The session is LOCKED and the process of its turn `p` is gone. The turn waits at the head of the queue and goes on
 * (null), or it stays ended: then the answer is the sentence for the session, or `""` when there is nothing to explain (a
 * person had stopped it). `p.status` is `failed` when the device reported the turn's end just before the process' own.
 */
export async function cutTurn(
  tx: Tx,
  deps: WorkSessionDeps,
  svc: WorkSessionService,
  s: SessionRow,
  p: Prompt,
  stopped: boolean,
): Promise<string | null> {
  if (stopped || s.folderPreparationId || p.steeredInto || !ACTIVE_STATES.includes(s.status)) return "";
  if (p.pause?.stopped) return CUT_TEXT.stopped;
  // The device never said that it began, so nobody knows whether it ran. ADR-0210: the agent gets it again with that
  // said, and looks first. Neither a command nor a message with files chosen in the project can carry such a text.
  const unsure = p.status === "dispatched" && !p.pause?.continues;
  if (unsure && (p.body.startsWith("/") || p.hostFileRefs)) return CUT_TEXT.unsure;
  const ends = (text: string) => (unsure ? CUT_TEXT.unsure : text);
  if (p.executionGrant?.ownerId !== s.createdBy || !matchesIssuedAttempt(s, p, p.executionGrant))
    return ends(CUT_TEXT.owner);
  if (s.pendingRuntime) return ends(CUT_TEXT.agent);
  if (!(await launchTurnAllowed(tx, s, { ...p, status: "queued" }, false))) return ends(CUT_TEXT.outside);
  if ((await loadWorkZonePolicy(tx)).continueAfterRestart === false) return ends(CUT_TEXT.off);
  const now = Date.now();
  const cuts = [
    ...(p.pause?.cuts ?? []).filter((at) => now - Date.parse(at) < CUT_WINDOW_MS),
    new Date(now).toISOString(),
  ];
  if (cuts.length >= MAX_CUTS) return CUT_TEXT.often;
  await requeueCut(tx, deps, svc, s, p, cuts);
  return null;
}

/** What a turn keeps when the device reports its end as an error: it ran, so the end of its process may have cut it. */
export const ranUntilEnd = (p: Prompt): NonNullable<Prompt["pause"]> => ({
  reason: null,
  until: null,
  retryAt: null,
  count: 0,
  continues: false,
  ...p.pause,
  ran: true,
});

/** The platform asks the device to stop the LOCKED session's turn (a mode or a right was withdrawn): it never goes on. */
export async function noteStopped(tx: Tx, s: SessionRow) {
  const none = JSON.stringify({ reason: null, until: null, retryAt: null, count: 0, continues: false });
  await tx
    .update(workPrompts)
    .set({ pause: sql`coalesce(${workPrompts.pause},${none}::jsonb) || '{"stopped":true}'::jsonb` })
    .where(
      and(
        eq(workPrompts.organizationId, s.organizationId),
        eq(workPrompts.workSessionId, s.id),
        inArray(workPrompts.status, ["dispatched", "running"]),
        isNull(workPrompts.steeredInto),
      ),
    );
}

/** The turn that ended with an error just before the LOCKED session's process did: that end is what cut it. */
export async function turnOfDeadProcess(tx: Tx, s: SessionRow): Promise<Prompt | undefined> {
  const [last] = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.organizationId, s.organizationId),
        eq(workPrompts.workSessionId, s.id),
        isNull(workPrompts.steeredInto),
        isNotNull(workPrompts.completedAt),
        // One that the platform refused after it never ran.
        isNotNull(workPrompts.executionGrant),
      ),
    )
    .orderBy(sql`${workPrompts.completedAt} desc`)
    .limit(1);
  if (last?.status !== "failed" || !last.pause?.ran || last.pause.reason) return;
  return Date.now() - Date.parse(last.completedAt!) < 10_000 ? last : undefined;
}

type Return = { kind: "start" | "turn"; id: string };

/**
 * What the device takes back next; null = nothing now. Starts go first, since a turn needs its process, and what a person
 * asked goes before the work of agents. The device's own lock makes one distributor count and act at a time. It is taken
 * before any session row, and nobody who holds one waits for it.
 */
export async function nextReturn(tx: Tx, deviceId: string, tried: readonly string[]): Promise<Return | null> {
  const { organizationId } = tenantOf(tx);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`work-returns:${deviceId}`},0))`);
  const [host] = await tx
    .select({ kind: devices.hostKind })
    .from(devices)
    .where(
      and(
        eq(devices.organizationId, organizationId),
        eq(devices.id, deviceId),
        eq(devices.status, "online"),
        isNull(devices.revokedAt),
      ),
    );
  if (!host) return null;
  const limit = RETURN_LIMIT[host.kind ?? "desktop"];
  const skip = JSON.stringify(tried);
  const mine = sql`s.organization_id=${organizationId}::uuid and s.device_id=${deviceId}::uuid`;
  const due = sql`s.start_wait->>'at' is not null and (s.start_wait->>'code' is null or (s.start_wait->>'at')::timestamptz<=now())`;
  // Its start is with the device, which may still answer.
  const answering = sql`exists (select 1 from app.device_commands c where c.organization_id=s.organization_id
    and c.device_id=s.device_id and c.work_session_id=s.id and c.kind='session.start' and c.status in ('pending','sent')
    and c.created_at>now()-make_interval(mins=>${START_ANSWER_MINUTES}))`;
  const person = sql`(p.author_agent_id is null and p.source_session_id is null)`;

  const { rows: starts } = await tx.execute<{ id: string }>(sql`
    select s.id from app.work_sessions s
      left join lateral (
        select bool_or((p.pause->>'lost')::boolean and ${person}) as person, bool_or((p.pause->>'lost')::boolean) as lost,
               count(*) as queued
          from app.work_prompts p
         where p.organization_id=s.organization_id and p.work_session_id=s.id and p.status='queued') w on true
     where ${mine} and s.status='provisioning' and s.checkout_conflict is null and ${due}
       and not ${skip}::jsonb ? ('start:'||s.id::text)
       and ${limit} > (
         select count(*) from app.work_sessions s where ${mine} and s.status='provisioning' and ${answering})
     order by case when w.person then 0 when w.lost then 1 when w.queued>0 then 2 else 3 end,
              (s.start_wait->>'at')::timestamptz, s.id
     limit 1`);
  if (starts[0]) return { kind: "start", id: starts[0].id };

  // A person's cut turn whose session is still starting keeps its place ahead of the agents' work.
  const { rows: turns } = await tx.execute<{ id: string }>(sql`
    with place as (
      select ${limit} - (select count(*) from app.work_prompts p join app.work_sessions s on s.id=p.work_session_id
                          where ${mine} and s.status='running' and p.organization_id=s.organization_id
                            and p.status in ('dispatched','running') and p.steered_into is null) as free,
             (select count(*) from app.work_prompts p join app.work_sessions s on s.id=p.work_session_id
               where ${mine} and s.status='provisioning' and p.organization_id=s.organization_id and p.status='queued'
                 and (p.pause->>'lost')::boolean and ${person} and s.checkout_conflict is null
                 and (${due} or ${answering})) as coming)
    select s.id from app.work_prompts p join app.work_sessions s on s.id=p.work_session_id, place
     where ${mine} and s.status='idle' and p.organization_id=s.organization_id and p.status='queued'
       and p.pause is not null and (p.pause->>'lost')::boolean
       and coalesce((p.pause->>'free')::boolean,false)=false
       and (p.pause->>'retryAt' is null or (p.pause->>'retryAt')::timestamptz<=now())
       and not ${skip}::jsonb ? ('turn:'||s.id::text)
       and place.free > case when ${person} then 0 else place.coming end
     order by ${person} desc, p.created_at, p.id
     limit 1`);
  return turns[0] ? { kind: "turn", id: turns[0].id } : null;
}

/** Whether the arbiter leaves the prompt to the device's distributor (a person's Continue now passes it). */
export const awaitsReturn = (p: Pick<Prompt, "pause">) => p.pause?.lost === true && !p.pause.free;

/** A session's own line while it comes back. `cut` = its prompt that a restart cut, queued or running now. */
export function resumingOf(
  s: Pick<SessionRow, "status" | "startWait">,
  cut: string | null,
  waiting: boolean,
): WorkSession["resuming"] {
  const line = (state: "continuing" | "queued" | "retrying", until: string | null = null) => ({
    state,
    until,
    detail: state === "retrying" ? (TRANSIENT_START.get(s.startWait?.code ?? "") ?? LATE_FOLDER) : null,
    promptId: cut,
  });
  switch (s.status) {
    case "provisioning":
      if (s.startWait?.at) return s.startWait.code ? line("retrying", s.startWait.at) : line("queued");
      // Its start is with the computer: a new process for a session that was there before (ADR-0210).
      return cut || s.startWait ? line("continuing") : null;
    case "idle":
      // Waiting for an account says more than waiting for its turn.
      return cut && !waiting ? line("queued") : null;
    case "running":
    case "waiting_approval":
      return cut ? line("continuing") : null;
    default:
      return null;
  }
}
