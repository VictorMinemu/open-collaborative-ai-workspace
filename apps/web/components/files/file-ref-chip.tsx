"use client";

import type { FileRoot, MessageFileRefView, PersonalAgentsResponse } from "@ocw/contracts";
import { MessageCircleQuestionMark } from "lucide-react";
import Link from "next/link";
import { useAgentChat, usePersonalAgents } from "@/lib/agent-queries";
import { useMemoryFileLocation } from "@/lib/ask-queries";
import { filesPath } from "@/lib/file-refs";

/**
 * The file a question is about, above the question's text (07.25 D-20, UI-SPEC § 9.4). It renders only what the
 * per-viewer `MessageFileRefView` answered (plan 29 decides it for each reader): a readable file is a link to it in
 * Files; an unreadable one only says it can't be opened, with no name, no link and no lookup (T-0725-24-I). The
 * chip never asks for a name the DTO did not give.
 */

/** The root as the chip names it: chat attachments and Saved files both live under Uploads. */
const ROOT_LABEL: Readonly<Record<FileRoot, string>> = {
  memory: "Memory",
  sandbox: "Sandbox",
  attachment: "Uploads",
  saved: "Uploads",
};

/**
 * The Files link of a readable reference, else null, under the reference's own agent, else `agentId`: attachment
 * `uploads/<id>`, saved `saved/<id>`, sandbox the path's segments under the sandbox's own agent, memory
 * `<scopeId>/<path>` once `memoryFile` is known.
 */
export function fileRefChipHref(
  view: MessageFileRefView,
  agentId: string | null,
  memoryFile?: { scopeId: string; path: string } | null,
): string | null {
  if (!view.readable) return null;
  const { ref } = view;
  if (ref.root === "sandbox") return filesPath(ref.agentId, "sandbox", ref.path);
  const agent = view.agentId ?? agentId;
  if (!agent) return null;
  switch (ref.root) {
    case "attachment":
      return filesPath(agent, "attachment", ref.attachmentId);
    case "saved":
      return filesPath(agent, "saved", ref.savedFileId);
    case "memory":
      return memoryFile ? filesPath(agent, "memory", `${memoryFile.scopeId}/${memoryFile.path}`) : null;
  }
}

/** The personal agent whose DM is this conversation, if any. */
function dmAgent(
  agents: PersonalAgentsResponse | undefined,
  conversationId: string | undefined,
): string | null {
  if (!agents || !conversationId) return null;
  const id = conversationId.toLowerCase();
  return agents.bots.find((b) => b.dmId?.toLowerCase() === id)?.id ?? null;
}

const CHIP =
  "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border bg-muted/40 px-2 text-[12px] text-muted-foreground";

export interface FileRefChipProps {
  /** The per-viewer view of the question's file reference. */
  fileRef: MessageFileRefView;
  /** The conversation the question is in: its agent opens the file when the reference names none. */
  conversationId?: string;
  /** The agent whose Files view opens the file, when the host knows it. */
  agentId?: string;
}

export function FileRefChip({ fileRef, conversationId, agentId }: FileRefChipProps) {
  const readable = fileRef.readable ? fileRef : null;
  // The agent: the reference's own, else the host's, else the DM's personal agent, else the agent chat's agent.
  const known = readable ? (readable.agentId ?? agentId ?? null) : null;
  const needsAgent = !!readable && readable.ref.root !== "sandbox" && !known && !!conversationId;
  const personal = usePersonalAgents({ enabled: needsAgent });
  const fromDm = needsAgent ? dmAgent(personal.data, conversationId) : null;
  const needsChat = needsAgent && !fromDm && personal.isSuccess;
  const chat = useAgentChat(needsChat ? (conversationId ?? null) : null);
  const chipAgent = known ?? fromDm ?? (needsChat ? (chat.data?.agentId ?? null) : null);
  const memory = useMemoryFileLocation(readable?.ref.root === "memory" ? readable.ref.fileId : null);

  if (!readable) {
    return (
      <span data-testid="file-ref-chip" className={CHIP}>
        <MessageCircleQuestionMark aria-hidden className="size-3 shrink-0" />
        <span className="truncate">About a file you can't open</span>
      </span>
    );
  }

  const words = (
    <>
      <MessageCircleQuestionMark aria-hidden className="size-3 shrink-0" />
      <span className="truncate font-medium text-[13px] text-foreground">About «{readable.name}»</span>
      <span className="shrink-0">{` · ${ROOT_LABEL[readable.root]}`}</span>
    </>
  );
  const href = fileRefChipHref(readable, chipAgent, memory.data ?? null);
  if (!href) {
    return (
      <span data-testid="file-ref-chip" className={CHIP}>
        {words}
      </span>
    );
  }
  return (
    <Link
      href={href}
      data-testid="file-ref-chip"
      aria-label={`Open ${readable.name}, the file this question is about`}
      // Below 1024 the hit area is 44 px tall around the same 28 px chip (UI-SPEC "Touch").
      className="group inline-flex max-w-full items-center rounded-md outline-none max-lg:min-h-11"
    >
      <span
        className={`${CHIP} transition-colors group-hover:bg-muted group-focus-visible:ring-[3px] group-focus-visible:ring-ring/40`}
      >
        {words}
      </span>
    </Link>
  );
}
