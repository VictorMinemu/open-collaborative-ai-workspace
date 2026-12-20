import { CONTEXT_LABEL_MAX, ContextRef, Id } from "@ocw/contracts";
import { DOCK_OVERLAY_FROM } from "./right-dock";

export interface AskContext {
  ref: ContextRef;
  label: string;
}
export function openContextOf(
  path: string,
  params?: Pick<URLSearchParams, "get"> | null,
  thread?: string | null,
  self?: string,
) {
  const parts = /^\/(chat(?:\/dm)?|work-zone)\/([^/]+)$/u.exec(path);
  const id = Id.safeParse(parts?.[2]);
  if (!id.success) return null;
  if (parts?.[1] === "work-zone") return { kind: "work_session", sessionId: id.data } as const;
  if (id.data === self) return null;
  const root = Id.safeParse(thread ?? params?.get("thread"));
  return root.success
    ? { kind: "thread" as const, conversationId: id.data, rootMessageId: root.data }
    : { kind: "channel" as const, conversationId: id.data };
}
export function formatContextParam(ref: ContextRef) {
  if (ref.kind === "work_session") return `work_session:${ref.sessionId}`;
  return `${ref.kind}:${ref.conversationId}${ref.kind === "thread" ? `:${ref.rootMessageId}` : ""}`;
}
export function parseContextParam(value: string | null) {
  if (!value || value.length > 100) return null;
  const [kind, id, root, ...rest] = value.split(":");
  if (rest.length || (kind === "thread") !== (root !== undefined)) return null;
  const parsed = ContextRef.safeParse(
    kind === "work_session"
      ? { kind, sessionId: id }
      : {
          kind,
          conversationId: id,
          ...(root ? { rootMessageId: root } : {}),
        },
  );
  return parsed.success ? parsed.data : null;
}
export function suggestionLabel(ref: ContextRef, label: string) {
  if (ref.kind === "work_session") return "Ask about this session";
  if (ref.kind === "thread") return "Ask about this thread";
  return label.startsWith("#") ? `Ask about ${label}` : "Ask about this conversation";
}
export function contextChipLabel(ref: ContextRef, label: string) {
  const text = ref.kind === "thread" && !label.startsWith("Thread in ") ? `Thread in ${label}` : label;
  return text.slice(0, CONTEXT_LABEL_MAX);
}
export function openAskMyAgent({
  agentId,
  chatId,
  ref,
  viewport,
}: {
  agentId: string;
  chatId: string | null;
  ref: ContextRef;
  viewport: number;
}) {
  if (viewport >= DOCK_OVERLAY_FROM && chatId)
    return { kind: "dock", item: { kind: "agent_chat", conversationId: chatId, agentId } } as const;
  const params = new URLSearchParams({ agent: agentId, ctx: formatContextParam(ref) });
  return { kind: "navigate", href: `/agent/c/new?${params.toString()}` } as const;
}
