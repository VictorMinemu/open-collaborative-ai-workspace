import { AsyncLocalStorage } from "node:async_hooks";

/** ADR-0150: the claim of the tool call being served, on its way to the API and back. No OpenClaw types here. */

/** Same value as contracts `CHAT_CONSENT_HEADER` (parity: chat-permission.test.ts). */
export const CHAT_CONSENT_HEADER = "x-ocw-chat-consent";

export type ConsentStore = { claim: string; outcome: string | null };
export const consentStore = new AsyncLocalStorage<ConsentStore>();

/** The claim of the tool call being served, for the API client. */
export const consentHeader = (): Record<string, string> => {
  const claim = consentStore.getStore()?.claim;
  return claim ? { [CHAT_CONSENT_HEADER]: claim } : {};
};

/** What the API answered about the claim. Only a successful response can say that something was applied. */
export function noteConsent(response: { ok: boolean; headers?: Headers }): void {
  const store = consentStore.getStore();
  const outcome = store && response.headers?.get(CHAT_CONSENT_HEADER);
  if (outcome && (response.ok || outcome.startsWith("card;"))) store.outcome = outcome;
}
