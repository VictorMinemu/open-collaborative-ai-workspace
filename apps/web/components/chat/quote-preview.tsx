"use client";
import { type Attachment, type Message, QuotePreview as Preview } from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { CornerUpLeft, X } from "lucide-react";
import Link from "next/link";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { chatKeys } from "@/lib/chat-queries";
import type { ComposerApi } from "./composer";

export function QuotePreview({
  quote,
  href,
  onJump,
  onRemove,
}: {
  quote: Preview;
  href?: string | undefined;
  onJump?: ((id: string) => void) | undefined;
  onRemove?: (() => void) | undefined;
}) {
  return (
    <div
      data-testid="quote-preview"
      className="my-1 flex min-w-0 max-w-full items-start gap-2 rounded-md border-primary border-l-2 bg-muted/60 px-2 py-1 text-sm"
    >
      <CornerUpLeft className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        {quote.state === "available" ? (
          <>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="truncate font-medium">{quote.author.displayName}</span>
              {quote.edited ? <span className="text-muted-foreground text-xs">Edited</span> : null}
            </div>
            <p className="line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground [overflow-wrap:anywhere]">
              {quote.excerpt || "Attachment"}
            </p>
            {href ? (
              <Link
                className="inline-flex min-h-11 items-center rounded px-1 font-medium text-primary text-xs underline-offset-2 hover:underline focus-visible:ring-2 lg:min-h-7"
                href={href}
                scroll={false}
                prefetch={false}
              >
                Jump to message
              </Link>
            ) : onJump ? (
              <button
                type="button"
                className="inline-flex min-h-11 items-center rounded px-1 font-medium text-primary text-xs underline-offset-2 hover:underline focus-visible:ring-2 lg:min-h-7"
                onClick={() => onJump(quote.id)}
              >
                Jump to message
              </button>
            ) : null}
          </>
        ) : (
          <span className="text-muted-foreground">Original message unavailable</span>
        )}
      </div>
      {onRemove ? (
        <button
          type="button"
          aria-label="Remove quote"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 lg:size-8"
          onClick={onRemove}
        >
          <X className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

export function quoteFields(id?: string) {
  return id ? { quotedMessageId: id } : {};
}

export type QuoteSubmission = { quotedMessageId?: string; restoreQuote?: () => void };
type Selection = { id: string; scope: string; href: string };
export type QuoteDraft = {
  id: string;
  preview: Preview | undefined;
  href: string;
  remove: () => void;
  loading: boolean;
};

/** The pending row holds the pointer, never the source. Even the draft is hydrated from a new authorized read. */
export function useQuoteDraft(
  viewerId: string,
  conversationId: string,
  rootId: string | null,
  composer: RefObject<ComposerApi | null>,
  linkFor: (message: Message) => string,
  enabled: boolean,
) {
  const scope = `${viewerId}:${conversationId}:${rootId ?? ""}`;
  const [selection, setSelection] = useState<Selection | null>(null);
  const current = useRef<string | null>(null);
  useEffect(() => {
    current.current = enabled ? scope : null;
    setSelection((prev) => (enabled && prev?.scope === scope ? prev : null));
    return () => {
      current.current = null;
    };
  }, [scope, enabled]);
  const selected = enabled && selection?.scope === scope ? selection : null;
  const id = selected?.id;
  const query = useQuery({
    queryKey: [...chatKeys.quote(conversationId, id ?? ""), viewerId],
    queryFn: ({ signal }) => api.get(`/api/v1/messages/${id}/quote-preview`, { schema: Preview, signal }),
    enabled: !!id,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
  });
  const focus = useCallback(
    () =>
      requestAnimationFrame(() => {
        if (current.current === scope) composer.current?.focus();
      }),
    [scope, composer],
  );
  const choose = useCallback(
    (message: Message) => {
      if (!enabled || message.conversationId !== conversationId || message.deletedAt) return;
      setSelection({ scope, id: message.id, href: linkFor(message) });
      focus();
    },
    [enabled, scope, conversationId, linkFor, focus],
  );
  const remove = useCallback(() => {
    setSelection(null);
    focus();
  }, [focus]);
  const take = useCallback(
    (body: string, files: Attachment[]): QuoteSubmission => {
      if (!selected) return {};
      setSelection(null);
      return {
        quotedMessageId: selected.id,
        restoreQuote: () => {
          if (current.current !== scope) return;
          setSelection((prev) => prev ?? selected);
          if (body) composer.current?.restoreDraft?.(body);
          for (const file of files) composer.current?.addServerAttachment(file);
          focus();
        },
      };
    },
    [selected, composer, scope, focus],
  );
  const draft: QuoteDraft | undefined = selected
    ? {
        id: selected.id,
        href: selected.href,
        remove,
        preview: query.isError ? { state: "unavailable" } : query.isFetching ? undefined : query.data,
        loading: query.isFetching,
      }
    : undefined;
  return { draft, choose, take };
}
