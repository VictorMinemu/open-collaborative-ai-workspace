import {
  CONNECT_LIMITS,
  CONNECT_SIGN_IN_WAIT_MS,
  ConnectChange,
  ConnectChoiceQuestion,
  type ConnectOption,
  ConnectOptionId,
  ConnectorAccountAudience,
  type ConnectState,
  ConnectUnreviewed,
  type ConnectWidget,
  McpServerAudience,
} from "@ocw/contracts";
import { connectRequests, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { canonicalHash } from "../../lib/canonical-json";
import { randomToken } from "../../lib/crypto";
import { badRequest, conflict } from "../../lib/errors";
import type { ConnectWayIn } from "./connect-pipeline";

/**
 * Phase 07.41 (D-02, D-03; CC-11, CC-12): the store of connect requests (`app.connect_requests`), one row per connect
 * intent, readable and writable only by its asker (owner-only RLS on `asker_user_id`, on top of the tenant policy).
 * The row is the pipeline's state: the station reached, the widget the card shows and its state, the chosen server, the
 * label, the audience as stable ids and the hash the next decision must carry. Nothing secret is ever stored here.
 *
 * Every function runs in the caller's tenant transaction as the asker; a load or a transition for anyone else finds
 * no row (RLS) and answers null.
 *
 * 07.42-14 (ADR-0117 §6): a request answers one target, a bot's turn or the prompt of a Work Zone session
 * (`connect_requests_target_ck`). `loadConnectRequest` reads chat requests only and `loadAnyConnectRequest` either one. A
 * person's decision loads its request with `loadDecidableRequest` (connect-origin.ts), which also asks whether they may
 * still read the session.
 */

type StoredRequest = typeof connectRequests.$inferSelect;
type StoredInsert = typeof connectRequests.$inferInsert;
type ChatTarget = "agentId" | "turnEventId" | "conversationId";
type SessionTarget = "workSessionId" | "promptId" | "idempotencyKey";

/** A request that answers a bot's turn. Its card is a message of the turn's conversation. */
export type ConnectRequestRow = Omit<StoredRequest, ChatTarget | SessionTarget> & Record<ChatTarget, string>;
/** A request that answers a prompt of a Work Zone session. Its card is its `connect_session_cards` row. */
export type ConnectSessionRequestRow = Omit<StoredRequest, ChatTarget | SessionTarget | "intent"> &
  Record<ChatTarget, null> &
  Record<SessionTarget, string> & { intent: "connect" | "connections" };
export type AnyConnectRequestRow = ConnectRequestRow | ConnectSessionRequestRow;

export type ConnectRequestInsert = Omit<StoredInsert, ChatTarget | SessionTarget> &
  Record<ChatTarget, string>;
export type ConnectSessionRequestInsert = Omit<
  StoredInsert,
  ChatTarget | SessionTarget | "threadRootId" | "cardMessageId" | "intent"
> &
  Record<SessionTarget, string> & { intent: "connect" | "connections" };

export const isSessionRequest = (row: AnyConnectRequestRow): row is ConnectSessionRequestRow =>
  "workSessionId" in row && row.workSessionId !== null;

/** Where an audit row places a decision on a request: with the bot that asked for it, or in its session. */
export const auditTargetOf = (row: AnyConnectRequestRow): { agentId: string } | { sessionId: string } =>
  isSessionRequest(row) ? { sessionId: row.workSessionId } : { agentId: row.agentId };

/** `connect_requests_target_ck` makes every stored row one of the two. */
const typed = (row: StoredRequest) => row as AnyConnectRequestRow;

/** Of rows a query read itself, the ones that answer a bot's turn. */
export const chatRequests = (rows: readonly StoredRequest[]): ConnectRequestRow[] =>
  rows.flatMap((stored) => {
    const row = typed(stored);
    return isSessionRequest(row) ? [] : [row];
  });

/** An audience with its ids sorted, so equal audiences hash the same whatever order they were chosen in. */
export function sortedAudience(audience: ConnectorAccountAudience): ConnectorAccountAudience {
  switch (audience.kind) {
    case "units":
      return { kind: "units", unitIds: [...audience.unitIds].sort() };
    case "people":
      return { kind: "people", userIds: [...audience.userIds].sort() };
    default:
      return audience;
  }
}

/**
 * The hash a sign-in (or the next decision) must carry (R-03): bound to the request, the server, the label, the
 * audience (ids sorted) and the way in, so a tap consents to exactly what the card showed. Computed by the API only.
 * 07.41-18 review: when the card also opens the server itself (`serverAudience`, the audience the server would be
 * widened to), that is bound too; a card that opens nothing hashes exactly as before.
 * 07.41-20 review: a public-list server's host and namespace the card shows (`ConnectUnreviewed`) are bound the same
 * way, so a sign-in hash never covers a host the card did not state; a reviewed or catalog server hashes as before.
 */
export function actionHashOf(p: {
  requestId: string;
  serverId: string | null;
  label: string | null;
  audience: ConnectorAccountAudience | null;
  wayIn: ConnectWayIn | null;
  serverAudience?: McpServerAudience | null;
  unreviewed?: ConnectUnreviewed | null;
  apiAgain?: string | undefined;
  apiReconnect?: { accountId: string; accountVersion: string } | undefined;
  draftSha256?: string | null | undefined;
}): string {
  return canonicalHash({
    v: 1,
    requestId: p.requestId,
    serverId: p.serverId,
    label: p.label,
    audience: p.audience ? sortedAudience(p.audience) : null,
    wayIn: p.wayIn,
    ...(p.apiAgain ? { apiAgain: p.apiAgain } : {}),
    ...(p.apiReconnect ? { apiReconnect: p.apiReconnect } : {}),
    ...(p.draftSha256 ? { draftSha256: p.draftSha256 } : {}),
    ...(p.serverAudience ? { serverAudience: sortedServerAudience(p.serverAudience) } : {}),
    ...(p.unreviewed ? { unreviewed: { host: p.unreviewed.host, publisher: p.unreviewed.publisher } } : {}),
  });
}

/** A server audience with its unit ids sorted, so equal audiences hash and compare the same. */
export function sortedServerAudience(audience: McpServerAudience): McpServerAudience {
  return audience.kind === "units" ? { kind: "units", unitIds: [...audience.unitIds].sort() } : audience;
}

/**
 * 07.41-18 review: what a sign-in request stores in `change` when its tap also widens the server's own audience (the
 * audience the server becomes, decided when the card was posted, shown on the card, bound into the action hash).
 */
export const ConnectServerWidening = z.strictObject({
  kind: z.literal("server_audience"),
  to: McpServerAudience,
});
export type ConnectServerWidening = z.infer<typeof ConnectServerWidening>;

/** The server audience a request's card consented to widen to, or null (nothing to widen, or another kind of change). */
export function serverWideningOf(change: unknown): McpServerAudience | null {
  const parsed = ConnectServerWidening.safeParse(change);
  return parsed.success ? sortedServerAudience(parsed.data.to) : null;
}

type NewRequest<T> = Omit<T, "organizationId" | "askerUserId"> & { id: string };

async function insertRequest(tx: Tx, values: NewRequest<StoredInsert>): Promise<AnyConnectRequestRow> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("connect request without an asker");
  const [row] = await tx
    .insert(connectRequests)
    .values({ ...values, organizationId, askerUserId: userId })
    .returning();
  if (!row) throw new Error("connect request not inserted");
  return typed(row);
}

/** Inserts one request for the transaction's user (the asker); the caller mints the id. */
export const createConnectRequest = (tx: Tx, values: NewRequest<ConnectRequestInsert>) =>
  insertRequest(tx, values) as Promise<ConnectRequestRow>;

/** 07.42-14: the same for a request that answers a prompt of a Work Zone session. */
export const createSessionConnectRequest = (tx: Tx, values: NewRequest<ConnectSessionRequestInsert>) =>
  insertRequest(tx, values) as Promise<ConnectSessionRequestRow>;

/**
 * The asker's request, whether it answers a bot's turn or a Work Zone prompt (owner-only RLS; another person, an admin
 * or no user reads null).
 */
export async function loadAnyConnectRequest(
  tx: Tx,
  requestId: string,
  opts: { lock?: boolean } = {},
): Promise<AnyConnectRequestRow | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const query = tx
    .select()
    .from(connectRequests)
    .where(and(eq(connectRequests.id, requestId), eq(connectRequests.askerUserId, userId)));
  const [row] = opts.lock ? await query.for("update") : await query;
  return row ? typed(row) : null;
}

/** The asker's request when it answers a bot's turn; a session's request reads as absent. */
export async function loadConnectRequest(
  tx: Tx,
  requestId: string,
  opts: { lock?: boolean } = {},
): Promise<ConnectRequestRow | null> {
  const row = await loadAnyConnectRequest(tx, requestId, opts);
  return row && !isSessionRequest(row) ? row : null;
}

// ---------------------------------------------------------------- the widgets' server-held detail (07.41-06)

/**
 * A choice card's detail, kept in the request's `change` jsonb (kind `choice`): the question, single or multi-select,
 * what a multi-select searches, its commit (the sign-in itself, or Continue), the options picked so far (opaque ids of
 * `options`) and how many options matched in all (defaults to the stored options). The values stay in `options`.
 */
export const ConnectStoredChoice = z.object({
  kind: z.literal("choice"),
  question: ConnectChoiceQuestion,
  multi: z.boolean(),
  searchable: z.enum(["teams", "people"]).nullable(),
  commit: z.enum(["sign_in", "continue"]).nullable(),
  selectedIds: z.array(z.string()).max(CONNECT_LIMITS.storedOptionsMax).default([]),
  total: z.number().int().nonnegative().optional(),
});
export type ConnectStoredChoice = z.infer<typeof ConnectStoredChoice>;

/**
 * A confirmation's change, kept in `change` (R-03: grant, revoke or disconnect only): who is added or removed (or, for
 * a disconnect, everyone who uses it), the audience before and after (null after a disconnect), by stable ids. Not
 * strict: the confirm route adds what it applied (`applied`, plan 16) so an Undo reverses exactly that.
 */
export const ConnectStoredChange = z.object({
  kind: ConnectChange,
  target: ConnectorAccountAudience,
  before: ConnectorAccountAudience,
  after: ConnectorAccountAudience.nullable(),
});
export type ConnectStoredChange = z.infer<typeof ConnectStoredChange>;

/**
 * The part of `candidate` a sign-in or secret card shows: where to find the key, from the reviewed directory, and a
 * public-list install's host and verified namespace (07.41-15 review; display only).
 */
export const ConnectStoredCandidate = z.object({
  apiDraftId: z.uuid().optional(),
  apiVersionId: z.uuid().optional(),
  apiAgain: z.string().min(1).max(64).optional(),
  apiReconnect: z
    .strictObject({ accountId: z.uuid(), accountVersion: z.string().regex(/^[a-f0-9]{64}$/u) })
    .optional(),
  draftSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  keyHint: z.string().min(1).max(200).optional(),
  unreviewed: ConnectUnreviewed.optional(),
});
export type ConnectStoredCandidate = z.infer<typeof ConnectStoredCandidate>;

/**
 * ADR-0194: a request whose connection is the company's own, built by the agent from the service's documentation. Its
 * address came from a model, so the person confirms it, and who it is for, on the card (`confirmed`); that is also what
 * lets one asked after outside content be for others (R-05).
 */
export const isOwnApiRequest = (row: Pick<AnyConnectRequestRow, "candidate">): boolean =>
  typeof row.candidate?.apiDraftId === "string" || typeof row.candidate?.publishedFromDraft === "string";
/** The refusal of a tap on such a card without that confirmation; the card stays as it is. */
export const confirmFirst = () => badRequest("Confirm the address and who it is for first.", "confirm_first");

/** What a transition may change (never the asker, the agent, the turn, the conversation or the intent). */
export type ConnectRequestChange = Partial<
  Pick<
    ConnectRequestInsert,
    | "station"
    | "widget"
    | "state"
    | "service"
    | "serverId"
    | "candidate"
    | "label"
    | "audience"
    | "wayIn"
    | "options"
    | "change"
    | "outcome"
    | "actionHash"
    | "undoHash"
    | "undoUntil"
    | "accountId"
    | "providerLabel"
    | "resultCode"
    | "supersededBy"
    | "expiresAt"
    | "cardMessageId"
  >
>;

/**
 * Moves a request on, optimistically: only when its `updated_at` is still `expectedUpdatedAt` (the row the caller
 * decided from), so two decisions on the same card never both apply. Null = the row changed meanwhile, or is not the
 * caller's. `R` is the kind of row the caller loaded: a request never changes its target.
 */
export async function transitionConnectRequest<R extends AnyConnectRequestRow = ConnectRequestRow>(
  tx: Tx,
  p: { requestId: string; expectedUpdatedAt: string; set: ConnectRequestChange },
): Promise<R | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [row] = await tx
    .update(connectRequests)
    // clock_timestamp(): two transitions in one transaction still get distinct stamps.
    .set({ ...p.set, updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(connectRequests.id, p.requestId),
        eq(connectRequests.askerUserId, userId),
        eq(connectRequests.updatedAt, p.expectedUpdatedAt),
      ),
    )
    .returning();
  return row ? (typed(row) as R) : null;
}

// ---------------------------------------------------------------- transitions (07.41-06; D-03, UI-SPEC state vocabulary)

/** Where a request stands: the widget its card shows and that widget's state. */
export interface ConnectPosition {
  widget: ConnectWidget;
  state: ConnectState;
}

const pos = (widget: ConnectWidget, state: ConnectState): ConnectPosition => ({ widget, state });

/** The widgets a card asks with (a receipt answers; it never expires nor is replaced). */
const ASKING_WIDGETS = ["choice", "sign_in", "secret", "confirm", "waiting_admin", "turn_on"] as const;

/**
 * Every move a request may make (T-07.41-06-04); `assertConnectTransition` refuses any other pair. Per the UI-SPEC:
 * - choice: idle → pending → the next widget idle (a follow-up choice, the sign-in, the secret or the confirmation),
 *   the sign-in itself when a multi-select's commit is the sign-in (R-03, one tap), the asked-admin receipt, the done
 *   choice itself (07.41-22: an account choice), failed or cancelled; a retryable failed choice → pending (Try again);
 * - sign_in, secret: idle or failed → pending → the receipt (done) or failed;
 * - confirm: idle → pending → the receipt (done), cancelled, or failed (the right was lost meanwhile);
 * - receipt: done → pending (Undo or Connect again) → done (undone, or the undo did not apply), or the sign-in or the
 *   secret again (Connect again);
 * - any asking widget idle or failed → superseded or expired, and a pending one left past its expiry → expired.
 */
export const CONNECT_TRANSITIONS: ReadonlyArray<readonly [ConnectPosition, ConnectPosition]> = Object.freeze([
  [pos("choice", "idle"), pos("choice", "pending")],
  [pos("choice", "pending"), pos("choice", "idle")],
  [pos("choice", "pending"), pos("waiting_admin", "idle")],
  [pos("choice", "pending"), pos("turn_on", "idle")],
  [pos("waiting_admin", "idle"), pos("waiting_admin", "cancelled")],
  [pos("waiting_admin", "idle"), pos("sign_in", "idle")],
  [pos("turn_on", "idle"), pos("sign_in", "idle")],
  [pos("choice", "pending"), pos("sign_in", "idle")],
  [pos("choice", "pending"), pos("secret", "idle")],
  [pos("choice", "pending"), pos("confirm", "idle")],
  [pos("choice", "pending"), pos("sign_in", "pending")],
  [pos("choice", "pending"), pos("receipt", "done")],
  [pos("choice", "pending"), pos("choice", "failed")],
  [pos("choice", "pending"), pos("choice", "cancelled")],
  // 07.41-22 (R-06, UI-SPEC W1): an account choice is decided on the card itself, which stays the choice, done.
  [pos("choice", "pending"), pos("choice", "done")],
  [pos("choice", "failed"), pos("choice", "pending")],
  ...(["sign_in", "secret"] as const).flatMap((w) => [
    [pos(w, "idle"), pos(w, "pending")] as const,
    [pos(w, "failed"), pos(w, "pending")] as const,
    [pos(w, "pending"), pos("receipt", "done")] as const,
    [pos(w, "pending"), pos(w, "failed")] as const,
  ]),
  [pos("confirm", "idle"), pos("confirm", "pending")],
  [pos("confirm", "pending"), pos("receipt", "done")],
  [pos("confirm", "pending"), pos("confirm", "cancelled")],
  [pos("confirm", "pending"), pos("confirm", "failed")],
  [pos("receipt", "done"), pos("receipt", "pending")],
  [pos("receipt", "pending"), pos("receipt", "done")],
  [pos("receipt", "pending"), pos("sign_in", "idle")],
  [pos("receipt", "pending"), pos("secret", "idle")],
  [pos("receipt", "pending"), pos("waiting_admin", "idle")],
  [pos("receipt", "pending"), pos("turn_on", "idle")],
  ...ASKING_WIDGETS.flatMap((w) => [
    [pos(w, "idle"), pos(w, "superseded")] as const,
    [pos(w, "idle"), pos(w, "expired")] as const,
    [pos(w, "failed"), pos(w, "superseded")] as const,
    [pos(w, "failed"), pos(w, "expired")] as const,
    [pos(w, "pending"), pos(w, "expired")] as const,
  ]),
]);

const moveKey = (from: ConnectPosition, to: ConnectPosition) =>
  `${from.widget}:${from.state}>${to.widget}:${to.state}`;
const ALLOWED_MOVES: ReadonlySet<string> = new Set(
  CONNECT_TRANSITIONS.map(([from, to]) => moveKey(from, to)),
);

/** True when the table lists the move. */
export function canConnectTransition(from: ConnectPosition, to: ConnectPosition): boolean {
  return ALLOWED_MOVES.has(moveKey(from, to));
}

/** Throws `invalid_transition` (409) for any move the table does not list. */
export function assertConnectTransition(from: ConnectPosition, to: ConnectPosition): void {
  if (!canConnectTransition(from, to)) throw conflict("This card can't do that now", "invalid_transition");
}

/**
 * Moves `row` to `to` (plus `set`), checked against the table, optimistically on the row's `updated_at`. A row whose
 * card already expired (`expires_at` passed) may only become expired or superseded (`card_expired`, 409). Null = the
 * row changed meanwhile, or is not the caller's.
 */
export async function transition<R extends AnyConnectRequestRow>(
  tx: Tx,
  row: R,
  to: ConnectPosition,
  set: Omit<ConnectRequestChange, "widget" | "state"> = {},
  now = Date.now(),
): Promise<R | null> {
  assertConnectTransition({ widget: row.widget, state: row.state }, to);
  const lapsed = row.expiresAt !== null && new Date(row.expiresAt).getTime() <= now;
  if (lapsed && to.state !== "expired" && to.state !== "superseded")
    throw conflict("This card expired", "card_expired");
  return transitionConnectRequest<R>(tx, {
    requestId: row.id,
    expectedUpdatedAt: row.updatedAt,
    set: { ...set, widget: to.widget, state: to.state },
  });
}

// ---------------------------------------------------------------- expiry (UI-SPEC expiry table)

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** How long each widget's card waits for its asker; a receipt does not expire. */
export const CONNECT_EXPIRY_MS: Readonly<Record<ConnectWidget, number | null>> = Object.freeze({
  choice: 24 * HOUR,
  sign_in: 24 * HOUR,
  waiting_admin: 14 * 24 * HOUR,
  turn_on: 14 * 24 * HOUR,
  secret: 24 * HOUR,
  confirm: 30 * MINUTE,
  receipt: null,
});

/**
 * 07.41 review ME-02: a sign-in still pending once its flow record lapsed (`CONNECT_SIGN_IN_WAIT_MS` after the tap moved
 * it to pending, `since`) was abandoned at the vendor: no callback can complete it any more. Its card reads "You didn't
 * finish signing in" with Try again (`connect-view.ts`), and the next tap fails it as `vendor_cancel` and starts afresh
 * (`signInFromCard`). A card past its own expiry is expired instead.
 */
export function signInAbandoned(
  p: { widget: ConnectWidget; state: ConnectState; expiresAt: string | null },
  since: string | Date | null,
  now = Date.now(),
): boolean {
  if (p.widget !== "sign_in" || p.state !== "pending" || since === null) return false;
  if (p.expiresAt !== null && new Date(p.expiresAt).getTime() <= now) return false;
  return new Date(since).getTime() + CONNECT_SIGN_IN_WAIT_MS <= now;
}

/** The Undo window after a change is done. */
export const CONNECT_UNDO_MS = 24 * HOUR;

/** The widget's expiry duration (ms), or null for a receipt. */
export function expiryFor(widget: ConnectWidget): number | null {
  return CONNECT_EXPIRY_MS[widget];
}

/** When a card of `widget` posted (or moved) at `now` expires, as an ISO time; null for a receipt. */
export function expiresAtFor(widget: ConnectWidget, now = Date.now()): string | null {
  const ms = expiryFor(widget);
  return ms === null ? null : new Date(now + ms).toISOString();
}

/** Until when a change done at `doneAt` (a date, epoch ms or a database time) can be undone: 24 hours later. */
export function undoUntil(doneAt: Date | number | string): string {
  const at =
    doneAt instanceof Date
      ? doneAt.getTime()
      : typeof doneAt === "number"
        ? doneAt
        : new Date(doneAt).getTime();
  if (!Number.isFinite(at)) throw new Error("undoUntil without a valid time");
  return new Date(at + CONNECT_UNDO_MS).toISOString();
}

// ---------------------------------------------------------------- options (T-07.41-06-03)

/** One option as the request keeps it: the viewer's option plus the server-held value. */
export interface ConnectStoredOption {
  id: string;
  label: string;
  detail: string | null;
  value: unknown;
}

/**
 * Mints the stored options of a choice: one opaque id per option (16 random bytes, base64url), the value kept on the
 * server only. At most `CONNECT_LIMITS.storedOptionsMax`; a label is 1–120 characters, a detail at most
 * `CONNECT_LIMITS.optionDetailMax` (a whole host is never cut to fit).
 */
export function optionsFor(
  values: ReadonlyArray<{ label: string; detail?: string | null; value: unknown }>,
): ConnectStoredOption[] {
  if (values.length > CONNECT_LIMITS.storedOptionsMax) throw new Error("too many connect options");
  return values.map((v) => {
    if (v.label.length < 1 || v.label.length > 120) throw new Error("connect option label length");
    const detail = v.detail ?? null;
    if (detail !== null && (detail.length < 1 || detail.length > CONNECT_LIMITS.optionDetailMax))
      throw new Error("connect option detail length");
    return { id: randomToken(16), label: v.label, detail, value: v.value };
  });
}

/** The option as a viewer sees it: never its value. */
export function optionView(option: Pick<ConnectStoredOption, "id" | "label" | "detail">): ConnectOption {
  return { id: option.id, label: option.label, detail: option.detail };
}

/** The stored option with this opaque id; null for an unknown or malformed id. */
export function optionById(
  options: ReadonlyArray<ConnectStoredOption>,
  id: string,
): ConnectStoredOption | null {
  if (!ConnectOptionId.safeParse(id).success) return null;
  return options.find((o) => o.id === id) ?? null;
}

// ---------------------------------------------------------------- supersede

/** A service name or label as compared for supersede: trimmed, NFKC, case-folded. */
export function connectKeyOf(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKC").trim().toLowerCase();
}

/**
 * A newer request replaces the asker's open cards for the same service and label (UI-SPEC "superseded"): every request
 * of the transaction's user, other than `newRequestId`, still idle or failed, whose normalised service and label match,
 * becomes `superseded` with `superseded_by = newRequestId`. Another person's rows are never touched (owner RLS and the
 * asker filter), nor a pending, done or closed one. Answers the rows it moved; the caller updates their cards
 * (`updateConnectCard`).
 *
 * 07.42-14 (ADR-0117 §6): a chat card never replaces a session's card nor the other way round. With `workSessionId`
 * only that session's requests match, without it only chat requests.
 */
export async function supersede(
  tx: Tx,
  p: {
    askerId: string;
    service: string;
    label: string | null;
    newRequestId: string;
    /** 07.41-15: only the asker's cards in this conversation (asking again here replaces the card here). */
    conversationId?: string;
    workSessionId?: string;
  },
): Promise<AnyConnectRequestRow[]> {
  const { userId } = tenantOf(tx);
  if (!userId || userId !== p.askerId) return [];
  const service = connectKeyOf(p.service);
  const label = connectKeyOf(p.label);
  const open = await tx
    .select({ id: connectRequests.id, widget: connectRequests.widget, state: connectRequests.state })
    .from(connectRequests)
    .where(
      and(
        eq(connectRequests.askerUserId, userId),
        ne(connectRequests.id, p.newRequestId),
        ...(p.conversationId ? [eq(connectRequests.conversationId, p.conversationId)] : []),
        p.workSessionId
          ? eq(connectRequests.workSessionId, p.workSessionId)
          : isNull(connectRequests.workSessionId),
        or(
          inArray(connectRequests.state, ["idle", "failed"]),
          and(
            eq(connectRequests.state, "done"),
            eq(connectRequests.widget, "choice"),
            eq(connectRequests.outcome, "has_api"),
          ),
        ),
        inArray(connectRequests.widget, [...ASKING_WIDGETS]),
        sql`lower(btrim(normalize(${connectRequests.service}, NFKC))) = ${service}`,
        sql`lower(btrim(normalize(coalesce(${connectRequests.label}, ''), NFKC))) = ${label}`,
      ),
    )
    .for("update");
  if (open.length === 0) return [];
  const moved = await tx
    .update(connectRequests)
    .set({ state: "superseded", supersededBy: p.newRequestId, updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(connectRequests.askerUserId, userId),
        inArray(
          connectRequests.id,
          open.map((r) => r.id),
        ),
        or(
          inArray(connectRequests.state, ["idle", "failed"]),
          and(
            eq(connectRequests.state, "done"),
            eq(connectRequests.widget, "choice"),
            eq(connectRequests.outcome, "has_api"),
          ),
        ),
      ),
    )
    .returning();
  return moved.map(typed);
}

/** A completed audience choice can still await its first API draft. */
export function canStageApiDraft(row: ConnectRequestRow) {
  return (
    row.state === "idle" ||
    row.state === "failed" ||
    (row.widget === "choice" && row.state === "done" && row.outcome === "has_api")
  );
}
