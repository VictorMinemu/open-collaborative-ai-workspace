import type { DeliveryResult } from "./delivery-status";
import type { Permit } from "./dispatch";
import type { telegramClient } from "./telegram-client";

type Client = Pick<ReturnType<typeof telegramClient>, "send">;
export async function submitTelegram(
  client: Client,
  permit: { peer: string; text: string; expiresAt: number },
): Promise<DeliveryResult> {
  const { peer, text } = permit;
  if (
    !/^[1-9]\d{0,15}$/.test(peer) ||
    Number(peer) > 2 ** 52 - 1 ||
    !text.length ||
    text.length > 4096 ||
    Date.now() >= permit.expiresAt
  )
    return { kind: "refused" };
  try {
    const answer = await client.send(peer, text);
    if ("data" in answer) {
      const { chat, message_id } = answer.data;
      if (chat.type === "private" && String(chat.id) === peer)
        return { kind: "submitted", providerId: String(message_id) };
    } else {
      if (answer.reason === "rate_limit" && answer.retryAfter)
        return { kind: "throttled", retryAfter: answer.retryAfter };
      if (answer.reason === "invalid_token") return { kind: "invalid" };
      if (answer.reason === "refused" || answer.reason === "unavailable") return { kind: "refused" };
    }
  } catch {
    /* An interrupted submission may have reached the provider. */
  }
  return { kind: "unknown" };
}

// The poller's successful drain authorizes exactly one intent on that same writer epoch.
export function prepareTelegram(
  client: Client,
  scope: Pick<Permit, "linkId" | "outboxId" | "epoch">,
  active: () => boolean,
) {
  let used = false;
  return {
    async submit(permit: Permit): Promise<DeliveryResult> {
      if (used) return { kind: "refused" };
      used = true;
      if (
        !active() ||
        scope.linkId !== permit.linkId ||
        scope.epoch !== permit.epoch ||
        scope.outboxId !== permit.outboxId
      )
        return { kind: "refused" };
      return submitTelegram(client, permit);
    },
  };
}
