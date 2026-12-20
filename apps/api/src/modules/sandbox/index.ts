import { type Tx, tenantOf } from "@ocw/db";
import type { ApiModule, Core } from "../../core";
import type { AuditService } from "../audit";
import { createPermissionService, type PermissionService } from "../organization";
import { createSandboxdClient, type SandboxdClient, withPolicyRecovery } from "./client";
import { createSandboxEventsConsumer, type SandboxEventsConsumer } from "./events";
import { createPersonFiles, type SandboxPersonFiles } from "./person-files";

export { filesBotFor } from "./files";

import { registerSandboxPeopleRoutes } from "./routes";
import {
  type Availability,
  type ConfinedKind,
  killSandboxes,
  loadSandboxPolicy,
  markPurgePending,
  markState,
  purgeBot,
  reserveSandbox,
  resumeSandboxes,
  sandboxAvailable,
  touchSandbox,
} from "./service";
import { loadOrgPolicy } from "./settings";

export {
  createSandboxdClient,
  type SandboxdCallOptions,
  type SandboxdClient,
  SandboxdRefusedError,
  SandboxdUnavailableError,
  withPolicyRecovery,
} from "./client";
export {
  createSandboxEventsConsumer,
  type PassResult,
  SANDBOX_EVENTS_LOCK_KEY,
  type SandboxEventHandler,
  type SandboxEventsConsumer,
  type SandboxEventType,
} from "./events";
export { applyInstalls, desiredPackagesFor } from "./packages";
export {
  createPersonFiles,
  type PersonFilesActor,
  type SandboxFileRef,
  type SandboxPersonFileRead,
  type SandboxPersonFileStat,
  type SandboxPersonFiles,
} from "./person-files";
export {
  type Availability,
  type AvailabilityRefusal,
  type ConfinedKind,
  ensureSandbox,
  loadSandboxBot,
  loadSandboxPolicy,
  markState,
  reserveSandbox,
  type SandboxContainer,
  sandboxAvailable,
  touchSandbox,
} from "./service";
export { pushPolicy } from "./settings";

/**
 * The Sandbox module (07.8-05; SBX-02, SBX-05; D-02 (b), D-09, D-11, D-12): the bots' sandboxes as a Control Plane
 * service. The API decides and audits every call before sandboxd sees it (C-01): the resolver for the agent acting for
 * the human, the organization switch and kill state, the bot's switch, then the cap. sandboxd is reached only through
 * `client` (`OCW_SANDBOX_URL` + `OCW_SANDBOX_TOKEN`); without them `client` is null and nothing runs.
 *
 * Routes (people, `/api/v1`): `POST /sandbox/kill`, `POST /sandbox/resume` (this plan); the sandbox packages
 * (`/sandbox/packages*`, 07.8-18); the bots' routes live in the Agent Channel (`agent-channel/sandbox.ts`).
 */

export interface SandboxService {
  /** sandboxd is configured (`OCW_SANDBOX_URL` and its token); without it nothing runs (`service_down`). */
  configured: boolean;
  /** The organization's settings (switch, egress, caps, kill state). */
  loadPolicy: typeof loadSandboxPolicy;
  /** The one combined availability decision (resolver, switch, kill, per-bot switch). */
  sandboxAvailable(
    tx: Parameters<typeof sandboxAvailable>[0],
    p: { agentId: string; userId: string },
    kind: ConfinedKind,
  ): Promise<Availability>;
  reserveSandbox: typeof reserveSandbox;
  markState: typeof markState;
  touch: typeof touchSandbox;
  kill(tx: Parameters<typeof killSandboxes>[0], actor: { userId: string }): Promise<{ changed: boolean }>;
  resume(tx: Parameters<typeof resumeSandboxes>[0], actor: { userId: string }): Promise<{ changed: boolean }>;
  /**
   * 07.8-11 (D-01, R11): called in a bot deletion's transaction. The bot's containers become a pending purge; after the
   * commit sandboxd is asked to remove them (and the workspace); a failure stays pending and the events consumer retries.
   */
  onBotDeleted(tx: Tx, agentId: string): Promise<void>;
}

export interface SandboxModule {
  module: ApiModule;
  service: SandboxService;
  /** null when `OCW_SANDBOX_URL` is not configured. */
  client: SandboxdClient | null;
  /**
   * The sandboxd events consumer (07.8-11), null without sandboxd. Started with the module (not under NODE_ENV=test,
   * where tests drive their own consumers); other modules register handlers with `onEvent` (07.8-14: `browser`).
   */
  events: SandboxEventsConsumer | null;
  /**
   * 07.25-05 (D-02, D-03, D-31): a bot's sandbox files read as a person without a request, decided exactly like the
   * people's Sandbox tab (`sandbox.files`), asleep or awake; the only way another module reads them as a person. null
   * when sandboxd is not configured.
   */
  personFiles: SandboxPersonFiles | null;
}

export function createSandboxModule(
  core: Core,
  deps: { perms?: PermissionService; audit?: AuditService; client?: SandboxdClient | null } = {},
): SandboxModule {
  const perms = deps.perms ?? createPermissionService(core);
  const audit = deps.audit ?? core.audit;
  const raw =
    deps.client !== undefined
      ? deps.client
      : core.env.OCW_SANDBOX_URL && core.env.OCW_SANDBOX_TOKEN
        ? createSandboxdClient({ url: core.env.OCW_SANDBOX_URL, token: core.env.OCW_SANDBOX_TOKEN })
        : null;
  // sandboxd forgets every policy when it restarts and then refuses to start anything (`policy_missing`): every caller
  // of this module's client gets the organization's current policy pushed and its call retried once.
  const client = raw
    ? withPolicyRecovery(raw, (organizationId) => loadOrgPolicy(core, organizationId))
    : null;
  /** Organizations with a purge that failed in this process; the consumer retries them on every pass. */
  const pendingPurges = new Set<string>();
  const events = client ? createSandboxEventsConsumer(core, { client, pendingPurges }) : null;
  const personFiles = client ? createPersonFiles(core, client, perms) : null;
  const service: SandboxService = {
    configured: client !== null,
    loadPolicy: loadSandboxPolicy,
    sandboxAvailable: (tx, p, kind) => sandboxAvailable(tx, perms, p, kind),
    reserveSandbox,
    markState,
    touch: touchSandbox,
    kill: (tx, actor) => killSandboxes(tx, audit, actor),
    resume: (tx, actor) => resumeSandboxes(tx, audit, actor),
    async onBotDeleted(tx, agentId) {
      if (!client) return;
      await markPurgePending(tx, agentId);
      const { organizationId, afterCommit } = tenantOf(tx);
      // Not awaited: the deletion answers at once; sandboxd's answer only decides whether the purge stays pending.
      afterCommit(() => {
        void purgeBot(core, client, organizationId, agentId).then((done) => {
          if (!done) pendingPurges.add(organizationId);
        });
      });
    },
  };
  return {
    service,
    client,
    events,
    personFiles,
    module: {
      name: "sandbox",
      register(app) {
        registerSandboxPeopleRoutes(app, core, { perms, client });
        if (events && core.env.NODE_ENV !== "test") events.start();
      },
      async close() {
        await events?.stop();
      },
    },
  };
}
export { privateBrowserStep } from "./client";
