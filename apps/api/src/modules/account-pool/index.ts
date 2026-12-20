import type { ApiModule, Core } from "../../core";
import { registerAccountPoolJobs } from "./keepalive";
import { previewAccountSourcesForDevices } from "./preview";
import { type AccountPoolDeps, registerAccountPoolRoutes } from "./routes";

export { announcePoolAlert, listPoolAlerts, poolAlertRecipients } from "./alerts";
export {
  type ChatgptServerSignIns,
  chatgptServerSignInKey,
  createChatgptServerSignIns,
} from "./chatgpt-server-sign-in";
export {
  CLAUDE_OAUTH,
  type ClaudeSignIns,
  claudeAuthorizeUrl,
  claudeSignInKey,
  createClaudeSignIns,
  exchangeClaudeCode,
  parsePastedCode,
} from "./claude-sign-in";
export {
  createDeviceAccountHandler,
  type DeviceAccountParts,
  defaultDeviceAccountParts,
} from "./device-frames";
export {
  createDeviceSignIns,
  DEVICE_SIGN_IN_SIGNAL,
  DEVICE_SIGN_IN_START_TIMEOUT_MS,
  type DeviceSignIns,
  deviceSignInKey,
} from "./device-sign-ins";
export { runTokenExpiryPass, type TokenExpiryResult } from "./expiry";
export {
  type CredentialHealthActor,
  type CredentialHealthResult,
  type CredentialHealthSource,
  type CredentialHealthUpdate,
  type PoolHealthPorts,
  recordTransientFailure,
  setCredentialHealth,
  type TransientFailureInput,
  type TransientFailureResult,
} from "./health";
export {
  keepAliveDue,
  keepAliveSingletonKey,
  keepAliveTick,
  type OrgKeepAliveResult,
  registerAccountPoolJobs,
  runOrgKeepAlive,
  SERVER_CHATGPT_KEEPALIVE_CRON,
  type ServerChatgptKeepAliveTickResult,
  serverChatgptKeepAliveKey,
  serverChatgptKeepAliveTick,
} from "./keepalive";
export {
  earliestPoolReset,
  everyAccountLimitedSentence,
  type LimitInput,
  type LimitResult,
  markLimited,
  markNeedsSignIn,
  type RecordUsageInput,
  recordUsage,
} from "./limits";
export { previewAccountSources, previewAccountSourcesForDevices } from "./preview";
export type { AccountPoolDeps } from "./routes";
export { cooldownUntil } from "./select";
export {
  type AccountPoolPort,
  createAccountPoolPort,
  getPoolAccount,
  noAccountSentence,
  type PoolConsumer,
  previewProxyAccount,
  type SelectAccountInput,
  type SelectAccountResult,
  type StoredSessionAccount,
  selectAccount,
  servesConsumer,
  storedSessionAccount,
  usableFor,
} from "./selection";
export {
  keepAliveServerChatgpt,
  type PoolAccountTarget,
  PoolCredentialUnavailableError,
  type PoolCredentialUnavailableReason,
  poolCredentialStore,
  poolRefreshLockKey,
  type ServerChatgptKeepAliveOutcome,
  serverChatgptAccessToken,
} from "./server-chatgpt";
export { applySlotsSync, type SlotsSyncOptions, type SlotsSyncResult } from "./slots";
export {
  addClaudeToken,
  credentialExpiry,
  insertPoolAccount,
  listPoolAccounts,
  loadPoolPolicy,
  loadPoolView,
  lockPool,
  type NewPoolAccount,
  type PoolAccountRow,
  type PoolChange,
  type PoolDevice,
  type PoolPorts,
  poolAccountStatus,
  poolDevices,
  removeCellProfiles,
  removePoolAccount,
  reorderPool,
  type TokenWriteOptions,
  tokenExpiry,
  toPoolAccount,
  updatePoolAccount,
  updatePoolPolicy,
} from "./store";
export {
  openPoolChatgptBundle,
  openPoolToken,
  poolTokenAad,
  replacePoolToken,
  sealPoolChatgptBundle,
  sealPoolToken,
} from "./tokens";

/**
 * account-pool module (Phase 07.18, D-01, D-02, D-10, D-13; ADR-0044): the organization's pool of Claude and ChatGPT
 * subscription accounts, one per provider, with its strategy, order and per-account status. It owns
 * `app.account_pool_accounts` and `app.account_pool_policies`, and the only seal and open of Claude setup-tokens
 * (`tokens.ts`, secret kind `pool_token`, AAD `<orgId>:account_pool:<accountId>`). A token is written once and never
 * returned by any route, audit row or log line.
 *
 * Routes (all `authz: user`, `provider.manage`, `cache-control: no-store`): GET `/account-pool`, POST
 * `/account-pool/claude/accounts`, PATCH and DELETE `/account-pool/accounts/:id` (removal is soft, PD-25), PUT
 * `/account-pool/:provider/order` and PUT `/account-pool/:provider/policy`. Every write is audited `account_pool.*` in
 * its transaction and reported to `deps.onChange` there. GET `/account-pool/preview?deviceId=` (07.18-09, PD-19) is the
 * one member route: any member who may use the device sees what a new session there would run on, without labels.
 * Selection for Work Zone sessions is `selection.ts` (`createAccountPoolPort`).
 *
 * 07.18-13 (D-02, D-10, PD-11, PD-25): POST `/account-pool/chatgpt/device-sign-ins`, GET and DELETE
 * `/account-pool/chatgpt/device-sign-ins/current?deviceId=` sign a ChatGPT account in on a service device
 * (`device-sign-ins.ts`); the device's `accounts.sync` keeps its slot rows in step (`slots.ts`), a slot no admin started
 * arriving disabled; removing a slot account sends `account.logout` to its device.
 *
 * 07.18-19 R3.1: POST `/account-pool/claude/sign-ins` and `/account-pool/claude/sign-ins/complete` ("Connect a Claude
 * account", `claude-sign-in.ts`) run the `claude setup-token` flow: the PKCE verifier in Redis (10 min, GETDEL, bound
 * to the admin and the organization), the exchange through the egress guard, the token sealed by `addClaudeToken` or
 * `updatePoolAccount`. R3.2: a device sign-in also runs on a laptop the admin may use (`device.use`).
 *
 * 07.18.1 (D-03, D-08, ADR-0057): POST `/account-pool/chatgpt/server-sign-ins` and
 * `/account-pool/chatgpt/server-sign-ins/complete` ("Connect a ChatGPT account for the Work Zone",
 * `chatgpt-server-sign-in.ts`) run the server's own Sign in with ChatGPT (the members' client, ADR-0017) for a
 * `server_chatgpt` account: the flow in Redis (10 min, GETDEL, bound to the admin and the organization), plan usage
 * required, the token bundle sealed as a `pool_token` with the pool AAD. The server is its only holder and refresher.
 */
export function createAccountPoolModule(core: Core, deps: AccountPoolDeps = {}): ApiModule {
  return {
    name: "account-pool",
    register(app) {
      registerAccountPoolRoutes(app, core, deps);
      // 07.18.1 (D-12): the one preview rule behind `GET /devices` and the `account.sources` frame.
      deps.hub?.setAccountSourcesProvider(previewAccountSourcesForDevices);
      // Review pool WR-01: the server's own health changes (a dead refresh, a proxy's cooldown, the expiry pass, a
      // keep-alive, a cooldown's end) reach the proxy devices too, not only an admin's edit.
      const hub = deps.hub;
      if (hub) core.poolHealth?.onChanged((organizationId) => hub.pushAccountSources(organizationId));
      // 07.13.1.1.1 (D-06, D-07): the bots' 6-hourly keep-alive and the daily token expiry pass. Workers and ticks
      // register here, before `core.jobs` starts (onReady).
      registerAccountPoolJobs(core);
    },
  };
}
