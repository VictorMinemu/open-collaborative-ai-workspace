import { z } from "zod";
import { Id } from "./common";
import { Permission } from "./permissions";
import { scrubHostPaths } from "./runtime-maintenance";
import { CommandOutput } from "./session-events";

/**
 * Realtime envelope for `GET /ws` (browser, cookie auth) — research Pattern 5.
 * Topics: `conv:<id>` (conversation incl. thread/work-session conversations), `user:<id>` (personal),
 * `org:<id>` (org-wide lists: channels, agents, devices, sessions), `ws:<id>` (work session events),
 * `cell:<orgId>` (OpenClaw cell stream; Agent Channel API only, never authorized for browsers).
 * Server ops: `ev` (durable), `eph` (ephemeral), `subscribed`, `resync`, `err`, `pong`, `presence` (who is
 * here now in a `conv`/`ws` topic: a `full` snapshot right after `subscribed`, then per-connection deltas) and
 * `revoked` (a live subscription lost its access and was dropped by the server).
 */

export const TopicPrefix = z.enum(["conv", "user", "org", "ws", "cell", "map", "app"]);
export type TopicPrefix = z.infer<typeof TopicPrefix>;

const UUID_RE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const Topic = z
  .string()
  .regex(new RegExp(`^(conv|user|org|ws|cell|map|app):${UUID_RE}$`), "invalid topic");
export type Topic = z.infer<typeof Topic>;

export function topic(prefix: TopicPrefix, id: string): Topic {
  return `${prefix}:${id}`;
}

export function parseTopic(t: string): { prefix: TopicPrefix; id: string } | null {
  if (!Topic.safeParse(t).success) return null;
  const idx = t.indexOf(":");
  return { prefix: t.slice(0, idx) as TopicPrefix, id: t.slice(idx + 1) };
}

/**
 * Presence (RT-04, 03-01 D-01/D-03): per conversation, per connection. `conn` is an opaque random id per socket
 * (never a session id); `userId` comes from the verified JWT. `offline` only appears in deltas and removes the
 * connection. Clients aggregate per user (online beats away).
 */
export const PresenceEntryState = z.enum(["online", "away", "offline"]);
export type PresenceEntryState = z.infer<typeof PresenceEntryState>;
/** The client reports only what it is doing in the focused view. The server supplies control and follow. */
export const WorkActivitySignal = z.strictObject({
  state: z.enum(["passive", "viewing_diff", "typing", "away"]),
});
export type WorkActivitySignal = z.infer<typeof WorkActivitySignal>;
export const WorkActivity = z.enum(["controlling", "viewing_diff", "typing", "following"]);
export type WorkActivity = z.infer<typeof WorkActivity>;
export const PresenceEntry = z
  .object({
    conn: z.uuid(),
    userId: z.uuid(),
    state: PresenceEntryState,
    activity: WorkActivity.optional(),
  })
  .refine((e) => !e.activity || e.state === "online");
export type PresenceEntry = z.infer<typeof PresenceEntry>;
/** Topic prefixes that carry presence: conversations (channels, threads) and Work Zone sessions. */
export const PRESENCE_TOPIC_PREFIXES: readonly TopicPrefix[] = ["conv", "ws"];
/** Max entries in one presence frame (snapshots are capped server-side). */
export const PRESENCE_SNAPSHOT_LIMIT = 500;

export function isPresenceTopic(t: string): boolean {
  const parsed = parseTopic(t);
  return !!parsed && PRESENCE_TOPIC_PREFIXES.includes(parsed.prefix);
}

/**
 * The state a client reports for its own connection (RT-04, 03-02 D-04): `away` while its tab is hidden or after
 * AWAY_AFTER_IDLE_MS without input, `online` otherwise. `offline` is never reported: closing the socket is.
 */
export const PresenceState = z.enum(["online", "away"]);
export type PresenceState = z.infer<typeof PresenceState>;
/** A visible tab with no input for this long reports `away`. */
export const AWAY_AFTER_IDLE_MS = 5 * 60_000;
/** Client-side leading + trailing throttle of `presence` frames. */
export const PRESENCE_CLIENT_THROTTLE_MS = 500;

// ---- client → server ----
const StandardClientFrame = z.discriminatedUnion("op", [
  /**
   * `presence: true` = the subscriber is looking at this conversation (RT-04): it joins the topic's presence and
   * receives its presence frames. Background subscriptions (unread watchers) leave it out and never count as
   * "here". Re-sending `sub` with a different flag switches it.
   */
  z
    .object({
      op: z.literal("sub"),
      topic: Topic,
      afterSeq: z.number().int().nonnegative().optional(),
      presence: z.boolean().optional(),
    })
    .refine((f) => !f.presence || !f.topic.startsWith("map:")),
  z.object({ op: z.literal("unsub"), topic: Topic }),
  z.object({ op: z.literal("ping") }),
  /** Client-originated ephemeral signal (e.g. user.typing); the server re-authorizes and relays. */
  z
    .object({ op: z.literal("eph"), topic: Topic, type: z.string().max(64), data: z.unknown() })
    .refine(
      (f) =>
        !f.topic.startsWith("map:") &&
        f.type !== "work_session.terminal" &&
        f.type !== "work_session.activity",
    ),
  /**
   * The sender's own state in every conversation it is present in (RT-04). Carries no user, topic or connection:
   * the server applies it to the sending socket only (unknown fields are stripped).
   */
  z.object({ op: z.literal("presence"), state: PresenceState }),
]);
// Chat retains normal extension stripping. Work activity accepts only a signal
// on one session, with no client-supplied identity or additional fields.
export const ClientFrame = StandardClientFrame.or(
  z.strictObject({
    op: z.literal("eph"),
    topic: Topic.refine((t) => t.startsWith("ws:")),
    type: z.literal("work_session.activity"),
    data: WorkActivitySignal,
  }),
);
export type ClientFrame = z.infer<typeof ClientFrame>;

/**
 * Why a live subscription was revoked (Phase 07.9, D-04, D-13, UI-SPEC R7), so the client can say it in plain words:
 * `visibility` (the session's audience no longer includes the caller, or they left its project), `role` (a role or
 * permission rule change), `device` (the device was revoked or unshared), `module` (a module was turned off). Codes
 * only, never a name.
 */
export const RevokeCause = z.enum(["visibility", "role", "device", "module"]);
export type RevokeCause = z.infer<typeof RevokeCause>;

// ---- server → client ----
export const ServerFrame = z.discriminatedUnion("op", [
  /** Durable event: persisted in stream_events with a per-topic monotonic seq. */
  z.object({
    op: z.literal("ev"),
    topic: z.string(),
    seq: z.number().int().positive(),
    type: z.string(),
    data: z.unknown(),
  }),
  /** Ephemeral event: never persisted, no seq (typing, deltas, presence). */
  z.object({ op: z.literal("eph"), topic: z.string(), type: z.string(), data: z.unknown() }),
  z.object({ op: z.literal("subscribed"), topic: z.string(), lastSeq: z.number().int().nonnegative() }),
  /** Gap too large to replay: refetch the HTTP snapshot then resubscribe with its lastSeq. */
  z.object({ op: z.literal("resync"), topic: z.string() }),
  z.object({
    op: z.literal("err"),
    code: z.string(),
    topic: z.string().optional(),
    message: z.string().optional(),
  }),
  z.object({ op: z.literal("pong") }),
  /** Who is here now: `full` = snapshot sent right after `subscribed`; otherwise a per-connection delta. */
  z
    .object({
      op: z.literal("presence"),
      topic: z.string(),
      full: z.boolean(),
      generation: z.number().int().positive().optional(),
      entries: z.array(PresenceEntry).max(PRESENCE_SNAPSHOT_LIMIT),
    })
    .refine(
      (f) => f.topic.startsWith("ws:") || (f.generation === undefined && f.entries.every((e) => !e.activity)),
    ),
  /**
   * The server dropped this subscription because access to the topic was lost (RT-01, 03-04 D-05): the resolver
   * re-decided it after a membership or permission change. The client forgets the topic and does not resubscribe.
   * `reason` stays `forbidden`; Phase 07.9 adds the optional `cause` code (never a name).
   */
  z.object({
    op: z.literal("revoked"),
    topic: z.string(),
    reason: z.enum(["forbidden"]),
    cause: RevokeCause.optional(),
  }),
]);
export type ServerFrame = z.infer<typeof ServerFrame>;
export type DurableFrame = Extract<ServerFrame, { op: "ev" }>;
export type EphemeralFrame = Extract<ServerFrame, { op: "eph" }>;
export type PresenceFrame = Extract<ServerFrame, { op: "presence" }>;
export type RevokedFrame = Extract<ServerFrame, { op: "revoked" }>;

/** Max events replayed per `sub`; beyond this the server sends `resync`. */
export const REPLAY_LIMIT = 500;

export const MiniAppChanged = z.strictObject({ kind: z.enum(["refresh", "closed"]) });
export type MiniAppChanged = z.infer<typeof MiniAppChanged>;

/** Ephemeral on the actor's user topic only. No policy internals or request content. */
export const WorkPermissionDenied = z.strictObject({
  denialId: Id,
  sessionId: Id,
  action: Permission.refine((name) => name.startsWith("work_session.") && name !== "work_session.create"),
  reason: z.literal("not_allowed"),
});
export type WorkPermissionDenied = z.infer<typeof WorkPermissionDenied>;

/** Permission changes are invalidations. The caller always re-reads its own current view. */
export const WorkSessionAccessChanged = z.strictObject({ sessionId: Id });
export type WorkSessionAccessChanged = z.infer<typeof WorkSessionAccessChanged>;

/** Well-known event types. Payload shapes live next to their domain schemas. */
export const EventTypes = {
  permissionDenied: "permission.denied",
  workSessionAccessChanged: "work_session.access_changed",
  /** On the following reader’s user topic only. Payload ServerSessionAction. */
  sessionFollowed: "session.followed",
  /** A human comment, registered by the API on ws: only. Payload WorkSessionCommentEvent. */
  sessionComment: "session.comment",
  miniAppChanged: "mini_app.changed",
  fileShareChanged: "file_share.changed",
  messageCreated: "message.created",
  messageUpdated: "message.updated",
  threadUpdated: "thread.updated",
  conversationCreated: "conversation.created",
  conversationUpdated: "conversation.updated",
  conversationMemberAdded: "conversation.member_added",
  conversationMemberRemoved: "conversation.member_removed",
  memberJoined: "member.joined",
  /** On `org:<id>`: a member's role, status or profile changed. Payload MemberUpdatedPayload. */
  memberUpdated: "member.updated",
  /** On `org:<id>`: the unit hierarchy or a unit's memberships changed. Payload UnitsUpdatedPayload. */
  unitsUpdated: "units.updated",
  /** On `org:<id>`: an explicit allow/deny rule changed. Payload PermissionRulesUpdatedPayload. */
  permissionRulesUpdated: "permission_rules.updated",
  agentCreated: "agent.created",
  agentUpdated: "agent.updated",
  agentDeleted: "agent.deleted",
  modelProvidersUpdated: "model_providers.updated",
  deviceUpdated: "device.updated",
  localFolderUpdated: "local_folder.updated",
  projectUpdated: "project.updated",
  workSessionUpdated: "work_session.updated",
  workSessionEvent: "work_session.event",
  workSessionChanges: "work_session.changes",
  promptUpdated: "prompt.updated",
  approvalUpdated: "approval.updated",
  // Phase 4 (P-04). On `conv:<id>`:
  messageDeleted: "message.deleted",
  reactionUpdated: "reaction.updated",
  pinUpdated: "pin.updated",
  // On `user:<id>` (personal; ordinary channel messages are never fanned out here):
  saveUpdated: "save.updated",
  notificationCreated: "notification.created",
  notificationRead: "notification.read",
  conversationRead: "conversation.read",
  threadRead: "thread.read",
  notificationPrefsUpdated: "notification_prefs.updated",
  // Phase 5 (P-06). On `user:<owner>`: an AI chat's summary changed (title, last model, generating, archived).
  // Payload AiChatUpdatedEvent.
  aiChatUpdated: "ai_chat.updated",
  // Phase 6 (P-08, P-09). On `conv:<id>` of an AI chat: the one-generation queue changed (AiQueueUpdatedEvent).
  aiQueueUpdated: "ai.queue.updated",
  // On `conv:<id>` and `user:<affected>`; ids only on `org:<id>` for unit/org grants (AiChatAccessChangedEvent).
  aiChatAccessChanged: "ai_chat.access_changed",
  // Phase 07.1 (D-03, P-06). On `conv:<id>` of a board channel only; payloads in board.ts.
  /** One card created, moved or edited (BoardCardUpsertedEvent). Removal rides `message.deleted`. */
  boardCardUpserted: "board.card_upserted",
  /** Board settings and the full column list (BoardUpdatedEvent). */
  boardUpdated: "board.updated",
  /** One column's new ranks after a server re-rank (BoardColumnRerankedEvent). */
  boardColumnReranked: "board.column_reranked",
  // Phase 07.2 (D-08, Pitfall 7). On `user:<id>` only, ids only (never paths or content):
  /** A personal memory file changed; on its owner's stream (MemoryChangedEvent). */
  memoryChanged: "memory.changed",
  /** An approval request changed status; on its deciders' and requester's streams (ApprovalRequestUpdatedEvent). */
  keyUseUpdated: "key_use.updated",
  signinProfileUpdated: "signin_profile.updated",
  approvalRequestUpdated: "approval_request.updated",
  // Phase 07.9 (D-04, D-08). Ids only; the per-user session list frame reuses `work_session.updated` on `user:<id>`.
  /** Ephemeral on `user:<id>`: an audience change removed the caller from a session (WorkSessionRemovedEvent). */
  workSessionRemoved: "work_session.removed",
  /** Durable on `ws:<id>`: the session's audience changed; subscribers are re-decided (WorkSessionVisibilityChangedEvent). */
  workSessionVisibilityChanged: "work_session.visibility_changed",
  /** Durable on `org:<id>`: a team project's teams, repositories or default changed (WorkProjectUpdatedEvent). */
  workProjectUpdated: "work_project.updated",
  // Phase 07.22 (D-13). Ids only.
  /** Ids only: the requester's own creation changed. */
  workProjectCreation: "work_project.creation",
  /** Ids only: a project was created in a unit you lead. */
  workProjectCreated: "work_project.created",
  // Phase 07.6 (07.6-01). Ids only; payloads in automations.ts, watched-records.ts and work-zone-memory.ts.
  /** On `user:<runAs>`: an automation changed (AutomationUpdatedEvent). */
  automationUpdated: "automation.updated",
  /** On `user:<runAs>`: one of its runs changed status (AutomationRunUpdatedEvent). */
  automationRunUpdated: "automation_run.updated",
  /** On `conv:<board>`: a watched record was linked, checked, changed or unlinked (WatchedRecordUpdatedEvent). */
  watchedRecordUpdated: "watched_record.updated",
  /** On `user:<reader>` only (D-11), never `ws:` or `org:`: a session's memory summary changed. */
  workSessionMemoryUpdated: "work_session_memory.updated",
  // Phase 07.13.1.1.1 (D-08).
  /**
   * Durable on `user:<admin>` only (provider.manage holders), ids and the reason only (PoolAlertEvent): a pool account
   * needs a new sign-in, expires soon, expired or is usable again.
   */
  accountPoolAlert: "account_pool.alert",
  // Phase 07.20 (D-34).
  /**
   * Durable on `user:<userId>` of the person's own account only, ids only (HrClockUpdatedEvent: never a time or a
   * duration): their clock changed, so each of their devices refetches `GET /hr/clock`.
   */
  hrClockUpdated: "hr.clock_updated",
  // Phase 07.23 (D-05, D-09). Ids only (Pitfall 10).
  /**
   * Durable on `user:<owner>`: one of the owner's agent chats changed (created, renamed, emoji, pin, archive, read,
   * running); the client refetches the list and `me.personalAgents` (AgentChatUpdatedEvent).
   */
  agentChatUpdated: "agent_chat.updated",
  /** Durable on `user:<id>`: the person's own sidebar changed (SidebarUpdatedEvent; ADR-0159). */
  sidebarUpdated: "sidebar.updated",
  botChatQueueChanged: "bot_chat_queue.changed",
  /**
   * On `conv:<id>`: a bot turn was stopped, so clients clear its typing and activity at once (AgentTurnStoppedEvent).
   * Sent ephemeral (the same name is `EphemeralTypes.agentTurnStopped`).
   */
  agentTurnStopped: "agent.turn_stopped",
  // Phase 07.24: user stream only, ids and state only (D-09). Never a title, body, question or answer.
  /** Durable on `user:<owner>`: a notice was written (NoticeCreatedEvent: id, kind, silent). */
  noticeCreated: "notice.created",
  /** ADR-0203, `user:<owner>` only: a terminal of theirs changed (WorkTerminalChangedEvent: its id). */
  workTerminalChanged: "work_terminal.changed",
  /** User stream only. Invalidate the participant view, without sending any case content. */
  coordinationChanged: "coordination.changed",
  /** Durable on `user:<owner>`: a notice changed state (NoticeUpdatedEvent). */
  noticeUpdated: "notice.updated",
  /** Durable on `user:<owner>`: Clear all marked the person's open and seen notices done (NoticesClearedEvent). */
  noticesCleared: "notices.cleared",
  /** Durable on `user:<asked person>`: a question was answered or expired (QuestionUpdatedEvent). */
  questionUpdated: "question.updated",
  // 07.25: owner stream `user:<owner>` only; payload `SavedFileEvent`, ids only (never a name or folder).
  /** Durable on `user:<owner>`: a Saved file was created (SavedFileEvent). */
  savedFileCreated: "saved_file.created",
  /** Durable on `user:<owner>`: a Saved file was renamed, moved or edited (SavedFileEvent). */
  savedFileUpdated: "saved_file.updated",
  /** Durable on `user:<owner>`: a Saved file was deleted (SavedFileEvent). */
  savedFileDeleted: "saved_file.deleted",
  // 07.26: owner streams only, ids only (never a name, host, note or content).
  /** Durable on `user:<owner>`: an agent's onboarding interview changed (OnboardingUpdatedEvent). */
  onboardingUpdated: "onboarding.updated",
  /** Durable on `user:<owner>`: an assistant import changed status (AssistantImportUpdatedEvent). */
  assistantImportUpdated: "assistant_import.updated",
  /**
   * Durable on `user:<proposer>` and on each `mcp.manage` holder's `user:` stream: a connector proposal changed
   * (ConnectorProposalUpdatedEvent).
   */
  connectorProposalUpdated: "connector_proposal.updated",
  // Phase 07.27 (D-62): the person's own `user:<id>` stream only, ids only (never a name, title, path or content); the
  // reader refetches through its own lens (D-58).
  /** Durable on `user:<id>`: a skill the person reads or installed changed (SkillUpdatedEvent). */
  skillUpdated: "skill.updated",
  /** Durable on `user:<recipient>`: an offer of a skill to the person changed (SkillOfferUpdatedEvent). */
  skillOfferUpdated: "skill_offer.updated",
  /** Durable on `user:<author>` and each reviewer's `user:` stream: a skill review changed (SkillReviewUpdatedEvent). */
  skillReviewUpdated: "skill_review.updated",
  /** Durable on `user:<owner>`: a skill import changed status (SkillImportUpdatedEvent). */
  skillImportUpdated: "skill_import.updated",
  /**
   * Durable on `user:<requester>` only (D-32): a `/compact` request was decided, by the cell's result or by a pending
   * request failing after 10 minutes (CompactionUpdatedEvent). The web clears its pending note.
   */
  compactionUpdated: "compaction.updated",
  /** On ws:<sessionId>. Refresh each viewer's own usage projection. Payload is { sessionId } only. */
  workSessionUsageChanged: "work_session.usage_changed",
} as const;

export const MemberUpdatedPayload = z.object({ userId: z.uuid(), changed: z.array(z.string()) });
export type MemberUpdatedPayload = z.infer<typeof MemberUpdatedPayload>;

export const UnitsUpdatedPayload = z.object({ unitId: z.uuid(), action: z.string() });
export type UnitsUpdatedPayload = z.infer<typeof UnitsUpdatedPayload>;

export const PermissionRulesUpdatedPayload = z.object({ ruleId: z.uuid(), action: z.string() });
export type PermissionRulesUpdatedPayload = z.infer<typeof PermissionRulesUpdatedPayload>;

/**
 * `EventTypes.connectorProposalUpdated` (07.26, D-27, D-28): the proposal's id only; the proposer and the admins
 * refetch it through their own lens (D-58). Payload lives here because `connectors.ts` belongs to the connector plans.
 */
export const ConnectorProposalUpdatedEvent = z.strictObject({ proposalId: Id });
export type ConnectorProposalUpdatedEvent = z.infer<typeof ConnectorProposalUpdatedEvent>;

// Phase 07.27 (D-62): skill events on `user:<id>` streams only, ids only; the reader refetches through its own lens.

/** `EventTypes.skillUpdated` on `user:<id>` only: the skill's id; the person refetches it through their own lens. */
export const SkillUpdatedEvent = z.strictObject({ skillId: Id });
export type SkillUpdatedEvent = z.infer<typeof SkillUpdatedEvent>;

/** `EventTypes.skillOfferUpdated` on `user:<recipient>` only: the offered skill's id; the offer is refetched. */
export const SkillOfferUpdatedEvent = z.strictObject({ skillId: Id });
export type SkillOfferUpdatedEvent = z.infer<typeof SkillOfferUpdatedEvent>;

/** `EventTypes.skillReviewUpdated` on the author's and each reviewer's `user:` stream only: the review and its skill. */
export const SkillReviewUpdatedEvent = z.strictObject({ reviewId: Id, skillId: Id });
export type SkillReviewUpdatedEvent = z.infer<typeof SkillReviewUpdatedEvent>;

/** `EventTypes.skillImportUpdated` on `user:<owner>` only: the import's id; its status is refetched. */
export const SkillImportUpdatedEvent = z.strictObject({ importId: Id });
export type SkillImportUpdatedEvent = z.infer<typeof SkillImportUpdatedEvent>;

/** A decided `/compact` request (D-32): the cell is compacting, failed, or done (with its "Context compacted" message). */
export const COMPACTION_UPDATE_STATUSES = ["busy", "failed", "done"] as const;
export type CompactionUpdateStatus = (typeof COMPACTION_UPDATE_STATUSES)[number];

/**
 * `EventTypes.compactionUpdated` (07.27, D-32): durable on the requester's `user:` stream only; ids and the closed
 * status, never a name or text. Emitted by 07.27-18, consumed by the web to clear its pending note.
 */
export const CompactionUpdatedEvent = z.strictObject({
  compactionId: Id,
  conversationId: Id,
  status: z.enum(COMPACTION_UPDATE_STATUSES),
});
export type CompactionUpdatedEvent = z.infer<typeof CompactionUpdatedEvent>;

/** Server-only. Neither this type nor any of its bytes belong in cursor replay. */
export const WorkSessionTerminal = z
  .strictObject({
    sessionId: Id,
    attemptId: Id,
    commandId: CommandOutput.shape.commandId,
    origin: CommandOutput.shape.origin,
    stream: CommandOutput.shape.stream,
    offset: CommandOutput.shape.offset,
    text: CommandOutput.shape.text,
    truncated: CommandOutput.shape.truncated,
  })
  .refine(
    ({ sessionId: _id, ...chunk }) =>
      scrubHostPaths(chunk.text) === chunk.text &&
      CommandOutput.safeParse({ type: "command.output", ...chunk }).success,
  );
export type WorkSessionTerminal = z.infer<typeof WorkSessionTerminal>;

/** Well-known ephemeral event types. */
export const EphemeralTypes = {
  userTyping: "user.typing",
  agentTyping: "agent.typing",
  /** On `org:<id>`: the OpenClaw cell connected/disconnected (AgentCellStatus payload). */
  cellPresence: "cell.presence",
  /**
   * On `org:<id>`: a subscription sign-in flow changed state. Payload `{provider, state}` only (never the
   * code): admins refetch `GET /api/v1/model-providers/:provider/auth`.
   */
  providerAuth: "provider.auth.updated",
  assistantDelta: "assistant.delta",
  workSessionTerminal: "work_session.terminal",
  workSessionActivity: "work_session.activity",
  /**
   * On `user:<id>` (CHAT-10, P-04): a plain channel message for a member who chose "all new messages" there
   * (`MessageNotifyEvent`). Ephemeral, so ordinary messages are never stored on personal streams.
   */
  messageNotify: "message.notify",
  /**
   * On `conv:<id>` of an AI chat (Phase 5, P-06): streamed answer text at a UTF-16 `offset` (`AiDeltaEvent`),
   * coalesced every AI_DELTA_COALESCE_MS. The durable `message.updated` at the end carries the final body.
   */
  aiDelta: "ai.delta",
  /**
   * On `conv:<id>` (07.8-10, R2): a bot turn's sandbox and browser activity while it runs (`TurnActivityEvent`),
   * composed and masked by the API from the calls it decided. Ephemeral (the reply's `message.created` and every
   * message list carry the final `activity`), so it reaches only the topic's authorized subscribers.
   */
  turnActivity: "turn.activity",
  /** On `conv:<id>` (07.23 D-09): a bot turn was stopped (`AgentTurnStoppedEvent`, ids only). */
  agentTurnStopped: EventTypes.agentTurnStopped,
  /** On `app:<id>` and `user:<id>` (ADR-0173): rows or the app changed (`AppChangedEvent`, keys only). */
  appChanged: "app.changed",
} as const;

/** Invalidate the author's private query. No labels or message contents on realtime. */
export const BotChatQueueChangedEvent = z.strictObject({ conversationId: Id });
export type BotChatQueueChangedEvent = z.infer<typeof BotChatQueueChangedEvent>;
