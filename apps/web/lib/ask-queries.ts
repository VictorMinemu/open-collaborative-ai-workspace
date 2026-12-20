"use client";

import {
  type CreateAgentChatRequest,
  FileRef,
  IanaTimeZone,
  MemoryFile,
  type Message,
  Message as MessageSchema,
} from "@ocw/contracts";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useCreateAgentChat } from "./agent-queries";
import { api, isApiError } from "./api";
import { applyMessage } from "./chat-queries";
import type { AskTarget, FileItem } from "./file-actions";
import type { FileSource } from "./file-source";
import { memoryKeys } from "./memory-queries";
import { requireSafeChatIntent } from "./secret-preflight";

/**
 * Ask about this file (07.25 D-19, D-20, D-30, D-41; UI-SPEC § 9, R16). The question goes to the chat the file was
 * opened from, or creates a new chat with the file's personal agent, carrying one structural `fileRef` (a root and
 * stable ids, never a host path) and never the file's bytes or text: the server stores the reference and decides it
 * again for every reader (plan 29); the bot reads the file only through its decided tool (D-20).
 */

/** Where a question goes once the composer shows (`askTarget` answered, plan 11). */
export type AskDestination = Exclude<AskTarget, null>;

/** The chat that received a question: the target's chat, or the new chat it created. */
export interface AskSent {
  conversationId: string;
  title: string;
}

/** The body of the question: the text, the file reference and nothing else (T-0725-24-T). */
export interface AskBody {
  body: string;
  fileRef: FileRef;
  mentions: [];
  clientMessageId: string;
  clientTimeZone?: string;
}

/** What `sendQuestion` needs from the outside (injected so it stays pure; the hook passes the real API). */
export interface AskDeps {
  /** `POST <path>` with the body; resolves the created message. */
  post(path: string, body: AskBody): Promise<Pick<Message, "conversationId">>;
  /** `POST /agents/:id/chats` with the body; resolves the new chat and its first message. */
  createChat(
    agentId: string,
    body: AskBody,
  ): Promise<{ chat: { id: string; title: string }; message: Pick<Message, "conversationId"> }>;
  /** The idempotency key (default `crypto.randomUUID()`). */
  newId?: () => string;
  /** The browser's time zone, when it is one the API accepts (default: the `postMessage` rule). */
  timeZone?: () => string | undefined;
}

/**
 * The browser's IANA time zone, checked against the contract the API enforces (a zone like Chrome's `Etc/Unknown` is
 * dropped, so it can never make the question fail). The `postMessage` rule of `chat-queries`, copied because it is not
 * exported there.
 */
function browserTimeZone(): string | undefined {
  try {
    const parsed = IanaTimeZone.safeParse(Intl.DateTimeFormat().resolvedOptions().timeZone);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The contracts `FileRef` of a file in the viewer. Memory names a file by its id, so a memory locator
 * (`<scopeId>/<path>`) resolves it once through `GET /memory/scopes/:id/file?path=` (the read the viewer already made,
 * usually cached). The result is parsed: a malformed locator throws instead of sending a broken reference.
 */
export async function askFileRef(item: FileItem, qc: QueryClient): Promise<FileRef> {
  const { root, ref, agentId } = item.locator;
  switch (root) {
    case "attachment":
      return FileRef.parse({ root, attachmentId: ref });
    case "saved":
      return FileRef.parse({ root, savedFileId: ref });
    case "sandbox":
      return FileRef.parse({ root, agentId, path: ref });
    case "memory": {
      const slash = ref.indexOf("/");
      const scopeId = ref.slice(0, slash);
      const path = ref.slice(slash + 1);
      if (slash <= 0 || path === "") throw new Error("Not a memory file");
      const file = await qc.fetchQuery({
        queryKey: memoryKeys.file(scopeId, path),
        queryFn: ({ signal }) =>
          api.get(
            `/api/v1/memory/scopes/${encodeURIComponent(scopeId)}/file?path=${encodeURIComponent(path)}`,
            { schema: MemoryFile, signal },
          ),
        staleTime: 30_000,
      });
      return FileRef.parse({ root, fileId: file.id });
    }
  }
}

/**
 * Sends one question: a post to the target chat, or a new agent chat created by it (D-30). Both bodies hold only the
 * text, the `fileRef`, no mentions, a client message id and the time zone when it parses.
 */
export async function sendQuestion(
  deps: AskDeps,
  input: { target: AskDestination; fileRef: FileRef; body: string },
): Promise<AskSent> {
  requireSafeChatIntent(input.body);
  const zone = (deps.timeZone ?? browserTimeZone)();
  const body: AskBody = {
    body: input.body,
    fileRef: input.fileRef,
    mentions: [],
    clientMessageId: (deps.newId ?? (() => crypto.randomUUID()))(),
    ...(zone ? { clientTimeZone: zone } : {}),
  };
  const { target } = input;
  if (target.kind === "chat") {
    const message = await deps.post(`/api/v1/conversations/${target.conversationId}/messages`, body);
    return { conversationId: message.conversationId, title: target.title };
  }
  const { chat } = await deps.createChat(target.agentId, body);
  return { conversationId: chat.id, title: chat.title };
}

export const ASK_FAILED = "Couldn't send your question. Try again.";
export const ASK_OFFLINE = "You're offline. Try again when you're back online.";

/** The agent was turned off between opening the file and sending (the API's 400 `agent_disabled`). */
export function isAgentOff(err: unknown): boolean {
  return isApiError(err) && err.code === "agent_disabled";
}

/** The toast for a failed question (UI-SPEC § 9.3). An API message is never shown as is. */
export function askErrorText(err: unknown, agentName: string): string {
  if (isApiError(err) && err.isNetwork) return ASK_OFFLINE;
  if (isAgentOff(err)) return `${agentName} is turned off.`;
  return ASK_FAILED;
}

/**
 * The send of the Ask composer: resolves the file's reference, then posts the question (applied to the chat's cache) or
 * creates the new chat (`useCreateAgentChat`, which caches the row and the message).
 */
export function useAskAboutFile(source: FileSource, target: AskDestination) {
  const qc = useQueryClient();
  const agentId = target.kind === "new" ? target.agentId : (source.item.agent?.id ?? "");
  const { mutateAsync: createChat } = useCreateAgentChat(agentId);
  const [pending, setPending] = useState(false);
  const { item } = source;

  const send = useCallback(
    async (body: string): Promise<AskSent> => {
      setPending(true);
      try {
        const fileRef = await askFileRef(item, qc);
        return await sendQuestion(
          {
            post: async (path, payload) => {
              const message = await api.post(path, { body: payload, schema: MessageSchema });
              applyMessage(qc, message);
              return message;
            },
            // The hook is bound to the target's agent, so the id is the one `sendQuestion` passes.
            createChat: (_agentId, payload) => createChat(payload satisfies CreateAgentChatRequest),
          },
          { target, fileRef, body },
        );
      } finally {
        setPending(false);
      }
    },
    [item, qc, target, createChat],
  );

  return { send, pending };
}

/** The cache of a memory file looked up by id for a chip (under `memoryKeys.all`, so memory changes refresh it). */
export const memoryFileLocationKey = (fileId: string) => [...memoryKeys.all, "by-id", fileId] as const;

/**
 * Where a memory file a question is about lives (`GET /memory/files/:fileId` → `scopeId` and `path`), for the chip's
 * link. Only for references the viewer may open (`fileId` non-null); an unreadable one is never looked up
 * (T-0725-24-I). A 4xx is the API's decision and is not retried.
 */
export function useMemoryFileLocation(fileId: string | null) {
  return useQuery({
    enabled: !!fileId,
    queryKey: memoryFileLocationKey(fileId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/memory/files/${encodeURIComponent(fileId ?? "")}`, { schema: MemoryFile, signal }),
    select: (file: Pick<MemoryFile, "scopeId" | "path">) => ({ scopeId: file.scopeId, path: file.path }),
    retry: (failureCount, err) =>
      !(isApiError(err) && err.status >= 400 && err.status < 500) && failureCount < 1,
    staleTime: 60_000,
  });
}
