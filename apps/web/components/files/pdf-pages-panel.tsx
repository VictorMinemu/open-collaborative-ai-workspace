"use client";

import { memo, useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * The PDF pages panel (07.25 D-17, UI-SPEC § 7.2): one button per page, named "Page {n}", with a 96 px thumbnail
 * drawn only once it scrolls into view (a skeleton until then). The current page carries `aria-current="page"` and
 * scrolls into view when it changes; a click jumps. The viewer draws the thumbnails (`renderThumbnail`); this file
 * never imports pdf.js.
 */

export interface PdfPagesPanelProps {
  pageCount: number;
  current: number;
  /** Draws page `pageNumber` into `canvas` (96 px wide); resolves once drawn. */
  renderThumbnail(pageNumber: number, canvas: HTMLCanvasElement): Promise<void>;
  onJump(pageNumber: number): void;
  className?: string;
}

export function PdfPagesPanel({
  pageCount,
  current,
  renderThumbnail,
  onJump,
  className,
}: PdfPagesPanelProps) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const pages = Array.from({ length: pageCount }, (_, i) => i + 1);
  return (
    <nav
      ref={setRoot}
      aria-label="Pages"
      data-testid="pdf-pages"
      className={cn("w-36 shrink-0 overflow-y-auto border-r bg-background px-2 py-3", className)}
    >
      <ul className="grid gap-1">
        {pages.map((n) => (
          <li key={n}>
            <PageThumb
              pageNumber={n}
              current={n === current}
              root={root}
              renderThumbnail={renderThumbnail}
              onJump={onJump}
            />
          </li>
        ))}
      </ul>
    </nav>
  );
}

const PageThumb = memo(function PageThumb({
  pageNumber,
  current,
  root,
  renderThumbnail,
  onJump,
}: {
  pageNumber: number;
  current: boolean;
  root: HTMLElement | null;
  renderThumbnail: PdfPagesPanelProps["renderThumbnail"];
  onJump(pageNumber: number): void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [drawn, setDrawn] = useState<"pending" | "done" | "failed">("pending");

  // Seen once → drawn once.
  useEffect(() => {
    if (visible) return;
    const button = buttonRef.current;
    if (!button || !root) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { root, rootMargin: "200px 0px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [root, visible]);

  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    renderThumbnail(pageNumber, canvas).then(
      () => {
        if (!cancelled) setDrawn("done");
      },
      () => {
        if (!cancelled) setDrawn("failed");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [visible, pageNumber, renderThumbnail]);

  useEffect(() => {
    if (current) buttonRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={`Page ${pageNumber}`}
      aria-current={current ? "page" : undefined}
      onClick={() => onJump(pageNumber)}
      className="grid w-full justify-items-center gap-1 rounded-md py-1.5 outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
    >
      <canvas
        ref={canvasRef}
        aria-hidden
        className={cn(
          "bg-white",
          current ? "ring-2 ring-primary" : "ring-1 ring-border",
          drawn !== "done" && "hidden",
        )}
      />
      {drawn === "pending" ? (
        <Skeleton
          className={cn(
            "h-[124px] w-24 rounded-none",
            current ? "ring-2 ring-primary" : "ring-1 ring-border",
          )}
        />
      ) : drawn === "failed" ? (
        <span
          aria-hidden
          className={cn("h-[124px] w-24 bg-muted", current ? "ring-2 ring-primary" : "ring-1 ring-border")}
        />
      ) : null}
      <span aria-hidden className="text-[12px] text-muted-foreground tabular-nums">
        {pageNumber}
      </span>
    </button>
  );
});
