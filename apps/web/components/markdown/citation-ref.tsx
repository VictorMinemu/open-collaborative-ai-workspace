import { createContext, useContext } from "react";
import { Tooltip } from "@/components/ui/tooltip";

export interface CitationSource {
  title: string;
  host: string;
}

export interface Citations {
  sources: ReadonlyMap<number, CitationSource>;
  onCite: (n: number) => void;
}

export const CitationContext = createContext<Citations | undefined>(undefined);

export function CitationRef({ n }: { n: number }) {
  const citations = useContext(CitationContext);
  const source = citations?.sources.get(n);
  if (!source || !citations) return `[${n}]`;
  return (
    <Tooltip content={`${source.title} — ${source.host}`} className="max-w-80 wrap-anywhere max-lg:hidden">
      <button
        type="button"
        className="inline-flex cursor-pointer items-center justify-center rounded-sm align-baseline font-medium text-[12px] text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11 max-lg:min-w-11"
        aria-label={`Source ${n}: ${source.title}`}
        data-testid="research-cite"
        data-n={n}
        onClick={() => citations.onCite(n)}
      >
        [{n}]
      </button>
    </Tooltip>
  );
}
