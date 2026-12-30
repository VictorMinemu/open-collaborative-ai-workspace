import {
  CONNECT_LIMITS,
  ConnectChooseAnswer,
  ConnectChooseBody,
  type ConnectLanguage,
  ConnectOptionsAnswer,
  ConnectOptionsQuery,
  type ConnectorAccountAudience,
  type ConnectSignInAnswer,
  connectText,
  Id,
} from "@ocw/contracts";
import { orgMembers, orgUnits, type Tx, tenantOf, unitMemberships } from "@ocw/db";
import { and, asc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { convTopic } from "../chat";
import { createConnectorProposal, decideAccountAudience } from "../connectors";
import { orgResource, type PermissionService, unitResource } from "../organization";
import { wsTopic } from "../work-session";
import { advanceConnect, askAdminOf, type ConnectStep } from "./connect";
import { accountChoiceAllowed, resumeAccountChoice } from "./connect-account-choice";
import { failConnectRequest } from "./connect-complete";
import { loadDecidableRequest, readsSession } from "./connect-origin";
import {
  CONNECT_STATION,
  type ConnectChoiceKind,
  type ConnectTargetOptionValue,
  choiceStopOf,
} from "./connect-pipeline";
import {
  type AnyConnectRequestRow,
  auditTargetOf,
  ConnectStoredCandidate,
  ConnectStoredChoice,
  type ConnectStoredOption,
  expiresAtFor,
  isSessionRequest,
  loadAnyConnectRequest,
  optionById,
  optionsFor,
  optionView,
  serverWideningOf,
  transition,
  transitionConnectRequest,
} from "./connect-requests";
import { resumeUseService } from "./connect-use";
import { updateConnectCard } from "./connect-view";
import { type ConnectionsStep, resumeConnectionsChoice } from "./connections";

/**
 * Phase 07.41-20 (D-02, D-03, R-02, R-03, R-06; CC-11, CC-12): the asker's answers on a choice card, under
 * `/api/v1/connect/:requestId/…`, registered inside `registerConnectUserRoutes`' scope. Like every connect route, each
 * is the asker's alone: the request is loaded as the caller under the owner-only policy of `app.connect_requests`, so
 * anyone else, an admin or another organization gets 404 (T-07.41-20-04).
 *
 * `POST …/choose {actionHash, optionIds}` → `{next: "card"} | {authorizeUrl}`: ONE audited decision
 * (`connector.connect_decided {requestId, widget: "choice", decision: "chosen"}`, ids and codes only), then the
 * pipeline resumes from where the card stopped, with no new message to the bot (it hears the outcome only when the
 * pipeline completes, plan 05's path).
 * 1. As the caller, under the row's lock: an open choice card (expired = marked expired, 409 `card_expired`; already
 *    decided = 409 `card_not_decidable`), the card's own hash (409), and option ids that are the card's own stored
 *    options (400 `unknown_option`; a single choice takes exactly one, T-07.41-20-01). The values are read only from
 *    the stored options, never from the caller. A multi-select's teams or people are decided again now
 *    (`decideAccountAudience` as the caller; a known option no longer allowed = the card fails, 403 `not_allowed`,
 *    T-07.41-20-02). The card moves to pending (one use) and the decision is audited.
 * 2. The resume, by what the option stands for:
 *    - a service, a template value, an audience ("Just me", "Whole company", "Just for me") or an ambiguous name's
 *      candidate: `advanceConnect` (stations re-decided as the asker), and the same card moves on;
 *    - "A team" / "Some people": the same card becomes a searchable multi-select of the units or people the asker may
 *      give it to (opaque ids, `commit: "sign_in"`);
 *    - a multi-select's teams or people: `advanceConnect` with that audience; when its card is the sign-in, the sign-in
 *      starts in the same call (`signIn`, the sign-in tap's own decision) and the answer is `{authorizeUrl}` (R-03),
 *      but only when that sign-in card has nothing the choice card did not state (security review): a server widening
 *      (`serverWideningOf`, "This opens X to the whole company") or a public-list host (`candidate.unreviewed`, "host ·
 *      publisher · not reviewed") answers `{next: "card"}`, and the asker taps the sign-in card with its own hash;
 *    - "Ask an admin": the kept member proposal (`createConnectorProposal` as the caller, with the request's chat and
 *      agent); the card becomes the "I asked your admins" receipt, or the fixed failed line when it is refused;
 *    - an `ocw_connections` account or name: `resumeConnectionsChoice`, and the same card becomes the confirmation;
 *    - ADR-0182: "Turn on here" / "Allow in personal assistants" (`resumeUseService`): the service starts working in
 *      this assistant and the bot goes on by itself, or the same card becomes the person's own sign-in;
 *    - 07.41-22 (R-06): a mailbox on an account-choice card (`resumeAccountChoice`): the account must still be one of the
 *      asker's candidates (else the card fails, 403 `not_allowed`); the card becomes the done choice and the bot's call
 *      runs again. Its audit says `decision: "account_chosen"`.
 *    A resume that ends without a card closes it: nothing to do = cancelled; refused or not offered = failed
 *    (`not_allowed`, and 403 for a refusal of the rights); an error = failed `service_down` (Try again).
 *
 * `GET …/options?q=` → `{options, total}`: the multi-select's search, for the asker only (no-store). Each query reads
 * the units (departments and teams) or active members fresh, in the caller's tenant transaction (RLS), restricted to
 * those the asker may give the connection to; at most 8 are answered, by opaque ids stored into the request's options
 * (at most 50 kept, an id stable per unit or person) so they can be chosen (T-07.41-20-03).
 */

const CHOOSE_PER_MINUTE = 30;
const OPTIONS_PER_MINUTE = 60;
/** The most units or people one search reads before answering its page (a lead's rights are decided per unit). */
const SEARCH_SCAN_MAX = 200;
const CARD_NOT_FOUND = "Card not found";
const NOT_DECIDABLE = "This card can't do that";
const EXPIRED = "This card expired. Ask again to connect.";
const NOT_ALLOWED = "You can't do this anymore. Ask an admin if you need it.";
const UNKNOWN_OPTION = "That option is not on this card";

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");
const unknownOption = () => badRequest(UNKNOWN_OPTION, "unknown_option");

const lapsed = (row: AnyConnectRequestRow, now = Date.now()): boolean =>
  row.expiresAt !== null && new Date(row.expiresAt).getTime() <= now;

/** The sign-in tap of `registerConnectUserRoutes` (passed in, so the two files do not import each other). */
export type CardSignIn = (
  core: Core,
  req: FastifyRequest,
  perms: PermissionService,
  requestId: string,
  actionHash: string,
) => Promise<ConnectSignInAnswer>;

/** What a tap resumes, classified from the card and the stored values of its options. */
type Classified =
  | { kind: "resume"; choice: Extract<ConnectChoiceKind, "service" | "template" | "audience" | "name"> }
  | { kind: "pick_audience"; pick: "teams" | "people" }
  | { kind: "ask_admin" }
  | { kind: "targets"; audience: Extract<ConnectorAccountAudience, { kind: "units" | "people" }> }
  | { kind: "connections" }
  | { kind: "account_choice" }
  | { kind: "use_service" };

const TargetValue = z.strictObject({ kind: z.enum(["unit", "user"]), id: Id });

function classify(
  row: AnyConnectRequestRow,
  choice: ConnectStoredChoice,
  picked: readonly ConnectStoredOption[],
): Classified | null {
  if (row.intent === "connections") return choice.multi ? null : { kind: "connections" };
  if (row.intent === "account_choice") return choice.multi ? null : { kind: "account_choice" };
  if (choice.multi) {
    const want = choice.searchable === "teams" ? "unit" : choice.searchable === "people" ? "user" : null;
    const ids: string[] = [];
    for (const option of picked) {
      const value = TargetValue.safeParse(option.value);
      if (!want || !value.success || value.data.kind !== want) return null;
      ids.push(value.data.id);
    }
    const sorted = [...new Set(ids)].sort();
    return {
      kind: "targets",
      audience: want === "unit" ? { kind: "units", unitIds: sorted } : { kind: "people", userIds: sorted },
    };
  }
  const value = (picked[0]?.value ?? null) as { kind?: unknown; pick?: unknown } | null;
  switch (value?.kind) {
    case "service":
    case "template":
    case "audience":
    case "name":
      return { kind: "resume", choice: value.kind };
    case "pick_audience":
      return choice.question === "who_for" && (value.pick === "teams" || value.pick === "people")
        ? { kind: "pick_audience", pick: value.pick }
        : null;
    case "use_service":
      return choice.question === "use_service" || choice.question === "allow_service"
        ? { kind: "use_service" }
        : null;
    case "ask_admin":
      return choice.question === "over_reach" || choice.question === "registry_off_ask_admin"
        ? { kind: "ask_admin" }
        : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- the units and people the asker may give it to

/** NFKC, lowercase, inner whitespace collapsed (the name side of a search). */
const keySql = (column: SQL | typeof orgUnits.name | typeof orgMembers.displayName) =>
  sql`btrim(regexp_replace(lower(normalize(${column}, NFKC)), '\\s+', ' ', 'g'))`;

/** The query as a LIKE pattern on that key: `%q%`, with LIKE's own characters escaped. */
function patternOf(q: string): string | null {
  const key = q.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  if (key === "") return null;
  return `%${key.replace(/[\\%_]/gu, (c) => `\\${c}`)}%`;
}

const uuidArray = (ids: readonly string[]) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

/** One row of a multi-select before it is stored: its target, the name and what tells it apart. */
interface TargetRow {
  value: ConnectTargetOptionValue;
  label: string;
  detail: string | null;
}

/**
 * The units (departments and teams) or active members matching `q` that the asker may give a connection to, read fresh
 * in the caller's tenant transaction: an admin (`mcp.manage`) any unit and any other active member; a lead the units
 * they lead and those below them, each decided by the resolver (`connector.share`), and no people (07.40: people are
 * an admin's audience); anyone else nothing. Answers the first `limit` (name order) and how many match in all.
 */
async function searchTargets(
  tx: Tx,
  perms: PermissionService,
  p: { asker: string; kind: "teams" | "people"; q: string; limit: number; language: ConnectLanguage },
): Promise<{ rows: TargetRow[]; total: number }> {
  const { organizationId } = tenantOf(tx);
  const user = { kind: "user" as const, userId: p.asker };
  const admin = (await perms.decide(tx, user, "mcp.manage", orgResource())).allowed;
  const pattern = patternOf(p.q);

  if (p.kind === "people") {
    if (!admin) return { rows: [], total: 0 };
    const where = and(
      eq(orgMembers.organizationId, organizationId),
      isNull(orgMembers.deactivatedAt),
      ne(orgMembers.userId, p.asker),
      pattern ? sql`${keySql(orgMembers.displayName)} like ${pattern}` : undefined,
    );
    const [counted] = await tx.select({ n: sql<number>`count(*)::int` }).from(orgMembers).where(where);
    const people = await tx
      .select({ id: orgMembers.userId, name: orgMembers.displayName })
      .from(orgMembers)
      .where(where)
      .orderBy(asc(orgMembers.displayName), asc(orgMembers.userId))
      .limit(p.limit);
    const teams = new Map<string, string>();
    if (people.length > 0) {
      const memberships = await tx
        .select({ userId: unitMemberships.userId, name: orgUnits.name })
        .from(unitMemberships)
        .innerJoin(
          orgUnits,
          and(
            eq(orgUnits.organizationId, unitMemberships.organizationId),
            eq(orgUnits.id, unitMemberships.unitId),
          ),
        )
        .where(
          and(
            eq(unitMemberships.organizationId, organizationId),
            inArray(
              unitMemberships.userId,
              people.map((m) => m.id),
            ),
          ),
        )
        .orderBy(asc(orgUnits.name));
      for (const m of memberships) if (!teams.has(m.userId)) teams.set(m.userId, m.name);
    }
    return {
      rows: people.map((m) => ({
        value: { kind: "user", id: m.id },
        label: m.name.slice(0, 120),
        detail: teams.get(m.id)?.slice(0, 120) ?? null,
      })),
      total: Number(counted?.n ?? 0),
    };
  }

  let led: string[] = [];
  if (!admin) {
    led = (
      await tx
        .select({ unitId: unitMemberships.unitId })
        .from(unitMemberships)
        .where(
          and(
            eq(unitMemberships.organizationId, organizationId),
            eq(unitMemberships.userId, p.asker),
            eq(unitMemberships.role, "lead"),
          ),
        )
    ).map((r) => r.unitId);
    if (led.length === 0) return { rows: [], total: 0 };
  }
  const candidates = await tx
    .select({ id: orgUnits.id, name: orgUnits.name, path: orgUnits.path })
    .from(orgUnits)
    .where(
      and(
        eq(orgUnits.organizationId, organizationId),
        inArray(orgUnits.kind, ["department", "team"]),
        admin ? undefined : sql`${orgUnits.path} && ${uuidArray(led)}`,
        pattern ? sql`${keySql(orgUnits.name)} like ${pattern}` : undefined,
      ),
    )
    .orderBy(asc(orgUnits.name), asc(orgUnits.id))
    .limit(SEARCH_SCAN_MAX);
  const allowed: typeof candidates = [];
  for (const u of candidates) {
    if (admin) allowed.push(u);
    else if (
      (await perms.decide(tx, user, "connector.share", unitResource({ id: u.id, path: u.path }))).allowed
    )
      allowed.push(u);
  }
  const page = allowed.slice(0, p.limit);
  const rows: TargetRow[] = [];
  for (const u of page) {
    // The team's people: its members and those of the teams below it (the audience line's own count).
    const [r] = await tx
      .select({ n: sql<number>`count(distinct ${orgMembers.userId})::int` })
      .from(orgMembers)
      .innerJoin(
        unitMemberships,
        and(
          eq(unitMemberships.organizationId, orgMembers.organizationId),
          eq(unitMemberships.userId, orgMembers.userId),
        ),
      )
      .innerJoin(
        orgUnits,
        and(
          eq(orgUnits.organizationId, unitMemberships.organizationId),
          eq(orgUnits.id, unitMemberships.unitId),
        ),
      )
      .where(and(isNull(orgMembers.deactivatedAt), sql`${orgUnits.path} && ${uuidArray([u.id])}`));
    rows.push({
      value: { kind: "unit", id: u.id },
      label: u.name.slice(0, 120),
      detail: connectText(p.language, "cta_n_people", { n: String(Number(r?.n ?? 0)) }).slice(0, 120),
    });
  }
  return { rows, total: allowed.length };
}

const targetKey = (v: ConnectTargetOptionValue) => `${v.kind}:${v.id}`;

/**
 * Whether a sign-in request's card states something a multi-select's commit did not (security review, 07.41-20): a
 * widening of the server's own audience, or a public-list server's host and namespace. Such a card is shown, not tapped.
 */
function discloses(row: AnyConnectRequestRow): boolean {
  if (serverWideningOf(row.change)) return true;
  const candidate = ConnectStoredCandidate.safeParse(row.candidate ?? {});
  return !candidate.success || candidate.data.unreviewed !== undefined;
}

/**
 * The request's stored options with `rows` merged in: a unit or person already stored keeps its opaque id (so a
 * selection survives a new search), a new one gets a fresh id. Past `storedOptionsMax`, the oldest options not in this
 * answer are dropped first. Answers the merged list and the stored option of each row, in `rows`' order.
 */
function mergeOptions(
  stored: readonly ConnectStoredOption[],
  rows: readonly TargetRow[],
): { options: ConnectStoredOption[]; shown: ConnectStoredOption[] } {
  const byKey = new Map<string, ConnectStoredOption>();
  for (const o of stored) {
    const value = TargetValue.safeParse(o.value);
    if (value.success) byKey.set(targetKey(value.data), o);
  }
  const fresh = rows.filter((r) => !byKey.has(targetKey(r.value)));
  const minted = optionsFor(fresh.map((r) => ({ label: r.label, detail: r.detail, value: r.value })));
  minted.forEach((o, i) => {
    const row = fresh[i];
    if (row) byKey.set(targetKey(row.value), o);
  });
  const shown = rows.map((r) => byKey.get(targetKey(r.value)) as ConnectStoredOption);
  const keep = new Set(shown.map((o) => o.id));
  let options = [...stored, ...minted];
  while (options.length > CONNECT_LIMITS.storedOptionsMax) {
    const drop = options.findIndex((o) => !keep.has(o.id));
    if (drop < 0) break;
    options = [...options.slice(0, drop), ...options.slice(drop + 1)];
  }
  return { options, shown };
}

// ---------------------------------------------------------------- the routes

export function registerConnectChoiceRoutes(
  scope: App,
  core: Core,
  deps: { perms: PermissionService; signIn: CardSignIn },
): void {
  const { perms } = deps;

  /** Closes a pending card whose resume ended without a card, and answers the route (or throws its refusal). */
  async function settle(
    req: FastifyRequest,
    requestId: string,
    step: ConnectStep | ConnectionsStep,
  ): Promise<ConnectChooseAnswer> {
    if (step.kind === "card") return { next: "card" };
    // 07.41 review ME-03: only a refusal about the person's rights reads "not allowed"; every other stop says its own.
    const stop = choiceStopOf(step);
    const rights = stop.state === "failed" && stop.rights;
    await core.db.withTenant(tenant(req), async (tx) => {
      const current = await loadAnyConnectRequest(tx, requestId, { lock: true });
      if (current?.widget !== "choice" || current.state !== "pending") return;
      if (stop.state !== "failed") {
        // Nothing to do (cancelled), or the card moved on meanwhile (back to idle, nothing decided).
        const moved = await transition(
          tx,
          current,
          { widget: "choice", state: stop.state },
          { resultCode: null },
        );
        if (moved) await updateConnectCard(tx, core, moved);
        return;
      }
      await failConnectRequest(tx, core, current, stop.code);
    });
    if (rights) throw forbidden(NOT_ALLOWED, "not_allowed");
    if (step.kind === "refused") throw notDecidable();
    return { next: "card" };
  }

  /** "A team" / "Some people": the same card becomes the searchable multi-select whose commit is the sign-in (R-03). */
  async function toMultiSelect(
    req: FastifyRequest,
    requestId: string,
    pick: "teams" | "people",
  ): Promise<ConnectChooseAnswer> {
    const { userId } = authOf(req);
    await core.db.withTenant(tenant(req), async (tx) => {
      const current = await loadAnyConnectRequest(tx, requestId, { lock: true });
      if (current?.widget !== "choice" || current.state !== "pending") throw notDecidable();
      const found = await searchTargets(tx, perms, {
        asker: userId,
        kind: pick,
        q: "",
        limit: CONNECT_LIMITS.optionsMax,
        language: current.language as ConnectLanguage,
      });
      const options = optionsFor(
        found.rows.map((r) => ({ label: r.label, detail: r.detail, value: r.value })),
      );
      const change: ConnectStoredChoice =
        options.length === 0
          ? {
              kind: "choice",
              question: "nothing_selectable",
              multi: false,
              searchable: null,
              commit: null,
              selectedIds: [],
              total: 0,
            }
          : {
              kind: "choice",
              question: pick === "teams" ? "which_team" : "which_people",
              multi: true,
              searchable: pick,
              commit: "sign_in",
              selectedIds: [],
              total: found.total,
            };
      const moved = await transition(
        tx,
        current,
        { widget: "choice", state: "idle" },
        {
          station: CONNECT_STATION.rights,
          options,
          change: change as unknown as Record<string, unknown>,
          // A new question: a fresh hash, so a tap on the previous one never commits this one.
          actionHash: canonicalHash({
            v: 1,
            requestId,
            choice: change.question,
            options: options.map((o) => o.id),
          }),
          expiresAt: expiresAtFor("choice"),
          resultCode: null,
        },
      );
      if (!moved) throw notDecidable();
      await updateConnectCard(tx, core, moved);
    });
    return { next: "card" };
  }

  /** "Ask an admin": the kept member proposal, as the caller; the card becomes "I asked your admins" or fails. */
  async function askAdmin(req: FastifyRequest, requestId: string): Promise<ConnectChooseAnswer> {
    const { userId } = authOf(req);
    await core.db.withTenant(tenant(req), async (tx) => {
      const current = await loadAnyConnectRequest(tx, requestId, { lock: true });
      if (current?.widget !== "choice" || current.state !== "pending") throw notDecidable();
      const ask = askAdminOf(current);
      const session = isSessionRequest(current) ? current.workSessionId : null;
      const placed = session === null || (await readsSession(tx, perms, session));
      if (!ask || !placed || !(await perms.can(req, tx, "connector.connect"))) {
        await failConnectRequest(tx, core, current, "not_allowed");
        return;
      }
      // Stream lock order (07.5-16): the conversation (or the session) first (the card's update), then the proposal's
      // `user:` streams in ascending order (`createConnectorProposal` locks them).
      await core.realtime.lockStreams(tx, [
        isSessionRequest(current) ? wsTopic(current.workSessionId) : convTopic(current.conversationId),
      ]);
      try {
        await createConnectorProposal(core, tx, {
          proposerUserId: userId,
          url: ask.url,
          note: null,
          source: ask.source,
          ...(ask.registryName ? { registryName: ask.registryName } : {}),
          ...(ask.registryVersion ? { registryVersion: ask.registryVersion } : {}),
          ...(ask.directoryId ? { directoryId: ask.directoryId } : {}),
          // A proposal made in a session names no chat, so its approval has none to answer in.
          ...(isSessionRequest(current)
            ? {}
            : { conversationId: current.conversationId, agentId: current.agentId }),
        });
      } catch (err) {
        // A refusal (already available or proposed, a cap, an address no longer allowed) writes nothing before it
        // throws: the card shows the fixed failed line.
        if (!(err instanceof HttpError)) throw err;
        await failConnectRequest(tx, core, current, "not_allowed");
        return;
      }
      const done = await transition(
        tx,
        current,
        { widget: "receipt", state: "done" },
        {
          station: CONNECT_STATION.resume,
          outcome: "asked_admin",
          audience: null,
          resultCode: null,
          expiresAt: null,
          undoHash: null,
          undoUntil: null,
        },
      );
      if (!done) throw notDecidable();
      await updateConnectCard(tx, core, done);
    });
    return { next: "card" };
  }

  scope.post(
    "/connect/:requestId/choose",
    {
      config: {
        authz: "user" as const,
        rateLimit: {
          max: CHOOSE_PER_MINUTE,
          timeWindow: "1 minute",
          hook: "preHandler" as const,
          keyGenerator: (r: FastifyRequest) => `connect-choose:${r.auth?.userId ?? r.ip}`,
        },
      },
      onRequest: core.identity.requireUser,
      logLevel: "info",
      schema: {
        tags: ["chat"],
        params: z.object({ requestId: Id }),
        body: ConnectChooseBody,
        response: { 200: ConnectChooseAnswer },
      },
    },
    async (req, reply): Promise<ConnectChooseAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { actionHash, optionIds } = req.body;
      const { organizationId, userId } = authOf(req);
      const ctx = { organizationId, userId };

      // 1. The decision, as the caller.
      const decided = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        if (row.widget !== "choice") throw notDecidable();
        if ((row.state === "idle" || row.state === "failed") && lapsed(row)) {
          const expired = await transition(tx, row, { widget: "choice", state: "expired" });
          if (expired) await updateConnectCard(tx, core, expired);
          return { kind: "expired" as const };
        }
        if (row.state !== "idle" && row.state !== "failed") throw notDecidable();
        if (!row.actionHash || row.actionHash !== actionHash) throw notDecidable();
        const detail = ConnectStoredChoice.safeParse(row.change);
        if (!detail.success) throw notDecidable();
        const stored = (row.options ?? []) as ConnectStoredOption[];
        const picked = optionIds.map((id) => optionById(stored, id));
        if (picked.some((o) => o === null)) throw unknownOption();
        if (!detail.data.multi && picked.length !== 1) throw unknownOption();
        const classified = classify(row, detail.data, picked as ConnectStoredOption[]);
        if (!classified) throw unknownOption();

        // The rights at the tap: connecting at all, and a multi-select's teams or people as they stand now.
        let allowed = row.intent !== "connect" || (await perms.can(req, tx, "connector.connect"));
        // 07.41-22: an account choice never widens access: the account must still be one of the asker's candidates.
        if (classified.kind === "account_choice") {
          // Only a bot's call asks which account; the database refuses one on a session's request.
          if (isSessionRequest(row)) throw notDecidable();
          allowed = await accountChoiceAllowed(tx, row, picked[0] as ConnectStoredOption);
        }
        if (allowed && classified.kind === "targets") {
          const rights = await decideAccountAudience(
            tx,
            perms,
            { kind: "user", userId },
            classified.audience,
          );
          allowed = rights.allowed && !row.tainted;
        }
        if (!allowed) {
          await failConnectRequest(tx, core, row, "not_allowed");
          return { kind: "not_allowed" as const };
        }

        // One use: the card moves to pending on the row this tap decided from, and the decision is audited once.
        const pending = await transition(
          tx,
          row,
          { widget: "choice", state: "pending" },
          detail.data.multi
            ? {
                change: { ...detail.data, selectedIds: [...optionIds] } as unknown as Record<string, unknown>,
              }
            : {},
        );
        if (!pending) throw notDecidable();
        await updateConnectCard(tx, core, pending);
        await core.audit.record(tx, {
          action: "connector.connect_decided",
          resourceType: "connect_request",
          resourceId: row.id,
          ...auditTargetOf(row),
          // Ids and codes only: never the option's label, a service, a URL or an audience.
          metadata: {
            requestId: row.id,
            widget: "choice",
            decision: classified.kind === "account_choice" ? "account_chosen" : "chosen",
          },
        });
        return { kind: "chosen" as const, classified };
      });
      if (decided.kind === "expired") throw conflict(EXPIRED, "card_expired");
      if (decided.kind === "not_allowed") throw forbidden(NOT_ALLOWED, "not_allowed");
      const { classified } = decided;

      // 2. The resume. An error leaves the card retryable (Try again), never stuck in pending.
      let step: ConnectStep | ConnectionsStep;
      try {
        switch (classified.kind) {
          case "pick_audience":
            return await toMultiSelect(req, requestId, classified.pick);
          case "ask_admin":
            return await askAdmin(req, requestId);
          case "account_choice": {
            const resumed = await resumeAccountChoice(core, ctx, requestId, optionIds[0] as string);
            if (resumed === "not_allowed") throw forbidden(NOT_ALLOWED, "not_allowed");
            if (resumed === "moved") throw notDecidable();
            return { next: "card" };
          }
          case "use_service": {
            const used = await resumeUseService(core, perms, ctx, requestId, optionIds[0] as string);
            if (used === "not_allowed") throw forbidden(NOT_ALLOWED, "not_allowed");
            if (used === "moved") throw notDecidable();
            if (used === "done") return { next: "card" };
            step = await advanceConnect(core, ctx, requestId, { optionId: optionIds[0] as string });
            break;
          }
          case "connections": {
            const optionId = optionIds[0] as string;
            step = (await resumeConnectionsChoice(core, perms, ctx, requestId, optionId)) ?? {
              kind: "refused",
              code: "not_in_turn",
              serverId: null,
            };
            break;
          }
          case "resume":
            step = await advanceConnect(core, ctx, requestId, {
              optionId: optionIds[0] as string,
            });
            break;
          case "targets":
            step = await advanceConnect(core, ctx, requestId, {
              audience: classified.audience,
            });
            break;
        }
      } catch (err) {
        if (!(err instanceof HttpError)) {
          await core.db
            .withTenant(tenant(req), async (tx) => {
              const current = await loadAnyConnectRequest(tx, requestId, { lock: true });
              if (current?.widget === "choice" && current.state === "pending")
                await failConnectRequest(tx, core, current, "service_down");
            })
            .catch(() => {});
        }
        throw err;
      }

      // R-03: a multi-select's commit is the sign-in itself, in this same call, through the sign-in tap's decision.
      if (
        classified.kind === "targets" &&
        step.kind === "card" &&
        step.widget === "sign_in" &&
        step.requestId === requestId
      ) {
        const signing = await core.db.withTenant(tenant(req), (tx) => loadAnyConnectRequest(tx, requestId));
        if (!signing?.actionHash) throw notDecidable();
        // Security review: a sign-in card that says more than the choice card did (it opens the server wider, or the
        // server is a public-list install shown with its host and "not reviewed") is shown first, never tapped for
        // the asker; the person signs in from that card, with its own hash.
        if (discloses(signing)) return { next: "card" as const };
        return deps.signIn(core, req, perms, requestId, signing.actionHash);
      }
      return settle(req, requestId, step);
    },
  );

  scope.get(
    "/connect/:requestId/options",
    {
      config: {
        authz: "user" as const,
        rateLimit: {
          max: OPTIONS_PER_MINUTE,
          timeWindow: "1 minute",
          hook: "preHandler" as const,
          keyGenerator: (r: FastifyRequest) => `connect-options:${r.auth?.userId ?? r.ip}`,
        },
      },
      onRequest: core.identity.requireUser,
      schema: {
        tags: ["chat"],
        params: z.object({ requestId: Id }),
        querystring: ConnectOptionsQuery,
        response: { 200: ConnectOptionsAnswer },
      },
    },
    async (req, reply): Promise<ConnectOptionsAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { userId } = authOf(req);
      return core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        if (row.widget !== "choice" || row.state !== "idle" || lapsed(row)) throw notDecidable();
        const detail = ConnectStoredChoice.safeParse(row.change);
        if (!detail.success || !detail.data.multi || !detail.data.searchable) throw notDecidable();
        const found = await searchTargets(tx, perms, {
          asker: userId,
          kind: detail.data.searchable,
          q: req.query.q,
          limit: CONNECT_LIMITS.optionsMax,
          language: row.language as ConnectLanguage,
        });
        const merged = mergeOptions((row.options ?? []) as ConnectStoredOption[], found.rows);
        const stored = await transitionConnectRequest(tx, {
          requestId: row.id,
          expectedUpdatedAt: row.updatedAt,
          set: { options: merged.options },
        });
        if (!stored) throw notDecidable();
        return { options: merged.shown.map(optionView), total: found.total };
      });
    },
  );
}
