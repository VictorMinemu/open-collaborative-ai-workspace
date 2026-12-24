"use client";

import type { PersonalAgent } from "@ocw/contracts";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Composer, type ComposerApi } from "@/components/chat/composer";
import { ContextTray, ContextUnreadable } from "@/components/chat/context-tray";
import { MessageList, type PendingMessage } from "@/components/chat/message-list";
import { PrivateAgentAvatar } from "@/components/chat/principal-avatar";
import { InactiveLine } from "@/components/chat/private-bot-chat-view";
import { useCreateAgentChat } from "@/lib/agent-queries";
import { errorMessage, isApiError } from "@/lib/api";
import { askContextBody, useContextHandoff } from "@/lib/ask-context-store";
import { useMe } from "@/lib/queries";
import { checkChatIntent } from "@/lib/secret-preflight";
import { agentChatPath, agentColorVar } from "./model";

import { type DeskHandle, Today } from "./today/today";

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * `/agent/<botId>/new` (UI-SPEC § 5.8, U-10): the chat is created by its first message (`POST /agents/:id/chats`), so
 * no empty chat ever piles up. The message shows as sending at once; on success the URL becomes the new chat's
 * (`router.replace`, so Back skips this screen); a failed create keeps the message with the failed-send retry row.
 */
export function NewAgentChat({
  agent,
  header,
  autoFocus,
  home = false,
  askHref,
}: {
  agent: Pick<PersonalAgent, "id" | "name" | "avatarUrl" | "color" | "status">;
  header: ReactNode;
  autoFocus: boolean;
  home?: boolean;
  askHref?: string | null;
}) {
  const router = useRouter();
  const create = useCreateAgentChat(agent.id);
  const meQ = useMe({ enabled: false });
  const me = useMemo(
    () => ({ id: meQ.data?.user.id ?? "", name: meQ.data?.user.name ?? "You" }),
    [meQ.data?.user.id, meQ.data?.user.name],
  );
  const [pending, setPending] = useState<PendingMessage | null>(null);
  const { mutate } = create;
  const composer = useRef<ComposerApi | null>(null);
  const { attached, setAttached } = useContextHandoff(askHref ?? "", !!askHref, composer);
  const [unreadable, setUnreadable] = useState(false);

  const submit = useCallback(
    (p: PendingMessage) => {
      if (!checkChatIntent(p.body)) return;
      setPending(p);
      mutate(
        // A chat with one's own agent mentions nobody: the agent answers every message (D-02).
        {
          body: p.body,
          mentions: [],
          clientMessageId: p.clientMessageId,
          ...askContextBody(p.attachedContext ?? []),
        },
        {
          onSuccess: ({ chat }) => router.replace(agentChatPath(agent.id, chat.id)),
          onError: (err) => {
            if (isApiError(err) && err.code === "context_unreadable") {
              setPending(null);
              setUnreadable(true);
              composer.current?.restoreDraft?.(p.body);
              return;
            }
            setPending({ ...p, failed: true });
            toast.error(errorMessage(err));
          },
        },
      );
    },
    [mutate, router, agent.id],
  );

  const desk = useRef<DeskHandle | null>(null);
  const [working, setWorking] = useState(false);
  const send = (body: string) => {
    if (!attached.length && desk.current?.send(body)) return;
    submit({
      clientMessageId: newId(),
      attachedContext: attached,
      body,
      threadRootId: null,
      failed: false,
      createdAt: new Date().toISOString(),
    });
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="agent-new-chat-screen">
      {header}
      <div className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto">
        {pending ? (
          <div className="mt-auto">
            <MessageList
              privateAgent
              messages={[]}
              pending={[pending]}
              me={me}
              typers={[]}
              onRetry={(p) => submit({ ...p, failed: false })}
              showThreadSummary={false}
            />
          </div>
        ) : home ? (
          <Today agent={agent} handle={desk} onBusy={setWorking} />
        ) : (
          <div className="mx-auto my-auto w-full max-w-lg px-5 py-8 text-center">
            <span className="relative inline-block">
              <PrivateAgentAvatar
                name={agent.name}
                avatarUrl={agent.avatarUrl}
                seed={agent.id}
                className="size-14 text-2xl"
              />
              <span
                aria-hidden
                className="absolute right-0 bottom-0 size-3 rounded-full ring-2 ring-background"
                style={{ backgroundColor: agentColorVar(agent.color) }}
              />
            </span>
            <h2 className="mt-4 text-balance font-semibold text-2xl tracking-tight wrap-anywhere sm:text-[28px]">
              What should {agent.name} work on?
            </h2>
            <p className="mt-2 text-muted-foreground text-sm">Only you can read this chat.</p>
          </div>
        )}
        {!pending && !home && !attached.length && (
          <Today embedded agent={agent} handle={desk} onBusy={setWorking} />
        )}
      </div>
      <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-[max(env(safe-area-inset-bottom),12px)] sm:px-5">
        {agent.status === "disabled" ? (
          <InactiveLine kind="agent">{`${agent.name} is turned off. Its chats stay readable here.`}</InactiveLine>
        ) : (
          <Composer
            privateAgent
            mentions={false}
            apiRef={composer}
            contextTray={
              <ContextTray
                suggestion={null}
                attach={() => {}}
                attached={attached}
                remove={(i) => {
                  setAttached((prev) => prev.filter((_, n) => i !== n));
                  setUnreadable(false);
                }}
              />
            }
            placeholder={
              home && typeof navigator !== "undefined" && navigator.language.startsWith("es")
                ? `Escribe a ${agent.name}`
                : `Message ${agent.name}`
            }
            candidates={[]}
            onSend={(body) => send(body)}
            disabled={create.isPending || working}
            autoFocus={autoFocus}
            footer={unreadable ? <ContextUnreadable /> : null}
          />
        )}
      </div>
    </div>
  );
}
