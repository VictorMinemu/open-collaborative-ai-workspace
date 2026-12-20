"use client";

import { removeChatSecrets } from "@ocw/contracts";
import { MessageCircleQuestionMark, Send } from "lucide-react";
import Link from "next/link";
import {
  type KeyboardEvent,
  type MouseEvent,
  type Ref,
  useCallback,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
} from "react";
import { toast } from "sonner";
import { agentChatPath } from "@/components/agent/model";
import { middleEllipsis } from "@/components/chat/attachments/files";
import { ChatSecretWarning } from "@/components/chat/chat-secret-warning";
import { Spinner } from "@/components/ui/spinner";
import {
  type AskDestination,
  type AskSent,
  askErrorText,
  isAgentOff,
  useAskAboutFile,
} from "@/lib/ask-queries";
import type { AskTarget } from "@/lib/file-actions";
import { locatorKey } from "@/lib/file-refs";
import type { FileSource } from "@/lib/file-source";
import { checkChatIntent } from "@/lib/secret-preflight";
import { cn } from "@/lib/utils";

/**
 * Ask about this file (07.25 D-19, D-20, D-30, D-41; UI-SPEC § 9.1-9.3, R16, R21): the one-file composer under every
 * viewer host. Where the question goes is decided only by `askTarget(item, ctx)` (plan 11); without a target there is
 * no composer (the menu's Ask about this says why). The question carries a structural file reference, never the file
 * (`useAskAboutFile`). No attach, mention or dictation (N1): the chat's full composer keeps those.
 */

// ---------------------------------------------------------------- pure parts

/** "Asks in: «{chat}»" or "Asks in: a new chat with {Agent}" (§ 9.2). */
export function askTargetLine(target: AskDestination, agentName: string): string {
  return target.kind === "chat" ? `Asks in: «${target.title}»` : `Asks in: a new chat with ${agentName}`;
}

export interface AskState {
  text: string;
  /** `off`: the agent was turned off meanwhile; the composer is replaced by that line. */
  phase: "idle" | "sending" | "sent" | "off";
  /** The chat the last question went to: the next question goes there too (a new chat became a real one). */
  chat: AskSent | null;
}

export type AskAction =
  | { type: "type"; text: string }
  | { type: "send" }
  | ({ type: "sent" } & AskSent)
  | { type: "failed" }
  | { type: "off" };

export const INITIAL_ASK_STATE: AskState = Object.freeze({ text: "", phase: "idle", chat: null });

/**
 * The composer's states (§ 9.3): idle → sending → sent, back to idle when the person types again. A failure keeps the
 * text; while sending the field is read-only, and once the agent is off nothing brings the composer back.
 */
export function askReducer(state: AskState, action: AskAction): AskState {
  switch (action.type) {
    case "type":
      if (state.phase === "sending" || state.phase === "off") return state;
      return { ...state, text: action.text, phase: "idle" };
    case "send":
      if (state.phase === "sending" || state.phase === "off" || state.text.trim() === "") return state;
      return { ...state, phase: "sending" };
    case "sent":
      return {
        text: "",
        phase: "sent",
        chat: { conversationId: action.conversationId, title: action.title },
      };
    case "failed":
      return state.phase === "sending" ? { ...state, phase: "idle" } : state;
    case "off":
      return { ...state, phase: "off" };
  }
}

/** The target in force: the chat the last question went to, else the host's target. */
export function askEffectiveTarget(target: AskDestination, state: AskState): AskDestination {
  return state.chat ? { kind: "chat", ...state.chat } : target;
}

/**
 * The send path of the composer: sends the trimmed text, then reports the chat to `onSent` (the Files page pins it to
 * the dock, D-41) exactly once, or keeps the text and toasts the failure; an agent turned off meanwhile replaces the
 * composer. Resolves whether the question went.
 */
export async function submitQuestion(
  deps: {
    send(body: string): Promise<AskSent>;
    dispatch(action: AskAction): void;
    onSent?: (conversationId: string) => void;
    toast(message: string): void;
    agentName: string;
  },
  text: string,
): Promise<boolean> {
  if (!checkChatIntent(text)) return false;
  deps.dispatch({ type: "send" });
  let sent: AskSent;
  try {
    sent = await deps.send(text.trim());
  } catch (err) {
    deps.dispatch(isAgentOff(err) ? { type: "off" } : { type: "failed" });
    deps.toast(askErrorText(err, deps.agentName));
    return false;
  }
  deps.dispatch({ type: "sent", ...sent });
  deps.onSent?.(sent.conversationId);
  return true;
}

// ---------------------------------------------------------------- view

const FRAME = "border-t px-3 pt-2 pb-3 max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))]";

export interface AskAboutFileViewProps {
  /** The base of the target line's id (`{id}-target`), which the field's `aria-describedby` names. */
  id: string;
  agentId: string;
  agentName: string;
  fileName: string;
  target: AskDestination;
  state: AskState;
  /** Show "Sent to «chat» · Open chat" after sending (the Files page at ≥ 768 pins the chat instead). */
  showSent?: boolean;
  textareaRef?: Ref<HTMLTextAreaElement>;
  onTextChange?: (text: string) => void;
  onSubmit?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  /** The host opens the chat its own way (the window: in the opener); otherwise the link navigates. */
  onOpenChat?: (conversationId: string) => void;
}

/** The composer as it renders in each state (§ 9.2, § 9.3); the container owns the state. */
export function AskAboutFileView({
  id,
  agentId,
  agentName,
  fileName,
  target,
  state,
  showSent = true,
  textareaRef,
  onTextChange,
  onSubmit,
  onKeyDown,
  onOpenChat,
}: AskAboutFileViewProps) {
  if (state.phase === "off") {
    return (
      <div className={FRAME}>
        <p className="text-[13px] text-muted-foreground">{agentName} is turned off.</p>
      </div>
    );
  }
  const sending = state.phase === "sending";
  const sentChat = showSent && state.phase === "sent" ? state.chat : null;
  const canSend = state.text.trim().length > 0 && !sending && checkChatIntent(state.text);
  const targetId = `${id}-target`;
  const label = `Ask ${agentName} about ${fileName}`;

  return (
    <div className={FRAME}>
      <div
        aria-live="polite"
        className="mb-1.5 flex min-h-5 min-w-0 items-center gap-2 text-[12px] text-muted-foreground"
      >
        <span id={targetId} data-testid="ask-target" className="flex min-w-0 items-center gap-1.5">
          <MessageCircleQuestionMark aria-hidden className="size-3 shrink-0" />
          <span className="truncate">
            {sentChat
              ? `Sent to «${sentChat.title}»`
              : askTargetLine(askEffectiveTarget(target, state), agentName)}
          </span>
        </span>
        {sentChat ? (
          <Link
            href={agentChatPath(agentId, sentChat.conversationId)}
            data-testid="ask-open-chat"
            onClick={
              onOpenChat
                ? (e: MouseEvent<HTMLAnchorElement>) => {
                    e.preventDefault();
                    onOpenChat(sentChat.conversationId);
                  }
                : undefined
            }
            // Phones: a 44 px target whose extra height overlaps the line's padding, so the row keeps its height.
            className="inline-flex shrink-0 items-center rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:-my-3 max-lg:min-h-11 max-lg:px-1"
          >
            Open chat
          </Link>
        ) : null}
      </div>
      {!checkChatIntent(state.text) ? (
        <ChatSecretWarning
          onEdit={() => document.getElementById(id)?.focus()}
          onRemove={() => {
            onTextChange?.(removeChatSecrets(state.text));
            document.getElementById(id)?.focus();
          }}
        />
      ) : null}
      <div
        className={cn(
          "rounded-xl border bg-background p-1.5 pl-3 shadow-xs transition-[border-color,box-shadow] dark:bg-input/20",
          "focus-within:border-ring/60 focus-within:ring-[3px] focus-within:ring-ring/15",
        )}
      >
        <div className="flex items-end gap-1.5">
          <textarea
            ref={textareaRef}
            id={id}
            data-testid="ask-input"
            rows={1}
            value={state.text}
            readOnly={sending}
            placeholder={`Ask ${agentName} about ${middleEllipsis(fileName, 28)}`}
            aria-label={label}
            aria-describedby={targetId}
            onChange={(e) => onTextChange?.(e.target.value)}
            onKeyDown={onKeyDown}
            className="scrollbar-thin max-h-40 min-h-8 flex-1 resize-none overflow-x-hidden bg-transparent py-1.5 text-[14.5px] leading-[1.45] outline-none placeholder:truncate placeholder:text-muted-foreground/70 max-lg:text-base"
          />
          <button
            type="button"
            aria-label="Send question"
            data-testid="ask-send"
            onClick={onSubmit}
            disabled={!canSend}
            // Below 1024 px, a 44 px target around the same 32 px filled square, so the square never grows into the padding.
            className="group inline-flex size-8 shrink-0 items-center justify-center rounded-lg outline-none max-lg:-my-1.5 max-lg:size-11"
          >
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-8 items-center justify-center rounded-lg transition-[background-color,color,opacity] group-focus-visible:ring-[3px] group-focus-visible:ring-ring/40",
                canSend || sending
                  ? "bg-primary text-primary-foreground group-hover:bg-primary/90"
                  : "bg-muted text-muted-foreground",
              )}
            >
              {sending ? <Spinner className="motion-reduce:animate-none" /> : <Send className="size-4" />}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- container

export interface AskAboutFileProps {
  source: FileSource;
  /** `askTarget(item, ctx)` (plan 11); null renders nothing. */
  target: AskTarget;
  /** After a question went (D-41: the Files page pins the chat to the dock). */
  onSent?: (conversationId: string) => void;
  /** Show the "Sent to … · Open chat" line after sending (default true). */
  showSent?: boolean;
  onOpenChat?: (conversationId: string) => void;
}

/** The textarea grows with its text up to `max-h-40` (6 lines). */
const MAX_FIELD_PX = 160;

export function AskAboutFile({ source, target, ...rest }: AskAboutFileProps) {
  if (!target) return null;
  // A new file or a new target starts a fresh composer (its own sent line and created chat).
  const key = `${locatorKey(source.item.locator)}|${target.kind === "chat" ? target.conversationId : target.agentId}`;
  return <AskComposer key={key} source={source} target={target} {...rest} />;
}

function AskComposer({
  source,
  target,
  onSent,
  showSent = true,
  onOpenChat,
}: Omit<AskAboutFileProps, "target"> & { target: AskDestination }) {
  const id = useId();
  const [state, dispatch] = useReducer(askReducer, INITIAL_ASK_STATE);
  const { send, pending } = useAskAboutFile(source, askEffectiveTarget(target, state));
  const field = useRef<HTMLTextAreaElement>(null);
  const agent = source.item.agent;
  const agentName = agent?.name ?? "the agent";

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text changes
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, MAX_FIELD_PX)}px`;
  }, [state.text]);

  const submit = useCallback(() => {
    if (pending || state.phase === "sending" || state.text.trim() === "") return;
    void submitQuestion({ send, dispatch, onSent, toast: (m) => toast.error(m), agentName }, state.text).then(
      () => field.current?.focus({ preventScroll: true }),
    );
  }, [pending, state.phase, state.text, send, onSent, agentName]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "Escape" && state.text === "") {
      // § Interaction: Escape in an empty Ask field moves focus to the viewer's name heading.
      const heading = e.currentTarget
        .closest('[data-testid="file-viewer"]')
        ?.querySelector<HTMLElement>('[data-testid="file-viewer-name"]');
      if (heading) {
        e.preventDefault();
        heading.focus();
      }
    }
  };

  return (
    <AskAboutFileView
      id={id}
      agentId={agent?.id ?? (target.kind === "new" ? target.agentId : "")}
      agentName={agentName}
      fileName={source.item.name}
      target={target}
      state={state}
      showSent={showSent}
      textareaRef={field}
      onTextChange={(text) => dispatch({ type: "type", text })}
      onSubmit={submit}
      onKeyDown={onKeyDown}
      onOpenChat={onOpenChat}
    />
  );
}
