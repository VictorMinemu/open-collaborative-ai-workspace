"use client";

import { hasChatSecret, Id, type ToolCallApprovalView } from "@ocw/contracts";
import { create } from "zustand";

/** Only the mail tools we can recognize unambiguously. */
export function emailAction(tool: string) {
  const match =
    /^(?:m[0-9a-f]{8}__)?(?:(?:gmail|outlook)_)?(send_?(?:e?mail)|create_draft|draft_email)$/i.exec(tool);
  if (!match) return null;
  return /draft/i.test(match[1] ?? "") ? "Create draft" : "Send email";
}

/** Only offer a correction on a plain email the requester can take back to their own direct chat.
 * The complete, server-sanitized arguments may include a longer body than the 500-character preview.
 * A cut JSON document, markup or ambiguous fields fall back to the ordinary review. */
export function emailDraft(view: ToolCallApprovalView, viewer: string | null) {
  const { source, audience, notices, requestedFor } = view;
  if (
    requestedFor.id !== viewer ||
    audience.origin.kind !== "dm" ||
    (source.kind !== "connector" && source.kind !== "mcp") ||
    notices.hiddenCharacters ||
    notices.maskedSecret ||
    view.tainted ||
    view.quorum ||
    !emailAction(view.tool)
  )
    return null;
  const route = audience.messageRoute;
  const chat = route?.match(/^\/chat\/dm\/([^/?]+)\?m=([^&]+)$/);
  const conversation = Id.safeParse(chat?.[1]);
  if (!route || !conversation.success || !Id.safeParse(chat?.[2]).success) return null;

  try {
    const args: unknown = JSON.parse(view.argumentsJson);
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    const fields = Object.entries(args);
    const bodies = fields.filter(([key]) => ["body", "text", "message"].includes(key));
    const subject = fields.find(([key]) => key === "subject")?.[1];
    const body: unknown = bodies[0]?.[1];
    if (
      bodies.length !== 1 ||
      typeof body !== "string" ||
      !body.trim() ||
      typeof subject !== "string" ||
      !subject.trim() ||
      /[\r\n]/.test(subject) ||
      /<\/?[a-z][^>]*>/i.test(body) ||
      hasChatSecret(body) ||
      hasChatSecret(subject) ||
      fields.some(([key, value]) => /html|mime|content.type|raw/i.test(key) || value === "text/html") ||
      !fields.some(
        ([key]) =>
          ["to", "recipient_email", "recipients"].includes(key) &&
          view.preview.some((f) => f.key === key && f.value.trim()),
      )
    )
      return null;
    const populated = (key: string) =>
      fields.some(
        ([name, value]) =>
          name.toLowerCase() === key &&
          (typeof value === "string" ? !!value.trim() : Array.isArray(value) && value.length > 0),
      );
    const copies = populated("bcc") ? "bcc" : populated("cc") ? "cc" : null;
    return { subject, body, route, conversationId: conversation.data, viewer, copies };
  } catch {
    return null;
  }
}

export type EmailDraft = NonNullable<ReturnType<typeof emailDraft>>;

export function revisionRequest(subject: string, body: string, reason: string) {
  return [
    "Please prepare a new email for my review with the original recipients. Do not send it.",
    reason.trim() && `Requested changes: ${reason.trim()}`,
    `Subject: ${subject}`,
    body,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// One short-lived, in-memory handoff. Never put the content in a URL, storage, or a decision note.
interface Revision {
  viewer: string;
  conversationId: string;
  text: string;
}
export const useEmailRevision = create<{ pending: Revision | null }>(() => ({ pending: null }));

export function discardRevision(revision: Revision) {
  if (useEmailRevision.getState().pending === revision) useEmailRevision.setState({ pending: null });
}

export function leaveRevision({ viewer, conversationId }: EmailDraft, text: string) {
  const pending = { viewer, conversationId, text };
  useEmailRevision.setState({ pending });
  setTimeout(() => discardRevision(pending), 120_000);
}
