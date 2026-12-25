"use client";

import type { AgentDelivery } from "@ocw/contracts";
import { Check, Pencil, Send } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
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
}: {
  preview: DeliveryPreview;
  say: Say;
  onEdit: () => void;
  onSend: () => void;
}) {
  const { kind, subject, recipient, state, reason } = preview;
  const label = kind === "notice" ? say("Aviso", "Notice") : say("Petición", "Request");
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
      <p dir="auto" className="px-4 py-4 text-[15px] leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {subject}
      </p>
      {state === "ready" ? (
        <div className="flex flex-wrap items-center justify-end gap-1 border-t bg-muted/20 px-2.5 py-2">
          <Button type="button" variant="ghost" className="rounded-xl px-3 max-md:h-11" onClick={onEdit}>
            <Pencil className="size-3.5" aria-hidden />
            {say("Pedir cambios", "Ask for edits")}
          </Button>
          <Button type="button" className="rounded-xl max-md:h-11" onClick={onSend}>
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
