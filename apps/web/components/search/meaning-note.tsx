import { cn } from "@/lib/utils";

const explanation = "Some results match what you meant, not only the words you typed.";

export function MeaningNote({ inline = false }: { inline?: boolean }) {
  return (
    <span
      role="note"
      data-testid="search-meaning-note"
      title={explanation}
      className={cn("text-muted-foreground text-xs", !inline && "block shrink-0 border-t px-4 py-2")}
    >
      Includes meaning matches<span className="sr-only">. {explanation}</span>
    </span>
  );
}
