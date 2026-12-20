import { Id, type WorkPermissionDenied } from "@ocw/contracts";

/** The same text for a local form error and a private live notice in another open view. */
export const WORK_DENIED = "You don’t have permission to do that in this session.";

/** Slash commands are checked separately by the session controls. Never discard an unsent draft. */
export function canSubmitSessionText(canPrompt: boolean, text: string) {
  const body = text.trim();
  return body.length > 0 && (canPrompt || body.startsWith("/"));
}

// Only outstanding writes and bounded opaque receipt IDs. Never retain request or response bodies.
const outstanding = new Map<string, Set<Promise<void>>>();
const receipts = new Map<string, "http" | "frame">();

function sessionOf(path: string) {
  const match = /^\/api\/v1\/work-sessions\/([^/?]+)(?:[/?]|$)/.exec(path);
  return match && Id.safeParse(match[1]).data;
}

function remember(id: string, source: "http" | "frame") {
  receipts.set(id, source);
  if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
}

export function trackWorkWrite<T>(path: string, result: Promise<T>): Promise<T> {
  const id = sessionOf(path);
  if (!id) return result;
  const pending = outstanding.get(id) ?? new Set();
  outstanding.set(id, pending);
  const settled = () => {
    pending.delete(done);
    if (!pending.size) outstanding.delete(id);
  };
  const done = result.then(settled, settled);
  pending.add(done);
  return result;
}

/** A 403 alone is not a receipt. Hidden requests and all other forms keep their normal UI. */
export function workDenialMessage(path: string, value: unknown): string | undefined {
  const denialId = Id.safeParse(value).data;
  if (!denialId || !sessionOf(path)) return undefined;
  remember(denialId, "http");
  return WORK_DENIED;
}

/** The private event can precede the HTTP reply. Wait only for writes already in progress here. */
export async function needsWorkNotice({ denialId, sessionId }: WorkPermissionDenied) {
  if (receipts.has(denialId)) return false;
  remember(denialId, "frame");
  const pending = outstanding.get(sessionId);
  if (pending?.size) await Promise.all(pending);
  return receipts.get(denialId) === "frame";
}
