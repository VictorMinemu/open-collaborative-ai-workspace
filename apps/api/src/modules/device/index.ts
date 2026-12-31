import type { RuntimeCompatibilityManifest } from "@ocw/contracts";
import type { ApiModule, Core } from "../../core";
import type { activeSessionsByDevice } from "../work-session";
import { defaultRuntimeDistDir, RuntimeDistStore, registerRuntimeDistRoutes } from "./distribution";
import { DeviceHub } from "./hub";
import { registerDeviceLink } from "./link";
import { registerPromptOrigins } from "./prompt-origin";
import { registerDeviceRoutes } from "./routes";
import type { OfflineCheck } from "./session-reconciliation";
import { registerDeviceTokenRoute } from "./token";

export {
  type DeviceAccess,
  deviceControllerFloor,
  deviceModeCap,
  type GrantRow,
  isRevokedPrincipal,
  liveScratchSessions,
  loadDeviceAccess,
  lostDeviceAccess,
  type ProjectGrantRow,
  projectModeCap,
} from "./access";
// 07.17.1.1 PD-05: the Device Link and the file transfer route authenticate a device JWT with the same check.
export {
  assertCurrentDeviceAuthority,
  authenticateDeviceJwt,
  DeviceAuthorityLost,
  deviceJwtOnly,
  isVerifiedDeviceSocket,
  sendDeviceReply,
  type VerifiedDeviceHttp,
  type VerifiedDeviceSocket,
  withDeviceSocket,
} from "./auth";
export { nextDeliveryId, SENT_TOO_OFTEN } from "./delivery-id";
export { listGrants, loadGrants } from "./grants";
export {
  ACCOUNT_SOURCES_REFRESH_MS,
  type AccountSourcesProvider,
  type BrowserSendResult,
  type CatalogCredentialSigner,
  CommandUndeliverableError,
  type DeviceAccountHandler,
  type DeviceBrowserHandler,
  type DeviceCommandRow,
  DeviceHub,
  type DeviceRef,
  type DeviceSessionHandler,
  type DeviceTerminalHandler,
  type DeviceWorkspaceFactory,
  type DeviceWorkspaceRelay,
  type EnqueueCommand,
  type FileAckWaiter,
  type FileCommandAck,
  frameFits,
  type RuntimePolicySource,
  type SendResult,
} from "./hub";
export { looksAbsolute, sanitizeAnnouncements } from "./link";
export { endFolderSharing, shareFolderWithMembers } from "./project-grants";
export { bindPromptOrigin, consumePromptOrigin } from "./prompt-origin";
export { currentDeviceRelay, DeviceRelay, deviceRelay } from "./relay";
export { deviceFacts, folderSharing, normalizePairingCode, toDevice } from "./routes";
export { consumeSessionEditorIntent, issueSessionEditorIntent } from "./session-files";
export { bearerValue, looksLikeJwt } from "./token";

export interface DeviceModule extends ApiModule {
  /** Public interface for the work-session module: command queue, presence, diff relay. */
  hub: DeviceHub;
}

/**
 * device module: pairing (enrollment codes and device-code pairing → device tokens), the device-token → device-JWT
 * exchange, devices list/rename/share/revoke, projects announced by devices, the Device Link `GET /runtime/ws`
 * (mounted at the root), and the Local Runtime distribution (07.12-06: the public `GET /api/v1/runtime/version`,
 * `/bundle`, `/bundle.sha256`, `/install.sh` and, 07.17.1-03, `/npm-shrinkwrap.json`, see `distribution.ts`). One
 * `RuntimeDistStore` per API process reads the dist directory (07.17.1 PD-15).
 */
export function createDeviceModule(
  core: Core,
  opts: {
    maxFrameBytes?: number;
    accountSourcesRefreshMs?: number;
    runtimeManifest?: RuntimeCompatibilityManifest;
    activeSessionsByDevice: typeof activeSessionsByDevice;
    invalidateUseBindings: typeof import("../keychain").invalidateUseBindings;
  },
): DeviceModule {
  const graceEnv = Number(process.env.OCW_DEVICE_OFFLINE_GRACE_MS);
  const runtimeDist = new RuntimeDistStore(
    core.env.OCW_RUNTIME_DIST_DIR ?? defaultRuntimeDistDir(),
    core.log,
  );
  const hub = new DeviceHub({
    db: core.db,
    bus: core.bus,
    realtime: core.realtime,
    audit: core.audit,
    log: core.log,
    // 07.17.1 PD-15: the same store the distribution routes read.
    runtimeDist,
    // 07.18.1 (D-04, D-12): the catalog credential of `account.sources`.
    proxyTokens: core.identity,
    ...(Number.isFinite(graceEnv) && graceEnv > 0 ? { offlineGraceMs: graceEnv } : {}),
    ...(opts.maxFrameBytes ? { maxFrameBytes: opts.maxFrameBytes } : {}),
    ...(opts.accountSourcesRefreshMs ? { accountSourcesRefreshMs: opts.accountSourcesRefreshMs } : {}),
    ...(opts.runtimeManifest ? { runtimeManifest: opts.runtimeManifest } : {}),
  });
  return {
    name: "device",
    prefix: "",
    hub,
    register(app) {
      const checkOffline: OfflineCheck = async (device) => {
        const handler = hub.sessionHandler;
        if (!handler) throw new Error("Work Zone service unavailable");
        await handler.onOffline(device);
      };
      core.jobs.work("device.reconcile_sessions", checkOffline);
      registerDeviceLink(app, core, hub);
      app.register(
        async (scope) => {
          registerDeviceRoutes(
            scope as typeof app,
            core,
            hub,
            opts.invalidateUseBindings,
            opts.activeSessionsByDevice,
            checkOffline,
          );
          registerDeviceTokenRoute(scope as typeof app, core);
          registerPromptOrigins(scope as typeof app, core);
          registerRuntimeDistRoutes(scope as typeof app, core, runtimeDist);
        },
        { prefix: "/api/v1" },
      );
    },
    async close() {
      await hub.closeAll();
    },
  };
}

export { checkDeviceHttp, deviceStreamGuard, withDeviceHttp } from "./http-authority";
