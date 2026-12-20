import { ChannelSummary } from "@ocw/contracts";
import { api, isApiError } from "./api";

export function channelAccessDenied(error: unknown) {
  return isApiError(error, 403) || isApiError(error, 404);
}

/** A replay gap also interrupts a topic. Confirm permission loss with the
 * channel owner before clearing the pane, even on initial subscription. */
export async function checkChannelAccess(channelId: string, signal: AbortSignal, revoke: () => void) {
  try {
    await api.get(`/api/v1/channels/${channelId}`, { signal, schema: ChannelSummary });
  } catch (error) {
    if (!signal.aborted && channelAccessDenied(error)) revoke();
  }
}
