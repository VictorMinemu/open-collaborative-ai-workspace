import { DirectText, MessagingJid, messagingControl } from "@ocw/contracts";

export function fields(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
export function jid(v: unknown) {
  return MessagingJid.safeParse(v).data;
}
function timestamp(value: unknown) {
  if (
    typeof value !== "number" &&
    typeof value !== "string" &&
    typeof value !== "bigint" &&
    !Object.hasOwn(fields(value), "low")
  )
    return 0;
  const seconds = String(value);
  if (!/^[1-9]\d{8,11}$/.test(seconds)) return 0;
  return Number(seconds) * 1000;
}
function plain(body: Record<string, unknown>) {
  if (
    Object.keys(body).some(
      (k) => body[k] != null && !["conversation", "extendedTextMessage", "messageContextInfo"].includes(k),
    )
  )
    return;
  if (body.conversation != null) return body.extendedTextMessage == null ? body.conversation : undefined;
  const ext = fields(body.extendedTextMessage);
  // A direct opt-out remains binding with metadata or a reply to a previous message.
  // Only inspect their own text, never the nested quote or a forwarded fragment.
  const context = fields(ext.contextInfo);
  if (
    ext.contextInfo != null &&
    !context.isForwarded &&
    !context.forwardingScore &&
    !context.forwardedNewsletterMessageInfo &&
    !context.businessMessageForwardInfo &&
    typeof ext.text === "string"
  ) {
    const control = messagingControl(ext.text);
    if (control === "baja" || control === "persona") return ext.text;
  }
  if (
    Object.keys(ext).some((k) => {
      // The pinned protobuf decoder initializes this repeated field even
      // for plain text. Reject actual end cards and all unknown fields.
      if (k === "endCardTiles" && Array.isArray(ext[k]) && ext[k].length === 0) return false;
      return !["text", "canonicalUrl", "matchedText", "previewType"].includes(k) && ext[k] != null;
    })
  )
    return;
  // Refuse quoted, forwarded and media previews. Never dereference a URL.
  if (ext.canonicalUrl || ext.matchedText || ext.previewType) return;
  return ext.text;
}
export function observeIncoming(
  value: unknown,
  drained: boolean,
  aliases: ReadonlyMap<string, string> = new Map(),
  own: readonly string[] = [],
) {
  const batch = fields(value),
    out: DirectText[] = [];
  if (!Array.isArray(batch.messages) || !(batch.type === "notify" || batch.type === "append")) return out;
  const source =
    batch.requestId != null ? "recovered" : batch.type === "append" || !drained ? "offline" : "live";
  for (const row of batch.messages) {
    const m = fields(row),
      key = fields(m.key);
    const peer = jid(key.remoteJid);
    if (
      !peer ||
      key.fromMe !== false ||
      key.participant ||
      key.participantAlt ||
      key.isViewOnce ||
      key.isBot ||
      key.isGuest ||
      m.participant ||
      m.broadcast ||
      m.verifiedBizName ||
      m.bizPrivacyStatus != null ||
      m.messageStubType != null ||
      m.isBot ||
      m.isGuest ||
      m.botMessageInvokerJid ||
      m.edit ||
      m.isStatus ||
      m.isNewsletter ||
      m.protocolMessageKey
    )
      continue;
    if (typeof key.id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key.id)) continue;
    const alias = jid(key.remoteJidAlt ?? aliases.get(peer));
    if (own.includes(peer) || (alias && own.includes(alias))) continue;
    const text = plain(fields(m.message));
    if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 4096) continue;
    const verified = alias && alias.endsWith("@lid") !== peer.endsWith("@lid") ? alias : undefined;
    const event = DirectText.safeParse({
      id: key.id,
      source,
      peer,
      alias: verified,
      text,
      at: timestamp(m.messageTimestamp),
    });
    if (event.success) out.push(event.data);
  }
  return out;
}
