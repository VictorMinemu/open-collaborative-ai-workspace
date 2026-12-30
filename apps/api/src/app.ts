import { Readable } from "node:stream";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import websocket from "@fastify/websocket";
import {
  DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
  HealthResponse,
  INSTALLED_WORKSPACE_ORIGIN,
  isWorkspaceLivePath,
  OWN_PAIRING_ROUTE,
  PROMPT_ORIGIN_HEADER,
  PROMPT_ORIGIN_ROUTE,
  PromptOriginTarget,
  type RuntimeCompatibilityManifest,
  WorkSessionEditorRequest,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
  WorkspaceAuthRequest,
  WorkspaceRequest,
  type WorkspaceViewer,
  WS_PROTOCOL,
  workspaceOperation,
  workspaceViewerKey,
} from "@ocw/contracts";
import { createTenantDb } from "@ocw/db";
import scalar from "@scalar/fastify-api-reference";
import { drizzle } from "drizzle-orm/node-postgres";
import Fastify, { type FastifyError, type FastifyRequest } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import pg from "pg";
import { type AuthzRegistry, installAuthz } from "./authz";
import { decodeKey, type Env, fastifyTrustProxy } from "./config/env";
import type { ApiModule, App, Core } from "./core";
import { createChatAgentBridge } from "./lib/chat-agent-bridge";
import { createChatEvents } from "./lib/chat-events";
import { createEmbeddingsClient } from "./lib/embeddings";
import { HttpError } from "./lib/errors";
import { createJobs } from "./lib/jobs";
import { miniAppHost } from "./lib/mini-app-host";
import { privateMiniAppRequest } from "./lib/mini-app-telemetry";
import { createNoticeWriter } from "./lib/notices";
import { createOriginNames } from "./lib/origin-names";
import { createPoolHealthEvents } from "./lib/pool-health-events";
import { isPreviewHostAllowed } from "./lib/preview-host";
import { checkPublicSite, isPublicRequest, publicUnavailable } from "./lib/public-file-host";
import { redisRateLimitStore } from "./lib/rate-limit-store";
import { RedisBus } from "./lib/redis";
import { createRerankClient } from "./lib/rerank";
import { createEnvFileSecretStore, type SecretStore } from "./lib/secret-store";
import { createAccountPoolModule, createDeviceAccountHandler } from "./modules/account-pool";
import { createAgentModule, modelCheckPorts, notifyCellOfPoolChange } from "./modules/agent";
import {
  type BrowserBudgets,
  createAgentChannelModule,
  currentPhrase,
  currentTransferOrigin,
  resumeKeyUse,
  type SandboxBudgets,
} from "./modules/agent-channel";
import { companySettings, createAgentSettings, mySettings } from "./modules/agent-settings";
import {
  createAiChatModule,
  judgePick,
  judgeStart,
  type PickJudge,
  type StartJudge,
} from "./modules/ai-chat";
import { type AppReviewModule, createAppReviewModule, createAskForReview } from "./modules/app-review";
import { createAppServicesModule } from "./modules/app-services";
import { type ApprovalService, createApprovalModule } from "./modules/approval";
import { createApprovalsInboxModule } from "./modules/approvals-inbox";
import { createAppsModule } from "./modules/apps";
import { createArtifactModule, type ObjectStorage } from "./modules/artifact";
import { createAssistantImportModule } from "./modules/assistant-import";
import { createAuditService } from "./modules/audit";
import {
  type AutomationProposals,
  type AutomationReminders,
  createAutomationModule,
  createSignInMail,
} from "./modules/automation";
import { createBackgroundModule, followUpsArea, pulseByChat, readWorkStatus } from "./modules/background";
import {
  createBotCapabilitiesModule,
  currentTurn,
  loadCatalog,
  miniAppsAvailable,
} from "./modules/bot-capabilities";
import {
  type BrowserModule,
  createBrowserModule,
  profileMaxDays,
  storeImportedSignIns,
} from "./modules/browser";
import * as chatPublic from "./modules/chat";
import { createConnectorCallService, createConnectorsModule, onBotDeleted } from "./modules/connectors";
import { bindPromptOrigin, createDeviceModule, type DeviceHub } from "./modules/device";
import { createDictationModule } from "./modules/dictation";
import { createDigestModule } from "./modules/digest";
import {
  createFileRefResolver,
  createFilesModule,
  purgeSavedFilesOf,
  registerPublicDelivery,
} from "./modules/files";
import { createHrModule } from "./modules/hr";
import {
  confirmPrivateAction,
  createAuth,
  createIdentityModule,
  createInvitationService,
  IdentityService,
} from "./modules/identity";
import { createKeychainModule, invalidateUseBindings } from "./modules/keychain";
import { createLocalFoldersModule, folderApprovalPort } from "./modules/local-folders";
import { createMcpModule } from "./modules/mcp";
import { createMeetingsModule } from "./modules/meetings";
import { createMemoryModule, createMemoryService, type MemoryService } from "./modules/memory";
import { createMemoryGrowthModule } from "./modules/memory-growth";
import { type ConnectWorker, createMessagingModule } from "./modules/messaging";
import {
  createMiniAppsModule,
  isolateResponse,
  registerPublicRoutes,
  registerViewer,
} from "./modules/mini-apps";
import { createModelGateway, createModelGatewayModule } from "./modules/model-gateway";
import { createModelProxyModule } from "./modules/model-proxy";
import { createNoticeModule, queueNativeAlert } from "./modules/notice";
import { createNotificationModule } from "./modules/notification";
import {
  createDeviceWorkspace,
  createMcpAskAgent,
  createMcpConnect,
  createMcpFiles,
  createMcpMemory,
  createMcpPost,
  createMcpSearch,
  createMcpTasks,
  createOcwMcpModule,
  mcpPreflight,
  type OcwMcpModule,
  readWorkspace,
  registerMcpHttp,
} from "./modules/ocw-mcp";
import {
  AuthzDeniedError,
  createOrganizationModule,
  createPermissionService,
  recordAuthzDenial,
} from "./modules/organization";
import { createPersonalExportModule } from "./modules/personal-export";
import { createPluginsModule } from "./modules/plugins";
import { createProviderModelsModule } from "./modules/provider-models";
import { createOnlineSet, createRealtimeModule, createRealtimeService } from "./modules/realtime";
import { createSandboxModule, pushPolicy, type SandboxModule } from "./modules/sandbox";
import { createSearchModule } from "./modules/search";
import { createSecretsModule, createSecretsService } from "./modules/secrets";
import { createSidebarModule } from "./modules/sidebar";
import {
  catalogSkills,
  createSkillsModule,
  enqueueCatalogSync,
  enqueueCatalogSyncForAll,
  systemSkills,
} from "./modules/skills";
import { createToolApprovalModule, type ToolApprovalService } from "./modules/tool-approval";
import { createTransfersModule } from "./modules/transfers";
import { createRecordWrites, createWatchedModule } from "./modules/watched";
import { createWebResearchModule } from "./modules/web-research";
import { createWorkBrowserModule, type WorkBrowserModule } from "./modules/work-browser";
import { createWorkConnectorsModule } from "./modules/work-connectors";
import { createWorkMemoryModule } from "./modules/work-memory";
import {
  activeSessionsByDevice,
  type CloneLookup,
  createWorkSessionAttachmentScope,
  createWorkSessionModule,
  type WorkSessionModule,
} from "./modules/work-session";
import { scrubString } from "./telemetry/redact";
import { API_VERSION } from "./version";

export { API_VERSION } from "./version";

export interface BuiltApp {
  app: App;
  core: Core;
  /** Route authz declarations and undecided answers (warn mode; strict for tests from 02-15). */
  authz: AuthzRegistry;
  /** The Device Link hub (tests reach its session handler, e.g. `onAccessChanged`). */
  deviceHub: DeviceHub;
  /** Attachment object storage, null when unconfigured (tests count its calls, e.g. none on the prompt submit path). */
  storage: ObjectStorage | null;
  /** The approve-and-apply primitive (07.2-06): later modules and tests register kinds on it. */
  approvals: ApprovalService;
  /** The memory domain (07.2-08): 07.2-09 registers its approval kind with it, 07.2-11 serves agents from it. */
  memory: MemoryService;
  /** Per-tool approval policies (07.5-03): the gate (07.5-07) and turn assembly (07.5-11) resolve through it. */
  toolApprovals: ToolApprovalService;
  /** Bot sandboxes (07.8-05): the domain service and the sandboxd client (null when not configured). */
  sandbox: SandboxModule;
  /** Bot browsers (07.8-14): the context module and its `browser` events handler (tests drive their own consumers). */
  browser: BrowserModule;
  /** ADR-0186: tests move its clock. */
  appReview: AppReviewModule;
  /** The Work Zone session module (07.16-06): tests call its `start` with a bot's agent option. */
  workSession: WorkSessionModule;
  workspaceMcp: OcwMcpModule;
  /** The Work Zone browser module (07.13-08): tests reach its device handler and hub. */
  workBrowser: WorkBrowserModule;
  /** Automations (07.24-25): tests reach the proposal entry point and the reminder creator other modules call. */
  automation: { proposals: AutomationProposals; reminders: AutomationReminders };
  /** The registered modules' names, in registration order (wiring tests). */
  moduleNames: readonly string[];
  close(): Promise<void>;
}

export async function buildApp(
  env: Env,
  opts: {
    logger?: boolean /** Test hook: capture log lines. */;
    logStream?: { write(msg: string): void };
    /** Test hook: resolve env/file SecretReferences from these values instead of process.env. */
    secretStore?: SecretStore;
    /** Local test provider certificate for the fixed loopback hosts. Never an option in the environment. */
    nativePushFixture?: import("./lib/egress").NativeProviderFixture;
    /** Test hook: a lower Device Link frame limit (06.1-02); never read from the environment. */
    deviceFrameMaxBytes?: number;
    /** Shorter source refresh interval on an isolated test listener only. */
    accountSourcesRefreshMs?: number;
    /** Test hook: a compatibility manifest other than the bundled one (07.11 PD-12); never read from the environment. */
    runtimeManifest?: RuntimeCompatibilityManifest;
    /** Test hook: shorter bot browser call deadlines (CI p64/p66); never read from the environment. */
    browserBudgetsMs?: BrowserBudgets;
    /** Test hook: shorter bot sandbox call budgets (CI p142/p164/p178); never read from the environment. */
    sandboxBudgetsMs?: SandboxBudgets;
    /** Test hook: shorter bot file transfer deadlines (07.17.1.1 PD-18); never read from the environment. */
    botFileDeadlineMs?: (bytes: number) => number;
    /** Test hook: a shorter idle cut for a bot file transfer stream (07.17.1.1 review WR-01); never from the env. */
    botFileTransferIdleMs?: number;
    /** Test hook: how a Git site's host resolves for clone checks (07.22-12, D-18); never from the environment. */
    cloneLookup?: CloneLookup;
    messagingWorker?: ConnectWorker;
    /** Test hook: a shorter wait for a live view's holder whose connection dropped (ADR-0153); never from the env. */
    liveGraceMs?: number;
    /** Test hook: the separate judge's answer (ADR-0181, ADR-0202) without a model; never from the environment. */
    startJudge?: StartJudge;
    /** Test hook: the second question's answer about a send (ADR-0202) without a model; never from the environment. */
    sendPick?: PickJudge;
  } = {},
): Promise<BuiltApp> {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            level: env.LOG_LEVEL,
            redact: [
              "req.headers.cookie",
              "req.headers.authorization",
              // 07.41-21: the connect card's sealed key (`POST /api/v1/connect/:requestId/secret`), wherever a body
              // is ever logged.
              "req.body.value",
              'req.headers["x-ocw-confirmation"]',
              'req.headers["x-ocw-import-receipt"]',
              'req.headers["x-ocw-import-selection"]',
              // The browser WebSocket carries its access JWT here (ocw.auth.<jwt>), T-02-08-04.
              'req.headers["sec-websocket-protocol"]',
              'res.headers["set-cookie"]',
              // Attachment routes redirect to presigned URLs; a signed query string is a bearer credential.
              "res.headers.location",
            ],
            // Request logs (stdout and exported) never carry a query string: it can hold tokens (T-07-05-01).
            serializers: {
              // Fastify's default fields, minus the query string.
              req: (req: FastifyRequest) =>
                isPublicRequest(req, env.OCW_PUBLIC_FILE_ORIGIN)
                  ? { method: req.method, scope: "public_files" }
                  : privateMiniAppRequest(req.url, req.headers.host, env.miniAppPublicOrigin)
                    ? { method: req.method, url: "[mini-app]" }
                    : req.url.startsWith("/api/v1/me/native-notices") ||
                        req.url.startsWith("/api/v1/native-notices")
                      ? { method: req.method, url: "/api/v1/native-notices" }
                      : req.url.startsWith("/api/v1/me/incognito")
                        ? { method: req.method, url: "/api/v1/me/incognito" }
                        : req.url.startsWith("/api/v1/me/meetings")
                          ? { method: req.method, url: "/api/v1/me/meetings" }
                          : {
                              method: req.method,
                              url: req.url.split("?", 1)[0],
                              version: req.headers["accept-version"] as string | undefined,
                              host: req.host,
                              remoteAddress: req.ip,
                              remotePort: req.socket?.remotePort,
                            },
            },
            hooks: {
              // Free-text messages too, e.g. Fastify's "Route GET:/x?token=… not found".
              logMethod(args, method) {
                const clean = args.map((a) => (typeof a === "string" ? scrubString(a) : a));
                return method.apply(this, clean as Parameters<typeof method>);
              },
            },
            ...(opts.logStream ? { stream: opts.logStream } : {}),
          },
    // X-Forwarded-For only from configured proxies (SELF-05): it feeds req.ip, the sign-in audit and rate limit.
    trustProxy: fastifyTrustProxy(env.OCW_TRUST_PROXY),
    bodyLimit: 2 * 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Phase 07.26 (D-21): the shipped system skills are validated once here; an invalid shipped skill fails boot.
  await systemSkills();
  // Phase 07.45 (D-01): the built-in skill catalog likewise; a broken catalog (packs, folder, scan) fails boot.
  await catalogSkills();

  // ---------------------------------------------------------------- infrastructure
  const onIdleError = (pool: string) => (err: Error) =>
    app.log.warn({ err, pool }, "postgres dropped an idle connection; it will reconnect on next use");
  const db = createTenantDb(env.DATABASE_URL, { onIdleError: onIdleError("app") });
  const authPool = new pg.Pool({ connectionString: env.AUTH_DATABASE_URL, max: 5 });
  authPool.on("error", onIdleError("auth"));
  authPool.on("connect", (client) => {
    client.on("error", onIdleError("auth"));
  });
  const authDb = drizzle({ client: authPool });
  const bus = await RedisBus.connect(env.REDIS_URL);
  const encryptionKey = decodeKey(env.OCW_ENCRYPTION_KEY);
  if (!encryptionKey) throw new Error("OCW_ENCRYPTION_KEY is invalid");

  // ---------------------------------------------------------------- core services (explicit wiring)
  const secretStore = opts.secretStore ?? createEnvFileSecretStore();
  const audit = createAuditService();
  const realtime = createRealtimeService({ db, bus });
  const identity = new IdentityService(createAuth(env, authDb), authDb, env, realtime);
  const secrets = createSecretsService({ key: encryptionKey, audit, store: secretStore });
  const chatAgent = createChatAgentBridge();
  const chatEvents = createChatEvents();
  const poolHealth = createPoolHealthEvents({ log: app.log });
  // 07.23-20 (D-07, R8): origin chip names, resolved per viewer by the modules that own each source.
  const originNames = createOriginNames({ log: app.log });
  // Organization-level online set (@here, CHAT-08): maintained by the realtime gateway, read by notifications.
  const online = createOnlineSet(bus);
  // Phase 07.6 (AUTO-01, D-07): pg-boss as ocw_app, no DDL. Created before the modules so their `register` can call
  // `work` / `schedule`; started on ready (after every module registered); stopped before the pool closes.
  const jobs = createJobs({
    connectionString: env.DATABASE_URL,
    workers: env.OCW_JOBS_WORKER === "on",
    log: app.log,
  });
  const core: Core = {
    env,
    log: app.log,
    db,
    bus,
    secretStore,
    audit,
    realtime,
    identity,
    secrets,
    chatAgent,
    chatEvents,
    jobs,
    poolHealth,
    originNames,
  };
  // 07.24-14 (D-29): the one notice writer every producer uses (lib/notices.ts → `app.insert_notice`).
  core.notices = createNoticeWriter(core, (tx, input) => queueNativeAlert(tx, core, input));

  const allowedOrigins = new Set([
    env.OCW_PUBLIC_WEB_URL,
    env.OCW_PUBLIC_API_URL,
    ...env.OCW_TRUSTED_ORIGINS,
  ]);

  // ---------------------------------------------------------------- plugins
  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "same-site" },
  });
  app.addHook("onRequest", async (req, reply) =>
    checkPublicSite(req, reply, env.OCW_PUBLIC_FILE_ORIGIN, env.OCW_TRUST_PROXY !== false),
  );
  // 07.25-06 (D-35): with OCW_FILE_PREVIEW_ORIGIN set, its host reaches only `GET /api/v1/files/preview` (the files
  // module serves it, plan 27) and the app's hosts lose that route. This hook is why the preview host can never reach
  // another route: it answers 404 before CORS (whose own onRequest hook answers preflights), any session lookup or any
  // handler, and after helmet so the 404 still carries its headers. It logs nothing (the serializer strips queries).
  const isolatedRequests = new WeakSet<FastifyRequest>();
  app.addHook("onSend", async (req, reply, payload) => {
    if (isolatedRequests.has(req)) isolateResponse(reply);
    return payload;
  });
  app.addHook("onRequest", async (req, reply) => {
    const boundary = miniAppHost(req, env);
    if (boundary !== "member") isolatedRequests.add(req);
    if (
      boundary === "deny" ||
      !isPreviewHostAllowed(req.host, req.method, req.url, env.OCW_FILE_PREVIEW_ORIGIN, req.routeOptions.url)
    ) {
      return reply.status(404).send({ error: { code: "not_found", message: "Not found" } });
    }
  });
  // The installed client has a single private origin. Scope that trust to the
  // reviewed application operations, /ws and the two live views (ADR-0153). Other modules retain the web origin set.
  const clientOrigins = new Set([...allowedOrigins, INSTALLED_WORKSPACE_ORIGIN]);
  const installationPaths = new Map([
    ...WorkspaceAuthRequest.options.map(
      (schema) => [schema.shape.path.value, schema.shape.method.value] as const,
    ),
    ["/api/auth/token", "GET"],
    [PROMPT_ORIGIN_ROUTE, "POST"],
    [OWN_PAIRING_ROUTE, "POST"],
  ] as readonly (readonly [string, string])[]);
  // The sockets of the installed client: each proves its session before the upgrade (`authenticateUpgrade`).
  const installedSocket = (method: string, url: string) =>
    method === "GET" && (url === "/ws" || isWorkspaceLivePath(url));
  const rejectOrigin = () => new HttpError(403, "invalid_origin", "Use the configured workspace origin.");
  app.addHook("onRequest", async (req) => {
    const origin = req.headers.origin;
    const installed = origin === INSTALLED_WORKSPACE_ORIGIN;
    if (
      req.headers[PROMPT_ORIGIN_HEADER] !== undefined &&
      (!installed || req.method !== "POST" || !PromptOriginTarget.safeParse(req.url).success)
    )
      throw rejectOrigin();
    if (!installed) {
      if (
        req.headers["x-ocw-workspace"] !== undefined ||
        req.headers["x-ocw-viewer"] !== undefined ||
        origin?.toLowerCase().startsWith("ocw-app:") ||
        (origin !== undefined && !allowedOrigins.has(origin) && req.url.startsWith("/api/auth/"))
      )
        throw rejectOrigin();
      return;
    }
    const method = req.method === "OPTIONS" ? req.headers["access-control-request-method"] : req.method;
    if (
      !method ||
      (installationPaths.get(req.url) !== method &&
        !installedSocket(method, req.url) &&
        !workspaceOperation(method, req.url)) ||
      (req.headers.referer !== undefined && req.headers.referer !== `${INSTALLED_WORKSPACE_ORIGIN}/login`) ||
      (!installedSocket(method, req.url) && req.headers.authorization !== undefined) ||
      (req.headers["x-ocw-workspace"] !== undefined && req.headers["x-ocw-workspace"] !== "installed")
    )
      throw rejectOrigin();
  });
  app.addHook("preValidation", async (req) => {
    if (req.headers.origin !== INSTALLED_WORKSPACE_ORIGIN || req.method === "OPTIONS") return;
    const operation = installedSocket(req.method, req.url)
      ? undefined
      : workspaceOperation(req.method, req.url);
    const expected = req.headers["x-ocw-viewer"];
    // Asked by the desktop's main process alone; its page has no operation for either.
    const mainOnly = req.url === PROMPT_ORIGIN_ROUTE || req.url === OWN_PAIRING_ROUTE;
    if ((operation || mainOnly) && req.headers["x-ocw-workspace"] !== "installed") throw rejectOrigin();
    let viewer: WorkspaceViewer | undefined;
    if (operation?.scope === "member" || mainOnly) {
      if (typeof expected !== "string" || !expected) throw rejectOrigin();
      // Keep each request bound to the current cookie owner. The owning module
      // still performs its regular live role, membership and resource checks.
      const current = await identity.authenticate({ cookie: req.headers.cookie });
      if (!current) throw new HttpError(401, "unauthorized", "Sign in required");
      if (workspaceViewerKey(current) !== expected) throw rejectOrigin();
      viewer = {
        userId: current.userId,
        organizationId: current.organizationId,
        sessionId: current.sessionId,
      };
    } else if (expected !== undefined || (operation && req.headers.cookie)) throw rejectOrigin();
    if (installedSocket(req.method, req.url) || req.url === "/api/auth/token") return;
    if (mainOnly) {
      if (req.headers["content-type"] !== "application/json") throw rejectOrigin();
      return;
    }
    // Only the personal ZIP parser consumes this single-use field. It leaves
    // null in the body, never the private value, before the viewer check above.
    if (
      viewer &&
      operation?.transfer === "archive" &&
      operation.primary &&
      req.method === "POST" &&
      req.url.endsWith("/download") &&
      req.headers["x-ocw-client"] === "desktop" &&
      req.headers["content-type"] === "application/x-www-form-urlencoded" &&
      req.body === null
    )
      return;
    // Main-only editor intents are confined to the exact installed member lookup operation.
    // They confer no local authority. The ordinary renderer keeps its original body allowlist.
    if (
      viewer &&
      req.method === "POST" &&
      operation?.scope === "member" &&
      operation.body === WorkSessionFileLookupRequest &&
      operation.reply === WorkSessionFileLookupResult &&
      /^\/api\/v1\/work-sessions\/[a-f0-9-]{36}\/files\/lookup$/.test(req.url) &&
      req.headers["content-type"] === "application/json" &&
      req.headers[PROMPT_ORIGIN_HEADER] === undefined &&
      WorkSessionEditorRequest.safeParse(req.body).success
    )
      return;
    // A raw upload that its route streams to storage is not in memory here. The same type and size are asked of what it
    // declares; HTTP never delivers more than that, and the route measures what arrives.
    const raw = viewer && operation?.raw;
    if (raw && !raw.confirmation && req.body instanceof Readable) {
      const size = Number(req.headers["content-length"] ?? Number.NaN);
      const type = req.headers["content-type"] ?? "";
      if (!raw.types.includes(type) || !Number.isSafeInteger(size) || size < 1 || size > raw.maxBytes)
        throw rejectOrigin();
      return;
    }
    if (
      !WorkspaceRequest.safeParse({
        method: req.method,
        path: req.url,
        ...(viewer ? { viewer } : {}),
        ...(req.body !== undefined || req.headers["content-type"] !== undefined
          ? { body: req.body, contentType: req.headers["content-type"] }
          : {}),
      }).success
    )
      throw rejectOrigin();
    if (req.headers[PROMPT_ORIGIN_HEADER] !== undefined) {
      if (!viewer) throw rejectOrigin();
      await bindPromptOrigin(core, req, viewer);
    }
  });
  app.addHook("onRequest", async (req, reply) => mcpPreflight(req, reply, core));
  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || clientOrigins.has(origin)),
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  });
  // 07.6-10: counted in Redis (RedisRateLimitStore), so every limit holds across replicas, the public webhook URL's
  // 60/min among them; the routes keep their own numbers. While Redis cannot answer (down, reconnecting, or slower
  // than 250 ms), hits are counted in this instance's memory: sign-in and device tokens keep working, still limited.
  await app.register(rateLimit, { global: false, store: redisRateLimitStore(bus.pub) });
  // ADR-0153: before the plugin's own hook, which closes every socket: a live view closed by a shutdown is a dropped
  // connection its holder may come back from, not a person leaving.
  let stopping = false;
  app.addHook("preClose", async () => {
    stopping = true;
  });
  await app.register(websocket, {
    options: {
      // 256 KiB. The daemon bounds every diff.result under this (local-runtime/src/diff-frame.ts, 07.17.1.1 D-14):
      // a bigger device frame would close the link with 1009.
      maxPayload: DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
      // Select the application protocol, never the `ocw.auth.<jwt>` entry: browsers fail a handshake that
      // offered subprotocols and got none back (Pitfall 2), and the token must not be echoed (T-02-08-04).
      handleProtocols: (protocols: Set<string>) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
    },
  });
  await app.register(swagger, {
    openapi: {
      info: { title: "Tandem API", version: API_VERSION },
      components: {
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: "ocw.session_token" },
          cellToken: {
            type: "http",
            scheme: "bearer",
            description: "OpenClaw cell token (Agent Channel API)",
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(scalar, { routePrefix: "/docs" });

  app.setErrorHandler(
    async (err: FastifyError & { body?: { code?: string; message?: string } }, req, reply) => {
      if (isPublicRequest(req, env.OCW_PUBLIC_FILE_ORIGIN)) return publicUnavailable(reply);
      const decision =
        err instanceof HttpError && (err.statusCode === 403 || err.statusCode === 404)
          ? await workSession.reportDenial(req, err)
          : null;
      if (!decision && err instanceof AuthzDeniedError && req.method !== "GET" && req.method !== "HEAD") {
        // The request transaction already rolled back; the denial is audited in its own (Pitfall 4).
        await recordAuthzDenial({ db, audit }, req, err);
      }
      // Provider callbacks and incoming RPC bodies have no printable validation details.
      const privateRoute = req.url.split("?", 1)[0];
      if (privateRoute === "/api/v1/ocw-mcp" || privateRoute?.startsWith("/api/v1/me/external-mcp")) {
        const status =
          err instanceof HttpError
            ? err.statusCode
            : err.statusCode && err.statusCode >= 400 && err.statusCode < 500
              ? err.statusCode
              : 500;
        return reply
          .header("cache-control", "no-store")
          .header("referrer-policy", "no-referrer")
          .status(status)
          .send({ error: { code: "external_request_failed", message: "Unable to complete the request." } });
      }
      if (req.url.startsWith("/api/v1/me/native-notices") || req.url.startsWith("/api/v1/native-notices")) {
        const status =
          typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode <= 599
            ? err.statusCode
            : 500;
        return reply
          .header("cache-control", "private, no-store")
          .status(status)
          .send({
            error: { code: "native_unavailable", message: "Unable to update this notification setting." },
          });
      }
      if (req.url.startsWith("/api/v1/me/incognito")) {
        const status =
          typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode <= 599
            ? err.statusCode
            : 500;
        return reply
          .header("cache-control", "private, no-store")
          .header("x-accel-buffering", "no")
          .status(status)
          .send({
            error: { code: "private_unavailable", message: "This incognito request cannot be completed." },
          });
      }
      if (req.url.startsWith("/api/v1/me/meetings")) {
        const safe = err instanceof HttpError && /^(meeting_|dictation_|validation_error)/u.test(err.code);
        const status =
          typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode <= 599
            ? err.statusCode
            : 500;
        return reply
          .header("cache-control", "private, no-store")
          .status(status)
          .send({
            error: safe
              ? { code: err.code, message: err.message }
              : {
                  code: status === 400 ? "validation_error" : "meeting_unavailable",
                  message:
                    status === 400
                      ? "Check the selected meeting fields."
                      : "This meeting request cannot be completed.",
                },
          });
      }
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
            ...decision,
          },
        });
      }
      if (hasZodFastifySchemaValidationErrors(err)) {
        return reply.status(400).send({
          error: { code: "validation_error", message: "Request validation failed", details: err.validation },
        });
      }
      const status = typeof err.statusCode === "number" ? err.statusCode : 500;
      if (status < 500) {
        // better-auth APIError and Fastify client errors (rate limit, bad JSON, …)
        const code = err.body?.code ?? err.code ?? "error";
        const message = err.body?.message ?? err.message;
        return reply.status(status).send({ error: { code: String(code).toLowerCase(), message } });
      }
      req.log.error({ err }, "unhandled error");
      return reply.status(500).send({ error: { code: "internal", message: "Something went wrong" } });
    },
  );

  // ---------------------------------------------------------------- authorization coverage
  // Before any route below: records every route's config.authz and every undecided non-public 2xx. Strict
  // in tests (an undecided 2xx becomes a 500 and fails the suite); production and dev keep warn-and-record,
  // so a missed declaration degrades to a log line instead of an outage (T-02-15-03).
  const authz = installAuthz(app, { strict: env.NODE_ENV === "test" });

  registerViewer(app, env);
  // ---------------------------------------------------------------- health
  app.get(
    "/health",
    {
      config: { authz: "public" },
      schema: { tags: ["system"], response: { 200: HealthResponse, 503: HealthResponse } },
    },
    async (_req, reply) => {
      const [dbOk, redisOk] = await Promise.all([
        db.ping().then(
          () => "ok" as const,
          () => "error" as const,
        ),
        bus.ping().then(
          () => "ok" as const,
          () => "error" as const,
        ),
      ]);
      const status = dbOk === "ok" && redisOk === "ok" ? "ok" : "error";
      return reply.status(status === "ok" ? 200 : 503).send({
        status,
        version: API_VERSION,
        checks: { db: dbOk, redis: redisOk },
        filePreviewOrigin: env.OCW_FILE_PREVIEW_ORIGIN,
        appViewerOrigin: env.miniAppViewerOrigin,
      });
    },
  );

  // ---------------------------------------------------------------- module registry
  // Add a module: implement apps/api/src/modules/<name>/index.ts and add ONE line here.
  // Modules are mounted under /api/v1 unless they set `prefix`.
  // B3: owns the Device Link hub used by work-session.
  const deviceModule = createDeviceModule(core, {
    activeSessionsByDevice,
    invalidateUseBindings,
    ...(opts.deviceFrameMaxBytes ? { maxFrameBytes: opts.deviceFrameMaxBytes } : {}),
    ...(env.NODE_ENV === "test" && opts.accountSourcesRefreshMs
      ? { accountSourcesRefreshMs: opts.accountSourcesRefreshMs }
      : {}),
    ...(opts.runtimeManifest ? { runtimeManifest: opts.runtimeManifest } : {}),
  });
  const modelGateway = createModelGateway(core); // Phase 5: the only place a LanguageModel is built (P-04)
  // Phase 4: attachments (ADR-0015); 06.1: a Work Zone session's images follow the session (P-04).
  const artifactModule = createArtifactModule(core, {
    access: chatPublic.createConversationAccess(core),
    scopes: { work_session: createWorkSessionAttachmentScope(core) },
  });
  registerPublicDelivery(app, core, artifactModule.storage);
  // Phase 07.2: the approve-and-apply primitive (ADR-0023); memory (07.2), tool grants (07.5) and automations (07.6)
  // register their kinds on `approvals.service`.
  const approvals = createApprovalModule(core);
  // Phase 07.24 (D-01, D-02): the viewer-wide approvals inbox, read-only over the approval module's public interface.
  let advancedInbox: ReturnType<typeof createConnectorsModule>["advancedInbox"] | null = null;
  const approvalsInbox = createApprovalsInboxModule(core, {
    approvals: approvals.service,
    advancedConnections: () => advancedInbox,
  });
  // Phase 07.27 (D-21, D-22, D-36): the skill store, built once the approval module (where `skill.save` and
  // `skill.publish` register) and the artifact storage exist, and before the work-session module and the Agent Channel,
  // which both read skills through it.
  const skills = createSkillsModule(core, { approvals: approvals.service, storage: artifactModule.storage });
  // Phase 07.2: scoped memory files (MEM-01, MEM-02, MEM-07); proposals register on `approvals` (07.2-09).
  const memory = createMemoryService(core, { approvals: approvals.service });
  // Phase 07.5: per-tool approval policies; the catalog loader is injected (the module never imports bot-capabilities).
  const toolApproval = createToolApprovalModule(core, {
    approvals: approvals.service,
    loadCatalog,
    miniAppsAvailable: miniAppsAvailable(core),
    folders: folderApprovalPort({ core, hub: deviceModule.hub, permissions: createPermissionService(core) }),
  });
  // B3; 06.1: image bytes; 07.5-08: built before the Agent Channel, which serves its Work Zone proposals, and registers
  // the `work_zone.start` kind on `approvals`.
  const workSession = createWorkSessionModule(core, deviceModule.hub, {
    transferOrigin: currentTransferOrigin(core),
    storage: artifactModule.storage,
    approvals: approvals.service,
    ...(opts.botFileDeadlineMs ? { botFileDeadlineMs: opts.botFileDeadlineMs } : {}),
    ...(opts.botFileTransferIdleMs ? { botFileTransferIdleMs: opts.botFileTransferIdleMs } : {}),
    ...(opts.cloneLookup ? { cloneLookup: opts.cloneLookup } : {}),
    skills, // 07.27: a session's skill bundle and its skills view (07.27-13, -31)
  });
  // Phase 07.18 (D-09, PD-09): the device's account frames (usage readings now; Codex slots and sign-ins in 07.18-13)
  // go to the account-pool module, next to the work-session handler the hub already has.
  deviceModule.hub.setAccountHandler(createDeviceAccountHandler(core));
  // Phase 07.13: the Work Zone browser on members' devices (beside the bots' `browser` module); its device frames
  // (`browser.event`, live frames, sign-in loads) go to this module; 07.13-10: it serves the live view with the gateway's
  // origins.
  const workBrowser = createWorkBrowserModule(core, {
    hub: deviceModule.hub,
    allowedOrigins: clientOrigins,
    stopping: () => stopping,
    ...(opts.liveGraceMs ? { graceMs: opts.liveGraceMs } : {}),
  });
  deviceModule.hub.setBrowserHandler(workBrowser.deviceHandler);
  // Phase 07.8: bot sandboxes (D-02 (b), D-09, D-11); built before the Agent Channel, which serves the bots' sandbox
  // routes with its sandboxd client.
  const sandbox = createSandboxModule(core);
  // 07.25-26 (D-07, D-38): a deactivation removes the member's Saved files (rows in its transaction, objects after).
  core.savedFilesPurge = (tx, targetUserId) =>
    purgeSavedFilesOf(tx, { core, storage: artifactModule.storage }, targetUserId);
  // 07.8-14: the bots' browser contexts; sandboxd's `browser` events update them (host, crash, close).
  // 07.8-16: and serves the people's live view (frames from sandboxd, the gateway's origins, the activity phrase).
  const perms = createPermissionService(core);
  const chat = chatPublic.createChatModule(core, { readWorkCard: workSession.readWorkCard });
  const workspaceMcp = createOcwMcpModule(core, {
    perms,
    memory,
    handlers: {
      read: readWorkspace,
      files: createMcpFiles(memory),
      memory: createMcpMemory(memory),
      post: createMcpPost(chat),
      ask_agent: createMcpAskAgent(chat),
      tasks: createMcpTasks(perms),
      ...createMcpConnect({ perms }),
      search: createMcpSearch({
        memory,
        embeddings: createEmbeddingsClient(core.env),
        reranker: createRerankClient(core.env),
      }),
    },
  });
  registerMcpHttp(app, core, perms, workspaceMcp);
  deviceModule.hub.setWorkspaceMcp(createDeviceWorkspace(core, workSession, workspaceMcp));
  // Phase 07.42 (ADR-0117): a person's connected services inside their Work Zone sessions, over the same device links.
  const madeApps = createAppsModule(core, {
    perms,
    approvals: approvals.service,
    storage: artifactModule.storage,
  });
  const connectorCalls = createConnectorCallService(core);
  const appServices = createAppServicesModule(core, { perms, apps: madeApps.ctx, calls: connectorCalls });
  madeApps.servicesWith(appServices.port);
  const workConnectors = createWorkConnectorsModule(core, {
    sessions: workSession,
    connectorCalls,
    approvals: approvals.service,
    perms,
    apps: madeApps.workZone,
  });
  deviceModule.hub.setConnectorBridge(workConnectors.bridge);
  const browser = createBrowserModule(core, {
    mail: createSignInMail(core, perms),
    events: sandbox.events,
    client: sandbox.client,
    allowedOrigins: clientOrigins,
    stopping: () => stopping,
    ...(opts.liveGraceMs ? { graceMs: opts.liveGraceMs } : {}),
    activityPhrase: currentPhrase,
  });
  core.revokeMemberAuthority = browser.revokeMemberAuthority;
  // Phase 07.6 (ADR-0028): automations first, because the digest registers its action kind on their service. One
  // permission service for the four modules (stateless). Their jobs run on `core.jobs`.
  const miniApps = createMiniAppsModule(core, {
    perms,
    approvals: approvals.service,
    storage: artifactModule.storage,
    conversations: chatPublic.createConversationAccess(core),
  });
  core.inventoryTools = (tx, agentId, humanUserId) =>
    currentTurn(tx, perms, { agentId, humanUserId, conversationKind: "dm" }, core.env);
  registerPublicRoutes(app, miniApps.ctx);
  if (!workSession.proposals) throw new Error("the review of a mini app proposes Work Zone sessions");
  const appReview = createAppReviewModule({
    core,
    perms,
    apps: madeApps.ctx,
    sessions: workSession.readOnly,
    proposals: workSession.proposals,
  });
  const automation = createAutomationModule(core, {
    perms,
    approvals: approvals.service,
    modelGateway,
    memory,
    appReview: appReview.port,
  });
  madeApps.reviewWith(
    createAskForReview({ automations: automation.proposals, projects: workSession.proposals }),
  );
  // 07.25-14 (D-02, D-20): the one FileRef resolver; each root is decided by its owner module as the viewer.
  core.fileRefs = createFileRefResolver({
    core,
    scheduled: automation.scheduled,
    memory,
    sandbox,
    storage: artifactModule.storage,
    access: chatPublic.createConversationAccess(core),
  });
  // Phase 07.19 (ADR-0054): HR people, pay routes, terms and the HR agent; built before the Agent Channel, which later
  // serves the HR agent's tools (07.19-15), and its approval kinds register on `approvals` (07.19-08, -14, -17).
  // 07.20-12 (D-05): the time tick reads the online set before asking the team whether someone is around.
  // 07.21-03 (D-20, PD-03): ONE invitation service, shared by identity's routes and HR's invite step.
  const invitations = createInvitationService(identity);
  // 07.21-09 (D-24, PD-10): the receipt image route streams the recipient's upload from the attachments' storage.
  const hr = createHrModule(core, {
    approvals: approvals.service,
    online,
    invitations,
    storage: artifactModule.storage,
  });
  // Phase 07.4: members' own connector accounts; 07.26 (D-27): its proposals reach the Agent Channel's connector cards.
  const webResearch = createWebResearchModule(core);
  const connectors = createConnectorsModule(core, { approvals: approvals.service });
  advancedInbox = connectors.advancedInbox;
  const growth = createMemoryGrowthModule(core, {
    reactions: chatPublic.ownerReactionSignals,
    perms,
    automations: automation.proposals,
    memory,
    modelGateway,
    approvals: approvals.service,
    storage: artifactModule.storage,
  });
  core.growthGuard = growth.guard;
  // Phase 34-16: the `whatsapp.send` approval (a member's own WhatsApp sends only through it).
  const messaging = createMessagingModule(core, opts.messagingWorker, { approvals: approvals.service });
  const dictation = createDictationModule(core, { gateway: modelGateway });
  const modules: ApiModule[] = [
    createIdentityModule({
      identity,
      bus,
      invitations,
      jobs,
      db,
      audit,
      realtime,
      apiUrl: env.OCW_PUBLIC_API_URL,
      allowedOrigins,
      signInRatePerMinute: env.OCW_SIGNIN_RATE_LIMIT_PER_MINUTE,
      // Phase 07.45 (D-10): a new organization gets its built-in catalog right after setup commits.
      onOrganizationCreated: (organizationId) => enqueueCatalogSync(core, organizationId),
    }),
    createOrganizationModule(core, { approvals: approvals.service, confirmPrivateAction }), // 07.2: a unit deletion closes its gone approvals
    createRealtimeModule({ realtime, identity, allowedOrigins: clientOrigins, bus, online }),
    createSecretsModule(),
    chat, // B1
    createTransfersModule(core, modelGateway),
    createNotificationModule(core, { online }), // Phase 4: mentions, DMs, threads, @channel/@here (CHAT-08)
    createNoticeModule(core, approvals.service, opts.nativePushFixture), // 07.24-14: a person's own notices (D-05, D-07, D-09): list, count, one, state
    artifactModule,
    miniApps,
    madeApps,
    appServices, // ADR-0186: connected services inside mini apps
    appReview, // ADR-0186: what a mini app collects, looked into at night
    // 07.25-14: Files (D-02, D-07): Saved files and the file reference resolver
    createFilesModule(core, { memory, sandbox, storage: artifactModule.storage }),
    createSidebarModule(core), // ADR-0159: a person's open sections and groups of chats
    createPersonalExportModule(core, { memory, storage: artifactModule.storage }),
    webResearch,
    createSearchModule(core, {
      memory,
      storage: artifactModule.storage,
      modelLabel: (ref) => modelGateway.labelOf(ref),
    }),
    createModelGatewayModule(core, modelGateway), // Phase 5: AI chat models and ChatGPT plan status
    createMeetingsModule({ core, perms, memory, gateway: modelGateway, dictation: dictation.service }),
    dictation, // 07.13.1.1.5: dictation settings, language, transcription
    messaging,
    hr.module, // Phase 07.19: HR (built above)
    createAiChatModule(core, {
      gateway: modelGateway,
      webResearch,
      storage: artifactModule.storage,
      readWorkCard: workSession.readWorkCard,
    }),
    // B2; 07.2: a bot deletion closes its pending approvals; 07.8-11: and purges its sandbox; 07.8-28: its sessions;
    // 07.26-30 (D-45): and its fixed connector accounts with their secrets
    createAgentModule(core, {
      approvals: approvals.service,
      sandbox: sandbox.service,
      browser,
      connectors: { onBotDeleted: (tx, id) => onBotDeleted(core, tx, id) },
    }),
    // ADR-0187: what models each provider has, checked every day
    createProviderModelsModule(core, modelCheckPorts),
    // Phase 3.1: capabilities, bot policy, governance; 07.2-11: notes on files; 07.8-11: the Sandbox and Browser rows
    createBotCapabilitiesModule(core, { memory, sandbox: sandbox.service }),
    workspaceMcp,
    createMcpModule(core), // Phase 3.1: MCP server registry (D-13)
    connectors, // Phase 07.4: members' own connector accounts (D-01 … D-03, CONN-01 … CONN-03); built above
    skills, // Phase 07.27: the skill store (SKL-01 … SKL-07); built above
    // Phase 07.4: keys bots use by handle (D-04, CONN-05); 07.8 hardening: a private-host change re-pushes the sandbox
    // policy, as a settings change does.
    createKeychainModule(core, {
      imports: { profileMaxDays, storeImportedSignIns },
      resumeKeyUse: (tx, id) => resumeKeyUse(tx, core, toolApproval.service, id),
      onPrivateHostsChanged: (organizationId) => pushPolicy(core, sandbox.client, organizationId),
    }),
    createPluginsModule(core), // Phase 3.1: OpenClaw Marketplace (D-14)
    // B2; 06-10: model labels in persona history; 07.2-11: memory tools and memory files in the turn
    createAgentChannelModule(core, {
      messaging: messaging.service,
      delegation: approvals.service,
      miniApps: miniApps.ctx,
      webResearch,
      modelLabel: (ref) => modelGateway.labelOf(ref),
      memory,
      projectTools: workSession.projectTools,
      workZone: workSession.proposals, // 07.5-08: Work Zone proposals (D-03)
      // ADR-0181: after outside content, their words are read apart (ADR-0202: for a WhatsApp, always)
      startJudge: opts.startJudge ?? ((p) => judgeStart(core, modelGateway, p)),
      sendPick: opts.sendPick ?? ((p) => judgePick(core, modelGateway, p)),
      workSession, // 07.16-15: a bot's own Work Zone sessions, in its sponsor's name (PD-03)
      storage: artifactModule.storage, // 07.17.1.1 review IN-04: the one storage instance the file moves use
      automations: automation.proposals, // 07.6-12: natural-language automation proposals (AUTO-03)
      fanOut: automation.fanOut, // 07.17-16: a fan-out run opens one conversation per new item (AFO-02)
      watches: automation.watches, // ADR-0157: what a watch's check found
      // 07.24-31: the reminder tools (AGS2-05): reminders created for the owner, the owner's Scheduled list and Cancel
      reminders: {
        manage: automation.manage,
        readWorkStatus,
        settings: createAgentSettings(core, approvals.service, {
          hr: hr.settings,
          me: mySettings(core, perms, pulseByChat({ core, perms })),
          company: companySettings(core, perms),
          follow_ups: followUpsArea({ core, perms }),
        }), // ADR-0161: settings by chat, each area through its own module
        apps: madeApps.tools, // ADR-0173: the owner's mini apps
        sessions: workSession.sessionControl, // ADR-0129: the owner's existing Work Zone sessions
        create: automation.reminders.create,
        list: automation.scheduled.list,
        cancel: automation.scheduled.cancel,
      },
      records: createRecordWrites(core), // 07.6-14: compare-and-set writes to watched records (AUTO-04)
      hr: hr.agent, // 07.19-15: the HR agent's tools (D-30), offered to the organization's HR agent only
      toolApproval: toolApproval.service, // 07.5-11: the approval decision of every agent action (D-04)
      connectorProposals: connectors.proposals, // 07.26: proposals offered from connector cards (D-27)
      skills, // 07.27: skill reads and drafts, `/compact`, the conversation `/` menu (D-21, D-22)
      sandbox, // 07.8-05: the sandboxd client of the bots' sandbox routes
      events: sandbox.events, // 07.17.1.1.2-11: sandboxd's `process` events wake the tasks waiting on them
      ...(opts.browserBudgetsMs ? { browserBudgets: opts.browserBudgetsMs } : {}),
      ...(opts.sandboxBudgetsMs ? { sandboxBudgets: opts.sandboxBudgetsMs } : {}),
    }),
    deviceModule, // B3
    createLocalFoldersModule(core, {
      startSession: workSession.start,
      commandPermit: workSession.commandPermit,
      finishSession: workSession.finishFolder,
      hub: deviceModule.hub,
      approvals: approvals.service,
      storage: artifactModule.storage,
    }),
    // Phase 07.18: the subscription account pool (ADR-0044); the hub serves the ChatGPT slot commands (07.18-13).
    // D-12 (07.18-14): every pool change the bots see tells the cell to re-read its config, in the change's
    // transaction; removing a ChatGPT account for bots signs only that profile out in the cell (PD-25, E15).
    createAccountPoolModule(core, {
      hub: deviceModule.hub,
      onChange: (tx, change) => notifyCellOfPoolChange(core, tx, change),
    }),
    workSession, // B3 (built above)
    // Phase 07.18.1 (ADR-0057, D-01, D-05): the model proxy a proxy device's CLIs reach the providers through, on the
    // session's pool account; the work-session module answers whether a proxied session is live and on which account.
    createModelProxyModule(core, { sessions: workSession.proxyPort }),
    workBrowser.module, // Phase 07.13: the Work Zone browser (built above)
    workConnectors, // Phase 07.42: a prompt's connector calls, per viewer (built above)
    approvals.module, // Phase 07.2: approvals inbox and decisions (MEM-06)
    approvalsInbox, // Phase 07.24: every pending decision of the viewer, in one list (AGS2-01)
    growth.module,
    createMemoryModule(core, memory), // Phase 07.2: memory scopes, files and history (MEM-01, MEM-02, MEM-07)
    createAssistantImportModule(core, { memory, storage: artifactModule.storage }), // Phase 07.26: assistant imports
    toolApproval.module, // Phase 07.5: approval policies per tool (APPROVE-01)
    sandbox.module, // Phase 07.8: kill switch, settings, files, the events consumer (05, 11); packages from 18
    browser.module, // Phase 07.8-14: browser contexts (the bots' routes are the Agent Channel's)
    automation.module, // Phase 07.6: automations (AUTO-01 … AUTO-03)
    createBackgroundModule({ core, perms, memory, modelLabel: (ref) => modelGateway.labelOf(ref) }),
    createWatchedModule(core, { perms }), // Phase 07.6: watched records (AUTO-04)
    // Phase 07.6: the personal digest (AUTO-05), a `digest` automation
    createDigestModule(core, {
      perms,
      approvals: approvals.service,
      modelGateway,
      automation: automation.service,
    }),
    // Phase 07.6: Work Zone → project memory (AUTO-06)
    createWorkMemoryModule(core, { perms, approvals: approvals.service, memory, modelGateway }),
  ];
  for (const m of modules) {
    await app.register(async (scope) => m.register(scope as unknown as App), {
      prefix: m.prefix ?? "/api/v1",
    });
  }
  // On ready, every module's `register` has run. A JobsSchemaError (the migrate service has not run for this release)
  // fails `listen` / `ready`; main.ts prints it and exits.
  app.addHook("onReady", async () => {
    await workspaceMcp.start();
    await jobs.start();
    // Phase 07.45 (D-10): every organization's built-in catalog sync for this build, with the worker on only; never
    // awaited, so readiness never waits on it (the job is singleton per organization and build).
    if (env.OCW_JOBS_WORKER === "on") {
      void enqueueCatalogSyncForAll(core).catch((err: unknown) =>
        core.log.warn(
          { code: err instanceof Error ? err.name : "Error" },
          "catalog sync enqueue at start failed",
        ),
      );
    }
  });

  return {
    app,
    core,
    authz,
    deviceHub: deviceModule.hub,
    storage: artifactModule.storage,
    approvals: approvals.service,
    memory,
    toolApprovals: toolApproval.service,
    sandbox,
    browser,
    workSession,
    appReview,
    workspaceMcp,
    workBrowser,
    automation: { proposals: automation.proposals, reminders: automation.reminders },
    moduleNames: modules.map((m) => m.name),
    async close() {
      await app.close();
      poolHealth.close();
      // In-flight handlers finish (up to 8 s, inside closeWithGrace's 10 s) before the pool they use closes.
      await jobs.stop();
      for (const m of modules) await m.close?.();
      await Promise.allSettled([db.close(), authPool.end(), bus.close()]);
    },
  };
}
