import type { RedisBus } from "../../lib/redis";
import { registerPrivateActions } from "./private-action";

export {
  confirmPrivateAction,
  installedMemberRequest,
  privatePerson,
  withPrivateSession,
} from "./private-action";

import type { TenantDb } from "@ocw/db";
import type { ApiModule } from "../../core";
import type { Jobs } from "../../lib/jobs";
import type { AuditService } from "../audit";
import type { RealtimeService } from "../realtime";
import { type InvitationService, registerInvitationRoutes } from "./invitations";
import { registerPasswordRoutes } from "./password";
import { registerProfileRoutes } from "./profile";
import { registerIdentityRoutes } from "./routes";
import type { IdentityService } from "./service";
import { registerSessionRoutes } from "./sessions";

export { type Auth, createAuth } from "./auth";
export { createInvitationService, type InvitationService } from "./invitations";
export { auditVia, type IdentityResult, IdentityService } from "./service";
/** 07.24 (D-32): the one read path for the person's zone (reminders, scheduled tasks, the digest, agent turns). */
export { personTimeZone, setPersonTimeZone } from "./time-zone";

/**
 * Mounts /api/v1/{setup,me,me/time-zone,me/appearance,me/sessions,me/password,me/profile,password-reset,invitations} and the
 * better-auth allowlist under /api/auth. 07.21-03 (D-20, PD-03, PD-04): the invitation service is built once by the app and shared with HR
 * (which invites a confirmed hire); the accept route enqueues `hr.onboarding_start` on `jobs` beside `member.joined`.
 */
export function createIdentityModule(deps: {
  identity: IdentityService;
  invitations: InvitationService;
  jobs: Pick<Jobs, "sendInTx">;
  db: TenantDb;
  bus: RedisBus;
  audit: AuditService;
  realtime: RealtimeService;
  apiUrl: string;
  allowedOrigins: ReadonlySet<string>;
  signInRatePerMinute?: number;
  /** Phase 07.45 (D-10): after `POST /api/v1/setup` created the organization (see `IdentityRouteDeps`). */
  onOrganizationCreated?: (organizationId: string) => Promise<void>;
}): ApiModule {
  return {
    name: "identity",
    prefix: "",
    register: (app) => {
      registerIdentityRoutes(app, deps);
      registerSessionRoutes(app, deps);
      registerPasswordRoutes(app, deps);
      registerPrivateActions(app, deps);
      registerProfileRoutes(app, deps);
      registerInvitationRoutes(app, deps);
    },
  };
}
