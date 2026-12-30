import {
  type AgentCardField,
  type AgentCardStatus,
  type AgentChannelComputerResponse,
  COMPUTER_CARD_STATES,
  COMPUTER_COPY,
  COMPUTER_LIMITS,
  ComputerCardAction,
  ComputerCardAnswer,
  type ComputerCardState,
  ComputerCardView,
  ComputerNeed,
  type ConnectLanguage,
  connectLanguage,
  Id,
  WorkProjectCreationError,
} from "@ocw/contracts";
import {
  agentOnboarding,
  agents,
  agentTurns,
  devices,
  messageCards,
  messages,
  projects,
  type Tx,
  tenantOf,
  workProjectCreations,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { listOwnComputers } from "../bot-capabilities";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import { orgResource, type PermissionService } from "../organization";
import type { ComputerService } from "../work-session";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";
import { postConnectorTurnCard } from "./connect-card";
import type { TurnMarks } from "./connect-marks";

/**
 * ADR-0185: the platform-owned `computer` card. The API alone posts it, for the owner of a personal agent, in their
 * private chat; it moves by itself: connect → folder → adding → done. Pairing and choosing are the person's own
 * gestures; the agent only asks for the card and hears the result as its next turn. The stored payload is one header
 * field of ids and states: never a path, a folder reference, a pairing code or a name. Audits carry ids only.
 */

const HEADER_LABEL = "computer";
const Header = z.strictObject({
  v: z.literal(1),
  ownerId: Id,
  need: ComputerNeed,
  state: z.enum(COMPUTER_CARD_STATES),
  lang: z.enum(["es", "en"]),
  deviceId: Id.nullable(),
  creationId: Id.nullable(),
  projectId: Id.nullable(),
  /** The turn that asked: its marks, as they stand when the agent goes on, start the next turn. */
  turnId: Id,
});
type Header = z.infer<typeof Header>;
type StoredCard = Pick<typeof messageCards.$inferSelect, "messageId" | "fields" | "createdAt" | "agentId">;

const OPEN = new Set<ComputerCardState>(["connect", "folder", "adding"]);
const STATUS: Record<ComputerCardState, AgentCardStatus> = {
  connect: "pending",
  folder: "pending",
  adding: "running",
  done: "succeeded",
  declined: "cancelled",
  replaced: "cancelled",
};

const summaryOf = (lang: ConnectLanguage, need: ComputerNeed) => COMPUTER_COPY[lang][`summary.${need}`];
const fieldsOf = (h: Header): AgentCardField[] => [
  { label: HEADER_LABEL, value: JSON.stringify(Header.parse(h)) },
];

/** The stored header, or null for anything that is not exactly one valid header field. */
export function computerCardHeader(fields: ReadonlyArray<{ label: string; value: string }>): Header | null {
  if (fields.length !== 1 || fields[0]?.label !== HEADER_LABEL) return null;
  try {
    return Header.safeParse(JSON.parse(fields[0].value)).data ?? null;
  } catch {
    return null;
  }
}

async function languageOf(tx: Tx, turn: AgentTurnRow): Promise<ConnectLanguage> {
  const [row] = await tx
    .select({ locale: agentOnboarding.locale })
    .from(agentOnboarding)
    .where(and(eq(agentOnboarding.agentId, turn.agentId), eq(agentOnboarding.ownerUserId, turn.userId)))
    .limit(1);
  return connectLanguage(row?.locale ?? null);
}

/** The owner's waiting cards the transaction can read, newest first; locked. */
async function openCards(tx: Tx, ownerId: string, conversationId?: string) {
  const rows = await tx
    .select({
      messageId: messageCards.messageId,
      fields: messageCards.fields,
      createdAt: messageCards.createdAt,
      agentId: messageCards.agentId,
    })
    .from(messageCards)
    .innerJoin(messages, eq(messages.id, messageCards.messageId))
    // Only their own agent posts one: nobody else's waiting cards are read or locked.
    .innerJoin(agents, eq(agents.id, messageCards.agentId))
    .where(
      and(
        eq(messageCards.organizationId, tenantOf(tx).organizationId),
        eq(agents.ownerUserId, ownerId),
        eq(messageCards.kind, "computer"),
        inArray(messageCards.status, ["pending", "running"]),
        eq(messageCards.platformOwned, true),
        isNull(messages.deletedAt),
        ...(conversationId ? [eq(messageCards.conversationId, conversationId)] : []),
      ),
    )
    .orderBy(desc(messageCards.createdAt))
    .for("update", { of: messageCards });
  return rows.flatMap((card) => {
    const header = computerCardHeader(card.fields);
    return header?.ownerId === ownerId && OPEN.has(header.state) ? [{ card, header }] : [];
  });
}

async function save(tx: Tx, core: Core, messageId: string, header: Header): Promise<void> {
  await updatePlatformCardNotified(tx, core, {
    messageId,
    status: STATUS[header.state],
    statusLabel: COMPUTER_COPY[header.lang][`pill.${header.state}`],
    fields: fieldsOf(header),
  });
}

/** Why a chosen folder was not added, once the device or the clock said so; null while it is not settled as failed. */
async function failureOf(tx: Tx, creationId: string | null): Promise<WorkProjectCreationError | null> {
  if (!creationId) return null;
  const [row] = await tx
    .select({ state: workProjectCreations.state, error: workProjectCreations.errorCode })
    .from(workProjectCreations)
    .where(eq(workProjectCreations.id, creationId))
    .limit(1);
  // A creation its retention removed never finishes either: the person may choose again.
  if (row && row.state !== "failed") return null;
  return WorkProjectCreationError.safeParse(row?.error).data ?? "create_failed";
}

/** The project of a chosen folder that was added although the card never heard it; null otherwise. */
async function addedProjectOf(tx: Tx, creationId: string | null): Promise<string | null> {
  if (!creationId) return null;
  const [row] = await tx
    .select({ projectId: workProjectCreations.projectId })
    .from(workProjectCreations)
    .where(and(eq(workProjectCreations.id, creationId), eq(workProjectCreations.state, "done")))
    .limit(1);
  return row?.projectId ?? null;
}

/** The marks of the turn that asked, as they stand now. A turn nobody can read any more counts as marked. */
async function marksOf(tx: Tx, turnId: string): Promise<TurnMarks> {
  const [row] = await tx
    .select({
      tainted: agentTurns.tainted,
      memberData: agentTurns.memberData,
      sessionOutputRead: agentTurns.sessionOutputRead,
    })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, turnId))
    .limit(1);
  return row ?? { tainted: true, memberData: false, sessionOutputRead: false };
}

/** The agent goes on with what was asked, as the owner's next turn, with every mark of the turn that asked. */
async function resume(tx: Tx, core: Core, card: StoredCard, header: Header): Promise<void> {
  if (!header.deviceId) return;
  const [device] = await tx
    .select({ name: devices.name })
    .from(devices)
    .where(eq(devices.id, header.deviceId))
    .limit(1);
  const [project] = header.projectId
    ? await tx
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .where(eq(projects.id, header.projectId))
        .limit(1)
    : [];
  if (!device || (header.need === "folder" && !project)) return;
  const marks = await marksOf(tx, header.turnId);
  await core.chatAgent.emitCardAction(
    tx,
    {
      messageId: card.messageId,
      outcome: "approved",
      actorUserId: header.ownerId,
      turnUserId: header.ownerId,
      computer: {
        deviceId: header.deviceId,
        deviceName: nameOf(device.name),
        project: project ? { id: project.id, name: project.name.slice(0, 200) } : null,
      },
      ...marks,
    },
    tenantOf(tx).afterCommit,
  );
}

const nameOf = (name: string) => name.trim().slice(0, 120) || "Computer";

async function audit(
  tx: Tx,
  core: Core,
  card: Pick<StoredCard, "messageId" | "agentId">,
  header: Header,
  action: string,
  actorKind: "user" | "agent" | "device",
): Promise<void> {
  await core.audit.record(tx, {
    action,
    resourceType: "message",
    resourceId: card.messageId,
    actorKind,
    actorId: actorKind === "agent" ? card.agentId : actorKind === "user" ? header.ownerId : header.deviceId,
    userId: header.ownerId,
    agentId: card.agentId,
    ...(header.deviceId ? { deviceId: header.deviceId } : {}),
    metadata: {
      messageId: card.messageId,
      need: header.need,
      state: header.state,
      ...(header.creationId ? { creationId: header.creationId } : {}),
      ...(header.projectId ? { projectId: header.projectId } : {}),
    },
  });
}

/** `deviceId` is connected: the card asks for the folder, or is done and the agent goes on. */
async function connected(
  tx: Tx,
  core: Core,
  card: StoredCard,
  header: Header,
  deviceId: string,
  by: "user" | "device",
): Promise<ComputerCardState> {
  const next: Header = { ...header, deviceId, state: header.need === "folder" ? "folder" : "done" };
  await save(tx, core, card.messageId, next);
  if (next.state === "done") {
    await audit(tx, core, card, next, "agent.computer_card_done", by);
    // A computer that comes back days later closes the card; it never starts yesterday's work by itself.
    if (by === "user" || Date.now() - Date.parse(card.createdAt) < COMPUTER_LIMITS.wakeMs)
      await resume(tx, core, card, next);
  }
  return next.state;
}

/** One of `ownerId`'s computers connected: their cards that waited for it move on. */
async function onConnected(
  core: Core,
  device: { organizationId: string; ownerUserId: string; deviceId: string },
) {
  const { organizationId, ownerUserId: userId, deviceId } = device;
  await core.db.withTenant({ organizationId, userId }, async (tx) => {
    const waiting = (await openCards(tx, userId)).filter(
      ({ header }) => header.state === "connect" && (header.deviceId ?? deviceId) === deviceId,
    );
    if (waiting.length === 0) return;
    const [own] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.ownerUserId, userId),
          eq(devices.status, "online"),
          isNull(devices.revokedAt),
        ),
      )
      .limit(1);
    if (!own) return;
    for (const { card, header } of waiting) await connected(tx, core, card, header, deviceId, "device");
  });
}

/**
 * What the agent needs of the owner's computers, for a claimed call of `turn` in the owner's transaction: the ones that
 * are connected, or the one open card of this chat where the owner connects one or chooses a folder. Asking again in a
 * later turn replaces a card still waiting; a folder already being added keeps its card.
 */
export async function offerComputerCard(
  tx: Tx,
  deps: { core: Core; perms: PermissionService },
  turn: AgentTurnRow,
  input: { need: ComputerNeed; deviceId?: string | undefined },
): Promise<AgentChannelComputerResponse | null> {
  const { core, perms } = deps;
  const own = await listOwnComputers(tx, turn.userId);
  const candidates = input.deviceId ? own.filter((c) => c.id === input.deviceId) : own;
  if (input.deviceId && candidates.length === 0) return { status: "refused", code: "device_not_found" };
  const ready = candidates.filter((c) => c.connected);
  if (input.need === "computer" && ready.length > 0)
    return { status: "connected", computers: ready.slice(0, COMPUTER_LIMITS.perTurn) };
  if (
    own.length === 0 &&
    !(await perms.decide(tx, { kind: "user", userId: turn.userId }, "device.pair", orgResource())).allowed
  )
    return { status: "refused", code: "pair_not_allowed" };

  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`computer-card:${turn.conversationId}`}, 0))`,
  );
  const wanted = {
    need: input.need,
    state: ready.length > 0 ? ("folder" as const) : ("connect" as const),
    deviceId: input.deviceId ?? null,
  };
  for (const { card, header } of await openCards(tx, turn.userId, turn.conversationId)) {
    if (header.state === "adding") {
      const projectId = await addedProjectOf(tx, header.creationId);
      if (projectId) {
        await save(tx, core, card.messageId, { ...header, state: "done", projectId });
        continue;
      }
      if (!(await failureOf(tx, header.creationId)))
        return { status: "waiting", step: "adding", messageId: card.messageId };
    }
    if (header.turnId === turn.eventId) {
      await save(tx, core, card.messageId, { ...header, ...wanted, creationId: null });
      return { status: "waiting", step: wanted.state, messageId: card.messageId };
    }
    await save(tx, core, card.messageId, { ...header, state: "replaced" });
  }

  const lang = await languageOf(tx, turn);
  const header: Header = {
    v: 1,
    ownerId: turn.userId,
    ...wanted,
    lang,
    creationId: null,
    projectId: null,
    turnId: turn.eventId,
  };
  const summary = summaryOf(lang, input.need);
  // One card per turn that is not open any more: the lock and the open card above already keep a retry to one.
  const [sent] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.conversationId, turn.conversationId), eq(messages.turnEventId, turn.eventId)));
  const idempotencyKey = `computer:${turn.eventId}:${sent?.n ?? 0}`;
  const posted = await postConnectorTurnCard(
    core,
    turn.organizationId,
    turn,
    {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      threadRootId: turn.messageId,
      body: summary,
      idempotencyKey,
      inReplyToMessageId: turn.messageId,
      onBehalfOfUserId: turn.userId,
      cardPlatformOwned: true,
      card: {
        kind: "computer",
        title: summary,
        summary,
        status: STATUS[header.state],
        statusLabel: COMPUTER_COPY[lang][`pill.${header.state}`],
        fields: fieldsOf(header),
        actions: [],
      },
      origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
    },
    undefined,
    tx,
  );
  if (!posted) return null;
  const [row] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, turn.conversationId),
        eq(messages.authorId, turn.agentId),
        eq(messages.clientMessageId, `card:${idempotencyKey}`),
      ),
    )
    .limit(1);
  if (!row) return null;
  await audit(
    tx,
    core,
    { messageId: row.id, agentId: turn.agentId },
    header,
    "agent.computer_card_posted",
    "agent",
  );
  return { status: "waiting", step: wanted.state, messageId: row.id };
}

/** The views for `viewerId`: only the card's owner gets one, its names and its folder's outcome read live. */
async function viewsOf(tx: Tx, messageIds: string[], viewerId: string) {
  const out = new Map<string, ComputerCardView>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({ messageId: messageCards.messageId, fields: messageCards.fields })
    .from(messageCards)
    .where(
      and(
        inArray(messageCards.messageId, messageIds),
        eq(messageCards.kind, "computer"),
        eq(messageCards.platformOwned, true),
      ),
    );
  const mine: { messageId: string; header: Header }[] = [];
  for (const r of rows) {
    const header = computerCardHeader(r.fields);
    if (header?.ownerId !== viewerId) continue;
    const projectId = header.state === "adding" ? await addedProjectOf(tx, header.creationId) : null;
    mine.push({
      messageId: r.messageId,
      header: projectId ? { ...header, state: "done", projectId } : header,
    });
  }
  if (mine.length === 0) return out;
  const ids = <K extends "deviceId" | "creationId" | "projectId">(key: K) =>
    [...new Set(mine.flatMap(({ header }) => header[key] ?? []))] as string[];
  const [deviceIds, creationIds, projectIds] = [ids("deviceId"), ids("creationId"), ids("projectId")];
  const deviceNames = new Map(
    deviceIds.length
      ? (
          await tx
            .select({ id: devices.id, name: devices.name })
            .from(devices)
            .where(and(inArray(devices.id, deviceIds), eq(devices.ownerUserId, viewerId)))
        ).map((d) => [d.id, nameOf(d.name)])
      : [],
  );
  const creationNames = new Map(
    creationIds.length
      ? (
          await tx
            .select({ id: workProjectCreations.id, name: workProjectCreations.name })
            .from(workProjectCreations)
            .where(inArray(workProjectCreations.id, creationIds))
        ).map((c) => [c.id, c.name])
      : [],
  );
  const projectNames = new Map(
    projectIds.length
      ? (
          await tx
            .select({ id: projects.id, name: projects.name })
            .from(projects)
            .where(inArray(projects.id, projectIds))
        ).map((p) => [p.id, p.name])
      : [],
  );
  for (const { messageId, header: h } of mine) {
    const error =
      h.creationId && (h.state === "adding" || h.state === "folder")
        ? await failureOf(tx, h.creationId)
        : null;
    const name =
      (h.projectId && projectNames.get(h.projectId)) || (h.creationId && creationNames.get(h.creationId));
    const view = ComputerCardView.safeParse({
      // A folder that could not be added is chosen again on the same card.
      state: error ? "folder" : h.state,
      need: h.need,
      language: h.lang,
      deviceId: h.deviceId,
      deviceName: (h.deviceId && deviceNames.get(h.deviceId)) || null,
      creationId: h.state === "adding" && !error ? h.creationId : null,
      projectName: name ? name.slice(0, 200) : null,
      error,
    });
    if (view.success) out.set(messageId, view.data);
  }
  return out;
}

/** The card's view, and the two things it waits for: a computer that connects and a folder the device added. */
export function registerComputerCard(core: Core, computers: ComputerService | null): void {
  core.chatAgent.registerCardView("computer", { viewsOf });
  computers?.onConnected((device) => onConnected(core, device));
  computers?.onFolderAdded(async (tx, p) => {
    const [card] = await tx
      .select()
      .from(messageCards)
      .where(eq(messageCards.messageId, p.cardMessageId))
      .limit(1)
      .for("update");
    const header = card?.kind === "computer" && card.platformOwned ? computerCardHeader(card.fields) : null;
    if (!card || header?.state !== "adding" || header.creationId !== p.creationId) return;
    if (header.ownerId !== p.userId) return;
    const next: Header = { ...header, state: "done", deviceId: p.deviceId, projectId: p.projectId };
    await save(tx, core, card.messageId, next);
    await audit(tx, core, card, next, "agent.computer_card_done", "device");
    await resume(tx, core, card, next);
  });
  // The folder is chosen again on the same card. Every open page hears it: nobody waits in "Adding".
  computers?.onFolderFailed(async (tx, p) => {
    const [card] = await tx
      .select()
      .from(messageCards)
      .where(eq(messageCards.messageId, p.cardMessageId))
      .limit(1)
      .for("update");
    const header = card?.kind === "computer" && card.platformOwned ? computerCardHeader(card.fields) : null;
    if (!card || header?.state !== "adding" || header.creationId !== p.creationId) return;
    await save(tx, core, card.messageId, { ...header, state: "folder" });
  });
}

const CARD_NOT_FOUND = "Card not found";

/**
 * `POST /api/v1/cards/:messageId/computer`: the owner's gestures on their own card. A card the caller cannot read, of
 * another organization, of another kind or of somebody else = 404; a gesture its state does not offer = 409. Adding a
 * folder is the person's own personal project (ADR-0128), with every check of that path.
 */
export function registerComputerCardRoutes(app: App, core: Core, computers: ComputerService | null): void {
  const access = createConversationAccess(core);
  app.register(
    async (raw) => {
      const scope = raw as unknown as App;
      scope.post(
        "/cards/:messageId/computer",
        {
          config: {
            authz: "user" as const,
            rateLimit: {
              max: 30,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `computer-card:${r.auth?.userId ?? r.ip}`,
            },
          },
          onRequest: core.identity.requireUser,
          schema: {
            tags: ["chat"],
            params: z.object({ messageId: Id }),
            body: ComputerCardAction,
            response: { 200: ComputerCardAnswer },
          },
        },
        async (req) => {
          const actor = authOf(req);
          const { userId } = actor;
          return core.db.withTenant(tenant(req), async (tx) => {
            const [card] = await tx
              .select()
              .from(messageCards)
              .where(eq(messageCards.messageId, req.params.messageId))
              .limit(1)
              .for("update");
            if (card?.kind !== "computer" || !card.platformOwned)
              throw notFound(CARD_NOT_FOUND, "card_not_found");
            try {
              await access.readable(req, tx, card.conversationId, {
                kinds: BOT_TURN_KINDS,
                notFoundMessage: CARD_NOT_FOUND,
              });
            } catch (err) {
              if (err instanceof HttpError && err.statusCode === 404)
                throw notFound(CARD_NOT_FOUND, "card_not_found");
              throw err;
            }
            markDecided(req);
            const header = computerCardHeader(card.fields);
            if (header?.ownerId !== userId) throw notFound(CARD_NOT_FOUND, "card_not_found");
            const failed = header.state === "adding" && (await failureOf(tx, header.creationId)) !== null;
            const state = failed ? "folder" : header.state;
            const refused = () => conflict("This card can't do that now", "card_not_decidable");
            const { body } = req;
            if (body.action === "decline") {
              if (state !== "connect" && state !== "folder") throw refused();
              const next: Header = { ...header, state: "declined" };
              await save(tx, core, card.messageId, next);
              await audit(tx, core, card, next, "agent.computer_card_declined", "user");
              return { state: next.state };
            }
            const own = (await listOwnComputers(tx, userId)).find((c) => c.id === body.deviceId);
            if (!own) throw notFound("Device not found", "device_not_found");
            if (body.action === "continue") {
              if (state !== "connect") throw refused();
              if (!own.connected) throw conflict("That computer is not connected", "device_offline");
              return { state: await connected(tx, core, card, header, own.id, "user") };
            }
            if (state !== "folder" || !computers) throw refused();
            const creation = await computers.addFolder(tx, actor, {
              deviceId: own.id,
              folder: body.folder,
              name: body.name,
              cardMessageId: card.messageId,
            });
            const next: Header = { ...header, state: "adding", deviceId: own.id, creationId: creation.id };
            await save(tx, core, card.messageId, next);
            await audit(tx, core, card, next, "agent.computer_card_folder_chosen", "user");
            return { state: next.state };
          });
        },
      );
    },
    { prefix: "/api/v1" },
  );
}
