import type { IncomingMessage, ServerResponse } from "node:http";
import type { ClientKind, EvidenceView, HelperClaim, HelperView, TurnMission } from "@ocw/contracts";
import type { TenantCtx, TenantDb, Tx } from "@ocw/db";
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest, RawServerDefault } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Env } from "./config/env";
import type { ChatAgentBridge } from "./lib/chat-agent-bridge";
import type { ChatEvents } from "./lib/chat-events";
import type { FileRefResolver } from "./lib/file-refs";
import type { Jobs } from "./lib/jobs";
import type { NoticeWriter } from "./lib/notices";
import type { OriginNames } from "./lib/origin-names";
import type { PersonRequestPort } from "./lib/person-requests";
import type { PoolHealthEvents } from "./lib/pool-health-events";
import type { PulsePort } from "./lib/pulse";
import type { RedisBus } from "./lib/redis";
import type { SecretStore } from "./lib/secret-store";
import type { PrivateTurnGuard } from "./modules/agent-channel";
import type { ObjectStorage } from "./modules/artifact";
import type { AuditService } from "./modules/audit";
import type { AutomationFailurePort } from "./modules/automation";
import type { BackgroundLifecycle, EvidenceScope, MissionCommands, ReviewPort } from "./modules/background";
import type { IdentityService } from "./modules/identity";
import type { FolderServices } from "./modules/local-folders";
import type { GrowthGuard } from "./modules/memory-growth";
import type { RealtimeService } from "./modules/realtime";
import type { SecretsService } from "./modules/secrets";

/** Authenticated principal attached to the request by `identity.requireUser`. */
export interface AuthContext {
  userId: string;
  organizationId: string;
  sessionId: string;
  name: string;
  email: string;
  /** AUTH-05: the client that created the session (web, desktop or mobile), recorded on audit rows. */
  clientKind: ClientKind;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

/** Fastify instance with the Zod type provider (use this type in modules). */
export type App = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse,
  FastifyBaseLogger,
  ZodTypeProvider
>;

/**
 * Shared platform services, constructed once in app.ts (explicit constructor wiring, no DI container).
 * Module factories receive this and return an ApiModule.
 */
export interface Core {
  /** Owner decisions for private device tools. Missing in an older or reduced assembly. */
  localFolders?: FolderServices;
  /** Stop's transaction retires an active private page before an agent can continue. */
  stopPrivateSignIns?: (tx: Tx, eventId: string) => Promise<void>;
  /** The same artifact client for reports finished by the cell, the requester or the deadline tick. */
  researchStorage?: ObjectStorage | null;
  /** Required for every review-origin projection and decision. Legacy requests have no origin. */
  growthGuard?: GrowthGuard | undefined;
  env: Env;
  log: FastifyBaseLogger;
  db: TenantDb;
  bus: RedisBus;
  secretStore: SecretStore;
  audit: AuditService;
  realtime: RealtimeService;
  identity: IdentityService;
  secrets: SecretsService;
  /** Seam between chat (B1) and agent-channel (B2); see lib/chat-agent-bridge.ts. */
  chatAgent: ChatAgentBridge;
  /** Seam between chat and the observers of its messages (notifications, CHAT-08); see lib/chat-events.ts. */
  chatEvents: ChatEvents;
  /**
   * Phase 07.6 (AUTO-01): the pg-boss job runtime. Modules call `work` / `schedule` in `register`; app.ts starts it
   * once every module is registered (onReady) and stops it before the pool closes. Payloads are ids only (lib/jobs.ts).
   */
  jobs: Jobs;
  /**
   * 07.18.1 review pool WR-01: seam between the account pool's health writers and the Device Link hub, which pushes
   * `account.sources` when the server itself changes an account's health; see lib/pool-health-events.ts. Optional so a
   * hand-built core (tests) needs none.
   */
  poolHealth?: PoolHealthEvents | undefined;
  /**
   * 07.23-20 (D-07, R8): seam between chat's per-viewer reads and the modules that own the sources behind origin chips
   * (automation, work-session, chat's own tasks), each registering its read decision; see lib/origin-names.ts. Optional
   * so a hand-built core (tests) needs none: without it every source shows its kind only.
   */
  originNames?: OriginNames | undefined;
  /**
   * 07.24-14 (D-29): every notice insert goes through this writer (lib/notices.ts → `app.insert_notice`), in the
   * producer's own transaction. Set in app.ts; optional so a hand-built core (tests) needs none.
   */
  notices?: NoticeWriter | undefined;
  automationFailures?: AutomationFailurePort;
  helperApprovalVisible?: (tx: Tx, id: string, viewerId: string) => Promise<boolean>;
  closeHelperApprovals?: (tx: Tx, ids: string[]) => Promise<string[]>;
  guardPrivateTurn?: PrivateTurnGuard;
  backgroundLifecycle?: BackgroundLifecycle;
  privateReview?: ReviewPort;
  followUpLinks?: (tx: Tx, ids: string[]) => Promise<Map<string, string>>;
  checkBackgroundEvidence?: (
    tx: Tx,
    scope: EvidenceScope,
    refs: readonly unknown[],
  ) => Promise<EvidenceView[] | null>;
  projectHelperClaims?: (
    tx: Tx,
    scope: EvidenceScope,
    claims: readonly HelperClaim[],
  ) => Promise<HelperView["claims"]>;
  missionCommands?: MissionCommands;
  /** ADR-0151: requests between people, owned by the background module. Absent = never offered, never run. */
  personRequests?: PersonRequestPort;
  /** ADR-0198: the wakes of Pulse, owned by the background module. */
  pulse?: PulsePort;
  missionForTurn?: (tx: Tx, taskId: string) => Promise<TurnMission | null>;
  /**
   * 07.25-14 (D-02, D-20): resolves a FileRef as a viewer in the four roots (memory, sandbox, attachment, saved), each
   * decided by its owner module; see lib/file-refs.ts. Set in app.ts; optional so a hand-built core (tests) needs none.
   */
  fileRefs?: FileRefResolver | undefined;
  /** Resolve an owner's actual private turn without coupling approval policy to bot capabilities. */
  inventoryTools?: (
    tx: Tx,
    agentId: string,
    requesterId: string,
  ) => Promise<{
    tools: readonly string[];
    toolFlags: Readonly<Record<string, { sideEffecting: boolean }>>;
  }>;
  /** Deactivation has fenced all private rows. Queue the remaining physical closures before publishing. */
  revokeMemberAuthority?: ((tx: Tx, targetUserId: string) => Promise<void>) | undefined;
  /**
   * 07.25-26 (D-07, D-38): deactivation removes the member's Saved files; set in app.ts because the organization module
   * holds no object store client. Called in the deactivation transaction once the member is marked deactivated; the
   * returned `removeObjects` runs after commit. Optional so a hand-built core (tests) needs none.
   */
  savedFilesPurge?:
    | ((
        tx: Tx,
        targetUserId: string,
      ) => Promise<{ count: number; bytes: number; removeObjects(): Promise<void> }>)
    | undefined;
  /**
   * Phase 34 (D-06): deactivation deletes the member's personal WhatsApp (chats, messages, cursors, drafts, aliases),
   * disconnects their link and clears its credentials in the deactivation transaction; `stop` logs their worker out
   * after commit. Set by the messaging module; optional so a hand-built core (tests) needs none. `linkId` is null when
   * the member never linked a WhatsApp.
   */
  personalWhatsAppPurge?:
    | ((tx: Tx, targetUserId: string) => Promise<{ linkId: string | null; stop(): Promise<void> }>)
    | undefined;
}

export interface ApiModule {
  name: string;
  /** Register routes (prefix /api/v1 is applied by app.ts unless `prefix` is set). */
  register(app: App): Promise<void> | void;
  prefix?: string;
  /** Optional shutdown hook. */
  close?(): Promise<void>;
}

/**
 * Tenant context for withTenant() from an authenticated request. It carries the session and client, so every
 * audit row written in the request inherits them (ORG-05) without each module passing them.
 */
export function tenant(req: FastifyRequest): TenantCtx {
  if (!req.auth) throw new Error("tenant() called on an unauthenticated request; add preHandler requireUser");
  const { organizationId, userId, sessionId, clientKind } = req.auth;
  return { organizationId, userId, sessionId, clientKind };
}

/** Returns req.auth or throws (use after the requireUser preHandler). */
export function authOf(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new Error("authOf() called on an unauthenticated request; add preHandler requireUser");
  return req.auth;
}
