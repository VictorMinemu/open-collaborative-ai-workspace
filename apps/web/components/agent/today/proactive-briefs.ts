import {
  BRIEF_REQUEST,
  type CoordinationCase,
  type CreateAgentChatRequest,
  type PreparationBrief,
  type PreparationStatus,
} from "@ocw/contracts";
import { onlineManager, type QueryClient } from "@tanstack/react-query";

// This session-only permission is distinct from the server's provider-free preparation grant.
// Like other private chat state, it is cleared on sign-out. Never persist request text or replies.
export const briefKey = (scope: string, viewer: string, agent: string) =>
  ["private-agent-briefs", scope, viewer, agent] as const;
type Key = ReturnType<typeof briefKey>;
type Turn = "starting" | "failed" | { chatId: string };
export type BriefSession = { windowId: string; until: number; turns: Record<string, Turn> };

function currentWindow(key: Key, grant: PreparationStatus) {
  const until = Date.parse(grant.expiresAt ?? "");
  if (!key[3] || grant.window?.agentId !== key[3] || !(until > Date.now())) return;
  return { windowId: grant.window.id, until };
}

export function activateBriefs(qc: QueryClient, key: Key, grant: PreparationStatus) {
  const window = currentWindow(key, grant);
  if (!window) return false;
  qc.setQueryData<BriefSession>(key, (old) =>
    old?.windowId === window.windowId ? old : { ...window, turns: {} },
  );
  return true;
}

export function pendingBrief(items: CoordinationCase[], viewer: string, brief: PreparationBrief) {
  return items.find(
    (c) =>
      c.id === brief.caseId &&
      c.version === brief.version &&
      c.kind === "request" &&
      c.state === "requested" &&
      c.recipientId === viewer,
  );
}

// Claim each entry synchronously in the shared query client before starting a private turn.
// The server serializes retries (including manual opens and other tabs) by agent, case and version.
export async function dispatchBriefs(
  qc: QueryClient,
  key: Key,
  grant: PreparationStatus,
  items: CoordinationCase[],
  create: (body: CreateAgentChatRequest) => Promise<{ chat: { id: string } }>,
) {
  const window = currentWindow(key, grant);
  if (!window || !onlineManager.isOnline()) return;
  await Promise.all(
    grant.briefs.map(async (brief) => {
      const id = brief.caseId;
      if (!pendingBrief(items, key[2], brief)) return;
      const session = qc.getQueryData<BriefSession>(key);
      if (
        !session ||
        session.windowId !== window.windowId ||
        session.until !== window.until ||
        session.turns[id]
      )
        return;
      const setTurn = (turn: Turn) =>
        qc.setQueryData<BriefSession>(key, (old) =>
          old?.windowId === window.windowId ? { ...old, turns: { ...old.turns, [id]: turn } } : undefined,
        );
      setTurn("starting");
      try {
        const { chat } = await create({
          body: BRIEF_REQUEST,
          mentions: [],
          clientMessageId: crypto.randomUUID(),
          caseRef: { id, version: brief.version, preparationId: window.windowId },
        });
        setTurn({ chatId: chat.id });
      } catch {
        setTurn("failed");
      }
    }),
  );
}
