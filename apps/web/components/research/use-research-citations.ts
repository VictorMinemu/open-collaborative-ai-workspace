"use client";

import type { MessageResearch } from "@ocw/contracts";
import { type RefObject, useEffect, useMemo, useRef } from "react";
import type { Citations } from "@/components/markdown/markdown";
import { sourceLabel } from "./report-sources";

/** A report can be open twice, e.g. in the thread and a pinned sheet. Navigate inside this copy. */
export function useResearchCitations(
  messageId: string,
  sources: MessageResearch["sources"],
  report: RefObject<HTMLDivElement | null>,
  setExpanded: (next: boolean) => void,
): Citations {
  const frame = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );
  return useMemo(
    () => ({
      sources: new Map(sources.map(({ n, title, host }) => [n, { title: sourceLabel(title, host), host }])),
      onCite(n: number) {
        setExpanded(true);
        // Wait for the clamp to be removed before asking the chat to reveal the source.
        if (frame.current !== null) cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          const source = report.current?.querySelector<HTMLElement>(`#research-${messageId}-src-${n}`);
          if (!source) return;
          const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          source.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
          source.focus({ preventScroll: true });
          if (!reduced) {
            source.animate([{ backgroundColor: "var(--brand-soft)" }, { backgroundColor: "transparent" }], {
              duration: 1500,
              easing: "ease-out",
            });
          }
        });
      },
    }),
    [messageId, sources, report, setExpanded],
  );
}
