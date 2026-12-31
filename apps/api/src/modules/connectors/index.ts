import type { ApiModule, Core } from "../../core";
import type { ApprovalService } from "../approval";
import { createPermissionService } from "../organization";
import { registerAccountManageRoutes } from "./account-routes";
import { type AdvancedInboxSource, createAdvancedInbox } from "./advanced/inbox";
import { registerAdvancedJobs } from "./advanced/jobs";
import { registerAdvancedKeys } from "./advanced/key-routes";
import { registerAdvancedSignIn } from "./advanced/signin-routes";
import { registerAdvancedWaiters } from "./advanced/waiter-routes";
import { registerBotAccountRoutes } from "./bot-account-routes";

export {
  type AccountCandidate,
  type AccountPick,
  type AccountPickRefusal,
  accountCallNames,
  accountChoiceTie,
  accountName,
  type PickAccountInput,
  pickAccount,
} from "./account-choice";
export {
  type AccountOffer,
  accountAudienceOf,
  accountCandidates,
  accountCovers,
  accountEntryFor,
  accountInAudience,
  accountOffers,
  accountPeople,
  clearAccounts,
  describeAccounts,
  SHARED_ACCOUNT_TARGETS_MAX,
  type SharedAccountAudience,
  storeSharedAccount,
  whoCanUse,
} from "./account-store";
export {
  type BotAccountPermission,
  type BotConnectionSummary,
  botAccountSetup,
  botConfigurerName,
  botConnectionFor,
  botReconnectSentence,
  connectBotSecret,
  disconnectBotAccount,
  mayConfigureBotAccount,
  onBotDeleted,
  setBotAccountMode,
  startBotOAuth,
  testBotAccount,
} from "./bot-accounts";
export {
  type AccountFilter,
  type AccountReference,
  type BotTurnPrincipal,
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorCallAudit,
  type ConnectorCallFailure,
  type ConnectorCallOutcome,
  type ConnectorCallService,
  type ConnectorPrincipal,
  connectorFailureOf,
  createConnectorCallService,
  custodiesOf,
  type MiniAppPrincipal,
  type ResolvedCallAccount,
  surfaceOf,
  type WorkPromptPrincipal,
} from "./call-service";
export { recoveryConnections } from "./recovery";

import { registerOrgConnectionRoutes } from "./org-routes";
import { registerProposalRoutes } from "./proposal-routes";
import { type ConnectorProposals, registerProposals } from "./proposals";
import { registerRegistryMirror } from "./registry-mirror";
import { registerConnectorRoutes } from "./routes";

export {
  type AccessToken,
  type AccountKey,
  accessTokenFor,
  accountAad,
  accountLockKey,
  accountVersionOf,
  BotAccountChangedError,
  type BotConnectionKey,
  botConnectionAad,
  botCredentialHeld,
  type ConnectionKey,
  ConnectorTokenUnavailableError,
  type CredentialKey,
  connectionAad,
  connectionStatusFor,
  credentialKeyOf,
  credentialReference,
  credentialStatusFor,
  disconnectBotConnection,
  disconnectOrg,
  forceRefresh,
  isAccountKey,
  isBotKey,
  isOrgKey,
  keyCustody,
  markNeedsReconnect,
  type OrgConnectionKey,
  orgAccountServer,
  orgConnectionAad,
  reconnectReasonOf,
  roomForOwnAccount,
  storeOrgConnection,
  touchConnection,
  touchCredential,
} from "./credentials";
export { orgCredentialSentence } from "./flow";
export {
  callInventory,
  callTool,
  listTools,
  type McpAuth,
  McpUpstreamError,
  stripControl,
} from "./mcp-client";
export * from "./proposals";
export { accountAudience, activeShare, readersOf } from "./shares";

/**
 * connectors module (Phase 07.4, D-01 … D-03, D-07 item 4; CONN-01 … CONN-03): the member side of per-member
 * connectors. Members connect their own account (OAuth through the API's own callback, or a key pasted once), the
 * credential is sealed per member and refreshed serially, a dead grant asks to reconnect, and a disconnect revokes at
 * the provider. The first connection probes the server's tools API-side.
 *
 * Phase 07.14 (D-02, D-05 … D-08): the same custody for a second principal, the organization. An admin (`mcp.manage`)
 * connects an `org_oauth` server's shared account once through the same callback; it is sealed for the organization
 * (`orgConnectionAad`), refreshed serially (`orgRefreshLockKey`), and revoked at the provider on Disconnect.
 *
 * Routes (under /api/v1): GET `/connectors` (member-mode servers only), POST `/connectors/:id/connect`,
 * PUT `/connectors/:id/secret`, DELETE `/connectors/:id/connection` (`connector.connect`); POST
 * `/connectors/:id/probe` (`mcp.manage`: the caller's own connection, or the organization's for an org mode);
 * POST `/connectors/:id/org-connection/connect`, DELETE `/connectors/:id/org-connection` (`mcp.manage`); public GET
 * `/connectors/oauth/callback` and `/connectors/oauth/client-metadata.json`; GET/POST `/member-account-shares`,
 * GET `/member-account-shares/preview`, DELETE `/member-account-shares/:id`.
 *
 * For the connector proxy (07.4-11/12, 07.14-08): `credentialKeyOf`, `accessTokenFor`, `forceRefresh`,
 * `markNeedsReconnect`, `credentialStatusFor`, `touchCredential` (both principals), `connectionStatusFor`,
 * `touchConnection`, `activeShare`.
 *
 * Phase 07.26 (D-27 … D-31, D-58; AGS4-05, AGS4-06): member proposals (`proposals`, a service the agent channel's
 * connector cards use; its routes) and a bot's fixed account (its routes), registered once here; filled by 07.26-15,
 * -16, -29 and -30. For the proxy and the turn (07.26-16): `botConnectionFor` (the bot's fixed account in use),
 * `mayConfigureBotAccount` (D-30), `credentialKeyOf(…, { botAccount })` and the bot arm of every credential function.
 */
export function createConnectorsModule(
  core: Core,
  deps: { approvals: ApprovalService },
): ApiModule & { proposals: ConnectorProposals; advancedInbox: AdvancedInboxSource } {
  const perms = createPermissionService(core);
  const proposals = registerProposals(core, { perms, approvals: deps.approvals });
  // 07.41-11 (D-04, R-07): the hourly registry mirror; nothing is scheduled when the registry is off.
  const registryMirror = registerRegistryMirror(core);
  registerAdvancedJobs(core);
  return {
    name: "connectors",
    proposals,
    advancedInbox: createAdvancedInbox(core),
    register(app) {
      registerAdvancedWaiters(app, core);
      registerAdvancedKeys(app, core, perms);
      registerAdvancedSignIn(app, core, perms);
      if (registryMirror) {
        // After the job runtime started (root hooks run first): a worker that never synced starts at once.
        app.addHook("onReady", async () => {
          await registryMirror.start();
        });
        app.addHook("onClose", async () => {
          registryMirror.stop();
          await registryMirror.settled();
        });
      }
      registerConnectorRoutes(app, core, perms);
      registerOrgConnectionRoutes(app, core, perms);
      registerProposalRoutes(app, core, { perms, approvals: deps.approvals });
      registerBotAccountRoutes(app, core, { perms });
      // 07.40-16 (D-06): change, revoke, disconnect and "who can use X" for connector accounts.
      registerAccountManageRoutes(app, core, perms);
    },
  };
}

export {
  type AccountReaders,
  type AccountUse,
  orgAccountHolds,
  type ResolvedAccount,
  resolveAccount,
} from "./account-resolve";
// Phase 07.41 (D-02): what the connect pipeline needs from this module (agent-channel never imports OAuth internals).
export { decideAccountAudience } from "./account-rights";
export {
  changeAccountAudience,
  createSharedAccount,
  disconnectSharedAccount,
  revokeAccountTarget,
} from "./account-store";
export {
  adminNoticeViews,
  adminTurnOnView,
  advancedEnabled,
  memberAdvancedView,
} from "./advanced/card-views";
export { type AdvancedInboxSource, createAdvancedInbox } from "./advanced/inbox";
export { createAdvancedJobs } from "./advanced/jobs";
export { ensureAdvancedRequest } from "./advanced/requests";
export { isUnreviewedProviderServer, mayUseUnreviewed } from "./advanced/servers";
export { installedStart, startAdvancedSignIn } from "./advanced/signin-routes";
export { advancedWayIn, attachAdvancedWaiter, releaseAtTap } from "./advanced/way-in";
export * from "./api-drafts";
export * from "./api-edit";
export * from "./api-host";
export * from "./api-oauth";
export * from "./api-run";
export * from "./api-save";
export * from "./api-versions";
export * from "./catalog-rules";
export * from "./connect-api";
export { memberAccounts, storeConnection } from "./credentials";
export { connectorFiles } from "./files";
export { refuseMeeting } from "./meeting-protocol";
export { meetingSource } from "./meeting-source";
export { providerToolkits } from "./providers/catalog";
export { matchToolkits } from "./providers/toolkit-match";
export type { ProviderToolkit } from "./providers/types";
export {
  markSigninKind,
  REGISTRY_MIRROR_LIMITS,
  type RegistryMirrorEntry,
  type RegistryMirrorHit,
  type RegistryMirrorSearch,
  type RegistryMirrorStatus,
  type RegistrySigninKind,
  registryMirrorEntry,
  registryMirrorStatus,
  searchRegistryMirror,
  syncRegistryMirror,
} from "./registry-mirror";
export {
  type AcceptedTemplate,
  acceptTemplate,
  isSafeTemplateValue,
  substituteTemplate,
  type TemplateRow,
  type TemplateUrl,
  type TemplateVariable,
  type TemplateVariableView,
  templateHost,
  templateVariablesView,
} from "./registry-template";
export { connectorNotesFor } from "./sheet";
