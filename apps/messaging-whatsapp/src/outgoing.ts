import { type MessagingLease, MessagingPermit } from "@ocw/contracts";
import type { Peer } from "./socket";

function normalized(id?: string) {
  return id?.replace(/:\d+@/, "@");
}
export function self(peer: Peer) {
  return [normalized(peer.user?.id), normalized(peer.user?.lid)].filter((s): s is string => !!s);
}
export async function sendDirectText(
  peer: Peer,
  scope: Pick<MessagingLease, "linkId" | "epoch">,
  input: unknown,
  consume: () => boolean,
) {
  const parsed = MessagingPermit.safeParse(input);
  if (!parsed.success) return "refused";
  const p = parsed.data;
  if (
    !peer.user?.id ||
    self(peer).includes(p.peer) ||
    p.linkId !== scope.linkId ||
    p.epoch !== scope.epoch ||
    p.expiresAt <= Date.now() ||
    p.expiresAt > Date.now() + 3000 ||
    !consume()
  )
    return "refused";
  // No await between consuming the short-lived grant and invoking the irreversible send.
  try {
    const sent = await peer.sendMessage(
      p.peer,
      { text: p.text, linkPreview: null },
      { messageId: p.providerId },
    );
    return sent?.key?.id === p.providerId && sent.key.remoteJid === p.peer && sent.key.fromMe === true
      ? "submitted"
      : "unknown";
  } catch {
    return "unknown";
  }
}
