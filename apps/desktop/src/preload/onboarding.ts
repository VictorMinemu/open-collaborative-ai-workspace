// Preload for the bundled onboarding page (local file, no remote content).

import { contextBridge, ipcRenderer } from "electron";
import { Channels } from "../shared/channels";
import { EnrollArgs, EnrollResult, PairingCodeArgs, parseArgs } from "../shared/ipc";

contextBridge.exposeInMainWorld(
  "ocwOnboarding",
  Object.freeze({
    defaults: (): Promise<unknown> => ipcRenderer.invoke(Channels.onboardingDefaults),
    status: (): Promise<unknown> => ipcRenderer.invoke(Channels.onboardingStatus),
    checkServer: (input: { webUrl: string; apiUrl?: string }): Promise<unknown> =>
      ipcRenderer.invoke(Channels.onboardingCheckServer, {
        webUrl: String(input.webUrl),
        ...(input.apiUrl ? { apiUrl: String(input.apiUrl) } : {}),
      }),
    enroll: async (input: EnrollArgs): Promise<EnrollResult> =>
      parseArgs(
        EnrollResult,
        await ipcRenderer.invoke(Channels.onboardingEnroll, parseArgs(EnrollArgs, input)),
      ),
    pairingCode: async (action: PairingCodeArgs): Promise<boolean> =>
      (await ipcRenderer.invoke(Channels.onboardingPairingCode, parseArgs(PairingCodeArgs, action))) === true,
    finish: (skipPairing: boolean): Promise<unknown> =>
      ipcRenderer.invoke(Channels.onboardingFinish, { skipPairing: skipPairing === true }),
    updateAction: (action: string): Promise<unknown> =>
      ipcRenderer.invoke(Channels.onboardingUpdateAction, String(action)),
    retryRuntime: (): Promise<unknown> => ipcRenderer.invoke(Channels.onboardingRetryRuntime),
    onStatus: (callback: (status: unknown) => void): void => {
      ipcRenderer.on(Channels.statusChanged, (_e, s: unknown) => callback(s));
    },
  }),
);
