"use client";

import { type AgentDelivery, AgentDeliveryText, hasChatSecret } from "@ocw/contracts";
import { Check, Pencil, Send } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useId, useRef } from "react";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { Say } from "./language";

export type DeliveryPreview = Pick<AgentDelivery, "kind" | "subject"> & {
  id: string;
  recipient: string;
  state: "ready" | "sending" | "sent" | "blocked";
  reason?: string;
};

// Only the live owner's desk can replace a transcript body. A quoted or older draft stays ordinary text.
export const DraftContext = createContext<{ id: string; body: ReactNode } | null>(null);
export function DraftBody({ messageId, children }: { messageId: string; children: ReactNode }) {
  const draft = useContext(DraftContext);
  return draft?.id === messageId ? draft.body : children;
}

export function DeliveryCard({
  preview,
  say,
  onEdit,
  onSend,
  editor,
}: {
  preview: DeliveryPreview;
  say: Say;
  onEdit: () => void;
  onSend: () => void;
  editor: {
    editing: boolean;
    start(): void;
    done(): void;
    cancel(): void;
    change(text: string): void;
  };
}) {
  const { kind, subject, recipient, state, reason } = preview;
  const input = useRef<HTMLTextAreaElement>(null);
  const feedback = useId();
  const editing = state === "ready" && editor.editing;
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  const invalid = editing && !AgentDeliveryText.safeParse(subject).success;
  const label =
    kind === "notice"
      ? say("Aviso", "Notice")
      : kind === "question"
        ? say("Pregunta", "Question")
        : say("Petición", "Request");
  return (
    <section
      aria-label={label}
      data-testid="agent-delivery"
      data-state={state}
      className="my-1 w-full max-w-lg overflow-hidden rounded-2xl border bg-card text-card-foreground shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-2.5 px-4 pt-4">
        <UserAvatar name={recipient} className="size-8 text-xs" />
        <bdi className="min-w-0 flex-1 text-sm font-semibold wrap-anywhere">{recipient}</bdi>
        <span className="text-xs text-muted-foreground">{label}</span>
      </div>
      {editing ? (
        <div className="px-3 py-3">
          <Textarea
            ref={input}
            data-testid="delivery-text"
            dir="auto"
            aria-label={say("Mensaje", "Message")}
            aria-invalid={invalid}
            aria-describedby={feedback}
            className="field-sizing-content max-h-64 min-h-24 resize-y rounded-xl text-base md:text-[15px]"
            rows={4}
            value={subject}
            onChange={(event) => editor.change(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.stopPropagation();
                editor.cancel();
              }
            }}
          />
          <div id={feedback} className="mt-1.5 flex gap-2 px-1 text-xs text-muted-foreground">
            <span role="status" className="text-destructive">
              {invalid &&
                (!subject.trim()
                  ? say("Escribe un mensaje.", "Write a message.")
                  : subject.length > 800
                    ? say("Acorta el mensaje.", "Shorten your message.")
                    : hasChatSecret(subject)
                      ? say("Quita las credenciales.", "Remove credentials.")
                      : say("Quita los caracteres invisibles.", "Remove invisible characters."))}
            </span>
            <span className="ml-auto tabular-nums">{subject.length}/800</span>
          </div>
        </div>
      ) : (
        <p dir="auto" className="px-4 py-4 text-[15px] leading-relaxed whitespace-pre-wrap wrap-anywhere">
          {subject}
        </p>
      )}
      {state === "ready" ? (
        <div className="flex flex-wrap items-center justify-end gap-1 border-t bg-muted/20 px-2.5 py-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="mr-auto rounded-xl px-2 text-muted-foreground max-md:h-11"
            onClick={editing ? editor.cancel : onEdit}
          >
            {editing ? say("Cancelar", "Cancel") : say("Pedir cambios", "Ask for edits")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="rounded-xl px-2 max-md:h-11"
            onClick={editing ? editor.done : editor.start}
            disabled={invalid}
          >
            {editing ? (
              <Check className="size-3.5" aria-hidden />
            ) : (
              <Pencil className="size-3.5" aria-hidden />
            )}
            {editing ? say("Listo", "Done") : say("Editar", "Edit")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="rounded-xl max-md:h-11"
            onClick={onSend}
            disabled={invalid}
          >
            <Send className="size-3.5" aria-hidden />
            {say("Enviar", "Send")}
          </Button>
        </div>
      ) : (
        <div
          role="status"
          className="flex items-center gap-2 border-t px-4 py-3 text-sm text-muted-foreground wrap-anywhere"
        >
          {state === "sent" ? (
            <>
              <Check aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />
              {say("Enviado", "Sent")}
            </>
          ) : state === "sending" ? (
            <>
              <Spinner className="size-4" />
              {say("Enviando…", "Sending…")}
            </>
          ) : (
            reason
          )}
        </div>
      )}
    </section>
  );
}
