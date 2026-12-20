import { hasChatSecret } from "@ocw/contracts";
import { ApiRequestError } from "./api";

/** Before optimistic state, draft handoff, retry and the final network boundary. */
export function checkChatIntent(text: string): boolean {
  return !hasChatSecret(text);
}
export function requireSafeChatIntent(text: string): void {
  if (!checkChatIntent(text))
    throw new ApiRequestError(400, "secret_detected", "Remove the sensitive text before sending.");
}
