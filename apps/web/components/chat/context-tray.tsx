import { CONTEXT_REFS_MAX, CONTEXT_UNREADABLE_TEXT, type FileRef } from "@ocw/contracts";
import { FileText, Hash, MessagesSquare, Plus, SquareTerminal, X } from "lucide-react";
import { type AskContext, formatContextParam, suggestionLabel } from "@/lib/open-context";

export interface AskFile {
  ref: FileRef;
  name: string;
}
export function ContextUnreadable({ id }: { id?: string }) {
  return (
    <p role="alert" id={id} data-testid="context-unreadable" className="mt-1 text-[12px] text-destructive">
      {CONTEXT_UNREADABLE_TEXT}
    </p>
  );
}
export function ContextTray({
  suggestion,
  unavailable = false,
  attached,
  attach,
  remove,
  file,
  attachFile,
  removeFile,
}: {
  suggestion: AskContext | null;
  unavailable?: boolean;
  attached: AskContext[];
  attach: (item: AskContext) => void;
  remove: (i: number) => void;
  file?: AskFile | null;
  attachFile?: (() => void) | undefined;
  removeFile?: () => void;
}) {
  const offer =
    !unavailable &&
    attached.length < CONTEXT_REFS_MAX &&
    suggestion &&
    !attached.some((c) => formatContextParam(c.ref) === formatContextParam(suggestion.ref))
      ? suggestion
      : null;
  const askFile =
    !unavailable && attachFile && !file && attached.length < CONTEXT_REFS_MAX ? attachFile : null;
  if (!offer && !askFile && !attached.length && !file) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 pb-1.5" data-testid="context-tray">
      {attached.map(({ ref, label }, i) => (
        <AttachedChip
          key={formatContextParam(ref)}
          kind={ref.kind}
          label={unavailable ? `unavailable context ${i + 1}` : label}
          remove={() => remove(i)}
        />
      ))}
      {file && removeFile ? (
        <AttachedChip kind="file" label={unavailable ? "unavailable file" : file.name} remove={removeFile} />
      ) : null}
      {offer || askFile ? (
        <button
          data-testid="ask-context-suggestion"
          data-kind={askFile ? "file" : offer?.ref.kind}
          type="button"
          className="inline-flex h-7 min-w-0 max-w-full items-center gap-1 rounded-md border border-dashed px-2 text-[12px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
          onClick={
            askFile ??
            (() => {
              if (offer) attach(offer);
            })
          }
        >
          <Plus className="size-3 shrink-0" aria-hidden />
          <span className="truncate">
            {offer ? suggestionLabel(offer.ref, offer.label) : "Ask about this file"}
          </span>
        </button>
      ) : null}
    </div>
  );
}

function AttachedChip({
  kind,
  label,
  remove,
}: {
  kind: AskContext["ref"]["kind"] | "file";
  label: string;
  remove: () => void;
}) {
  const Icon =
    kind === "work_session"
      ? SquareTerminal
      : kind === "file"
        ? FileText
        : kind === "channel" && label.startsWith("#")
          ? Hash
          : MessagesSquare;
  return (
    <span
      data-testid="context-chip"
      data-kind={kind}
      className="inline-flex h-7 min-w-0 max-w-full items-center gap-1 rounded-md border bg-muted/40 pl-2 text-[12px] max-lg:h-11"
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="max-w-56 truncate" title={label}>
        {Icon === Hash ? (
          <>
            <span className="sr-only">#</span>
            {label.slice(1)}
          </>
        ) : (
          label
        )}
      </span>
      <button
        type="button"
        data-testid="context-chip-remove"
        aria-label={`Remove ${label}`}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:size-11"
        onClick={remove}
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}
