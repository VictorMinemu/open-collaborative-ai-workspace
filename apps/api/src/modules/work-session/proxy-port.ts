import {
  type ModelProxyTokenClaims,
  POOL_PROVIDER_OF_RUNTIME,
  type PoolLimitReason,
  type RuntimeId,
} from "@ocw/contracts";
import { devices, type Tx, workPrompts, workSessions } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  type AccountPoolPort,
  earliestPoolReset,
  markLimited,
  markNeedsSignIn,
  noAccountSentence,
  type PoolAccountRow,
  type PoolHealthPorts,
  storedSessionAccount,
  usableFor,
} from "../account-pool";
import { clearMark, countProgress, markTurn } from "./continuity";
import { executionModel, matchesIssuedAttempt } from "./execution-grant";
import type { SessionRow, WorkSessionService } from "./service";
import { ACTIVE_STATES } from "./states";

/**
 * What the model proxy knows about the session a `use: "session"` credential names (07.18.1, D-05, D-09), read in the
 * credential's organization: the session is live, on the credential's device and runtime, and runs on a pool account.
 * `account` is that account's row (null = gone), `usable` whether it may serve this session right now (the one usable
 * rule, `usableFor`, with the device's own proxy announcement). Never holds a credential.
 */
export interface ProxySession {
  sessionId: string;
  deviceId: string;
  runtime: RuntimeId;
  /** The session's owner. */
  createdBy: string;
  /**
   * Whom this request's usage is attributed to (D-10, plan 13), read when the request arrived: the author of the
   * session's running prompt (or of the finished turn whose background work asks), else the owner.
   */
  requesterUserId: string;
  execution?: Execution | undefined;
  poolAccountId: string;
  account: PoolAccountRow | null;
  usable: boolean;
}

/** `ensure`'s answer: the account the session runs on now, or why none can serve it (a sentence for the CLI). */
export type ProxyEnsureResult = { row: PoolAccountRow } | { none: true; message: string };

/** What an upstream answer said about the account a proxied request ran on (the model proxy's `AccountVerdict`). */
export type ProxyAccountVerdict =
  | { kind: "limited"; reason: PoolLimitReason; resetsAt: Date | null }
  | { kind: "auth_failed" };

export interface ProxyLimitedInput {
  sessionId: string;
  /** The pool account the upstream request ran on. */
  accountId: string;
  verdict: ProxyAccountVerdict;
  now: Date;
  /** Move the session on (`ensureAccount`); false = only cool or retire the account (the switch cap was reached). */
  move: boolean;
  /** The limit cut an answer already under way: the CLI saw it, so its turn may end there (ADR-0178). */
  cut?: boolean;
}

/**
 * The work-session side of the model proxy (07.18.1, D-05, D-09, D-11; ADR-0057). The proxy calls these inside its own
 * short tenant transaction (`withTenant({ organizationId: claims.org, userId: null })`), commits, and only then makes
 * the upstream call: no transaction is ever held across a stream.
 *
 * - `resolve` reads (no lock, no write) so parallel requests of one session stay concurrent; `refused` = the
 *   credential no longer serves this request, with the reason (the provider's auth error).
 * - `ensure` runs only when the sticky account cannot serve: it locks the session and calls the work-session service's
 *   own `ensureAccount` (one rule with the dispatch path) restricted to accounts the proxy can serve (review WR-04), so
 *   a switch writes the row, the `account.switched` line on `ws:<id>` and the `account_pool.switched` audit row exactly
 *   as a turn's dispatch would. The proxy never switches to a device's own sign-in slot or its own login: with nothing
 *   the proxy can serve left it answers "none" and the session keeps its account (the next dispatch applies the 07.18
 *   fallback, D-11).
 *
 * Plan 16 added `limited` (the proxy's limit and dead-credential reports); keep each member's contract as documented here.
 */
export interface ModelProxySessionPort {
  resolve(
    tx: Tx,
    claims: ModelProxyTokenClaims,
    /** The request makes the model write (and spends): it needs a turn of its own. */
    generating: boolean,
  ): Promise<ProxySession | { refused: ProxyRefusalReason }>;
  ensure(tx: Tx, sessionId: string): Promise<ProxyEnsureResult>;
  /**
   * ADR-0178: the running turn was refused for `reason`; should that end it, it waits and goes on. Nothing for a reason
   * that takes a right away, and nothing without a running turn of the session's present owner.
   */
  refused(tx: Tx, sessionId: string, reason: ProxyRefusalReason | "no_account"): Promise<void>;
  /** The running turn asks again (`asked`), or was answered (`answered`): what was noted no longer counts. */
  resumed(tx: Tx, promptId: string, step: "asked" | "answered"): Promise<void>;
  /**
   * 07.18.1-16 (D-09, PROXY-05): the upstream said the account a request of the session ran on reached its plan limit
   * (`markLimited`: cools until the reset, else 5 minutes) or holds a dead credential (`markNeedsSignIn`). The proxy
   * is authoritative for proxied sessions (Pitfall 4), so this is the server-side `onAccountLimited`: it locks the
   * session and acts only while the session still runs on `accountId` (a concurrent request may have moved it already;
   * the account is then left as that request left it). With `move`, `ensureAccount` then switches the session exactly
   * as a dispatch would (the `account.switched` line on `ws:<id>`, `account_pool.switched` audit, reason `limit` or
   * `unavailable`) and the answer is the account to re-send to (the session's current one when it had already moved),
   * or why none can serve. No prompt is re-queued: the CLI never saw a failure, or saw it and retries on its own.
   */
  limited(tx: Tx, input: ProxyLimitedInput): Promise<ProxyEnsureResult>;
}

/**
 * ADR-0178: how long after a turn ended the work it left behind (a background command that finishes, a subagent, a
 * compaction) may still ask the model. Counted from the turn's own end and never renewed by a request.
 */
export const BACKGROUND_WINDOW_MS = 4 * 60 * 60_000;

/** Why the proxy does not serve a session's credential: a reason code for the log and for the sentence the CLI shows. */
export type ProxyRefusalReason =
  | "session_unknown"
  | "session_ended"
  | "epoch_changed"
  | "wrong_device"
  | "wrong_runtime"
  | "account_moved"
  | "folder_closed"
  | "credential_expired"
  | "turns_overlap"
  | "turn_not_proxied"
  | "turn_changed"
  | "turn_ended"
  | "author_not_allowed";

/** `promptId` = the running turn's prompt; absent for start-up traffic and for what a finished turn left behind. */
type Execution = { id: string; payerId: string; model: string; promptId?: string; paused?: boolean };
/** The refusals a new credential answers; every other one takes a right away. */
const RENEWABLE: ReadonlySet<ProxyRefusalReason> = new Set([
  "credential_expired",
  "epoch_changed",
  "account_moved",
  "turns_overlap",
]);
type ExecutionResult = { execution: Execution } | { refused: ProxyRefusalReason };
type Caller = Pick<WorkSessionService, "lock" | "ensureAccount"> &
  Partial<Pick<WorkSessionService, "folderActive" | "authorTurn">>;

/**
 * One checked out prompt owns a turn. A joining steer is not another payer. The turn keeps the model, payer and account
 * rights of its own grant: settings a person changes meanwhile are the next turn's (ADR-0178). With no turn running, the
 * work the last finished turn left behind is that turn's: same person, same grant, `BACKGROUND_WINDOW_MS` at most, and
 * only while its author would be allowed the same turn now.
 * Pre-upgrade prompts without a snapshot are valid only when they are unambiguous.
 */
async function executionOf(
  tx: Tx,
  s: SessionRow,
  svc: Partial<Pick<WorkSessionService, "authorTurn">>,
  claims: Pick<ModelProxyTokenClaims, "exp">,
): Promise<ExecutionResult> {
  const expiresAt = claims.exp * 1000;
  const expired = expiresAt <= Date.now();
  const rows = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        inArray(workPrompts.status, ["dispatched", "running"]),
        isNull(workPrompts.steeredInto),
      ),
    )
    .limit(2);
  if (rows.length > 1) return { refused: "turns_overlap" };
  let p = rows[0];
  const running = p ? { promptId: p.id, paused: p.pause !== null } : {};
  if (!p) {
    const [last] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.workSessionId, s.id),
          isNotNull(workPrompts.executionGrant),
          isNull(workPrompts.steeredInto),
        ),
      )
      // A turn that waits in the queue to go on comes first.
      .orderBy(sql`${workPrompts.completedAt} is not null`, desc(workPrompts.completedAt))
      .limit(1);
    // Startup traffic is owned by the session creator.
    if (!last) {
      if (expired) return { refused: "credential_expired" };
      return { execution: { id: s.id, payerId: s.createdBy, model: executionModel(s.model) } };
    }
    // A turn that failed, was stopped or waits to go on leaves nothing behind that may spend.
    if (
      last.status !== "completed" ||
      !last.completedAt ||
      !last.permissionMode ||
      Date.now() - Date.parse(last.completedAt) > BACKGROUND_WINDOW_MS
    )
      return { refused: "turn_ended" };
    const decided = await svc.authorTurn?.(tx, s, last);
    if (!decided?.ok || decided.mode !== last.permissionMode) return { refused: "author_not_allowed" };
    p = last;
  }
  // The daemon renews the credential between turns only, so a long turn may outlive it; nothing newer may use it.
  if (expired && (!p.dispatchedAt || Date.parse(p.dispatchedAt) >= expiresAt))
    return { refused: "credential_expired" };
  const g = p.executionGrant;
  if (!g)
    return { execution: { id: p.id, payerId: p.authorUserId, model: executionModel(s.model), ...running } };
  if (g.authority !== "proxy") return { refused: "turn_not_proxied" };
  if (s.createdBy !== g.ownerId || !matchesIssuedAttempt(s, p, g)) return { refused: "turn_changed" };
  return { execution: { id: g.id, payerId: g.payerId, model: g.model, ...running } };
}

const SESSION_NOT_ACTIVE = "This session is no longer active.";

/** The sentence a proxied request gets when its session moved to the device's own login (D-11). */
export const MOVED_TO_DEVICE_LOGIN =
  "The pool account is no longer available for this session; its next turn runs on this device's own sign-in.";

export function createModelProxySessionPort(
  svc: Caller,
  pool: AccountPoolPort,
  ports: PoolHealthPorts,
): ModelProxySessionPort {
  /**
   * The one account rule on a LOCKED session, restricted to what the proxy can serve (review WR-04): the account it
   * runs on now, or why none can serve it. Never switches to a device's own slot or login: when nothing the proxy can
   * serve is left, the session keeps its account and the answer is the no-account sentence.
   */
  const ensureOn = async (tx: Tx, s: SessionRow): Promise<ProxyEnsureResult> => {
    const check = await svc.ensureAccount(tx, s, { proxyOnly: true });
    if (!check.ok) return { none: true, message: check.message };
    if (check.account === null) return { none: true, message: MOVED_TO_DEVICE_LOGIN };
    if (check.account === undefined || check.account.kind !== "proxy") {
      return { none: true, message: noAccountSentence(null) };
    }
    const row = await pool.get(tx, check.account.accountId);
    if (!row) return { none: true, message: noAccountSentence(null) };
    return { row };
  };

  /** The turn met the accounts' limit: until the first reset when `none` is left, else it goes on at once. */
  const noteLimit = async (tx: Tx, s: SessionRow, none = true) => {
    const until = none
      ? await earliestPoolReset(tx, {
          provider: POOL_PROVIDER_OF_RUNTIME[s.runtime],
          deviceId: s.deviceId,
          consumer: "work_zone",
          now: new Date(),
        })
      : null;
    await markTurn(tx, s, none && !until ? "account" : "usage", until);
  };

  return {
    async resolve(tx, claims, generating) {
      const refused = (reason: ProxyRefusalReason) => ({ refused: reason });
      if (claims.use !== "session") return refused("session_unknown");
      const [found] = await tx
        .select({ row: workSessions, modelProxy: devices.modelProxyVersion })
        .from(workSessions)
        .innerJoin(devices, eq(devices.id, workSessions.deviceId))
        .where(eq(workSessions.id, claims.sub))
        .limit(1);
      if (!found) return refused("session_unknown");
      const { row } = found;
      if (!ACTIVE_STATES.includes(row.status)) return refused("session_ended");
      if (row.deviceId !== claims.dev) return refused("wrong_device");
      if (row.runtime !== claims.rt) return refused("wrong_runtime");
      if (
        (row.proxyEpoch ?? null) !== (claims.epoch ?? null) ||
        (claims.owner !== undefined && claims.owner !== row.createdBy)
      )
        return refused("epoch_changed");
      if (row.poolAccountId === null || found.modelProxy === null) return refused("account_moved");
      if (row.folderPreparationId) {
        const session = await svc.lock(tx, row.id);
        if (
          !session ||
          session.poolAccountId !== row.poolAccountId ||
          !(await svc.folderActive?.(tx, session))
        )
          return refused("folder_closed");
      }
      const turn = await executionOf(tx, row, svc, claims);
      // The CLI's own reads (its start-up probe, the model list, a token count) spend nothing and need no turn.
      if ("refused" in turn && (generating || claims.exp * 1000 <= Date.now())) return turn;
      const execution = "execution" in turn ? turn.execution : undefined;
      const provider = POOL_PROVIDER_OF_RUNTIME[row.runtime];
      const account = await pool.get(tx, row.poolAccountId);
      const { scope } = await pool.policy(tx, provider);
      const usable =
        account !== null &&
        account.provider === provider &&
        storedSessionAccount(account, { modelProxy: true })?.kind === "proxy" &&
        usableFor(account, {
          deviceId: row.deviceId,
          consumer: "work_zone",
          scope,
          modelProxy: true,
          now: new Date(),
        });
      return {
        sessionId: row.id,
        deviceId: row.deviceId,
        runtime: row.runtime,
        createdBy: row.createdBy,
        requesterUserId: execution?.payerId ?? row.createdBy,
        ...(execution ? { execution } : {}),
        poolAccountId: row.poolAccountId,
        account,
        usable,
      };
    },

    async ensure(tx, sessionId) {
      const s = await svc.lock(tx, sessionId);
      if (!s || !ACTIVE_STATES.includes(s.status)) return { none: true, message: SESSION_NOT_ACTIVE };
      return ensureOn(tx, s);
    },

    async refused(tx, sessionId, reason) {
      if (reason !== "no_account" && !RENEWABLE.has(reason)) return;
      const s = await svc.lock(tx, sessionId);
      if (!s || !ACTIVE_STATES.includes(s.status)) return;
      if (reason === "no_account") await noteLimit(tx, s);
      else await markTurn(tx, s, "access", null);
    },

    resumed: (tx, promptId, step) =>
      step === "asked" ? clearMark(tx, promptId) : countProgress(tx, promptId),

    async limited(tx, input) {
      const s = await svc.lock(tx, input.sessionId);
      if (!s || !ACTIVE_STATES.includes(s.status)) return { none: true, message: SESSION_NOT_ACTIVE };
      if (s.poolAccountId === input.accountId) {
        const account = await pool.get(tx, input.accountId);
        if (account && account.provider === POOL_PROVIDER_OF_RUNTIME[s.runtime]) {
          const report = { account, now: input.now, deviceId: s.deviceId, sessionId: s.id };
          if (input.verdict.kind === "auth_failed") {
            await markNeedsSignIn(tx, ports, report);
          } else {
            await markLimited(tx, ports, {
              ...report,
              reason: input.verdict.reason,
              resetsAt: input.verdict.resetsAt,
            });
          }
        }
      }
      const next = input.move
        ? await ensureOn(tx, s)
        : { none: true as const, message: noAccountSentence(null) };
      if ("none" in next || input.cut) await noteLimit(tx, s, "none" in next);
      return next;
    },
  };
}
