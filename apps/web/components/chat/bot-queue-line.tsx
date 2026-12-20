export function BotQueueLine({ count, show }: { count: number; show: () => void }) {
  if (!count) return null;
  const label = `${count} queued · runs after the current answer`;
  return (
    <div role="status" data-testid="bot-queue-line" className="mb-1 flex min-w-0 justify-center">
      <button
        type="button"
        title={label}
        aria-label={`Show ${count} queued ${count === 1 ? "message" : "messages"}`}
        onClick={show}
        data-testid="bot-queue-line-show"
        className="flex h-8 min-w-0 max-w-full items-center gap-2 rounded-full border bg-card px-3 text-[12.5px] text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-lg:h-11"
      >
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50" />
        <span className="truncate">{label}</span>
      </button>
    </div>
  );
}
