"use client";

import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  PanelLeft,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { type KeyboardEvent, type RefObject, useEffect, useState } from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PDF_ZOOM_PERCENTS, type PdfZoom, parsePageInput, stepZoom, zoomLabel } from "@/lib/pdf-keys";
import { cn } from "@/lib/utils";

/**
 * The PDF viewer's toolbar (07.25 D-17, UI-SPEC § 7.1): pages toggle, previous/next page, the page-number field,
 * zoom out/in and the zoom menu, and search with its match count and previous/next match. Controlled: the viewer owns
 * every value and talks to pdf.js; this file never imports it.
 *
 * Widths come from the toolbar's own container: below 560 px the row is compact (page field with "/ {N}", the zoom
 * menu, a Search button whose row replaces the page controls), at 560 px or more everything shows, and the pages
 * toggle only at 600 px or more. Below 1024 px every icon button is 44 × 44 and every field 44 px tall with 16 px text.
 */

export interface PdfToolbarProps {
  page: number;
  pageCount: number;
  zoom: PdfZoom;
  /** The viewer's actual scale (also under a fit mode): zoom out/in step from it and stop at 50 % / 400 %. */
  scale: number;
  pagesOpen: boolean;
  /** The compact search row is open (below 560 px; at 560 px or more the field always shows). */
  searchOpen: boolean;
  query: string;
  /** The match count's words ("Searching…", "{i} of {n}", "No matches", or nothing). */
  matchLabel: string;
  hasMatches: boolean;
  /** Before a document is ready every control is off. */
  disabled?: boolean;
  /** The search field, for the region's keys (⌘/Ctrl+F focuses it; Enter steps through matches). */
  searchRef?: RefObject<HTMLInputElement | null>;
  onPage(page: number): void;
  onZoom(zoom: PdfZoom): void;
  onQuery(query: string): void;
  onFind(direction: "next" | "previous"): void;
  onTogglePages(): void;
  onSearchOpen(): void;
  onSearchClose(): void;
}

const ICON_BUTTON = "max-lg:size-11";
const FIELD = "h-8 max-lg:h-11 max-lg:text-base";

export function PdfToolbar({
  page,
  pageCount,
  zoom,
  scale,
  pagesOpen,
  searchOpen,
  query,
  matchLabel,
  hasMatches,
  disabled = false,
  searchRef,
  onPage,
  onZoom,
  onQuery,
  onFind,
  onTogglePages,
  onSearchOpen,
  onSearchClose,
}: PdfToolbarProps) {
  const [zoomOpen, setZoomOpen] = useState(false);
  const level = zoomLabel(zoom);
  const canZoomOut = !disabled && stepZoom(scale, -1) !== null;
  const canZoomIn = !disabled && stepZoom(scale, 1) !== null;
  const zoomTo = (direction: 1 | -1) => {
    const percent = stepZoom(scale, direction);
    if (percent !== null) onZoom(percent);
  };

  return (
    <div data-testid="pdf-toolbar" className="@container shrink-0 border-b bg-background">
      <div className="flex h-11 items-center gap-1 px-2">
        <div
          data-pdf-nav=""
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1 @[35rem]:flex-none",
            searchOpen && "@max-[35rem]:hidden",
          )}
        >
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="pdf-pages-toggle"
            className={cn("hidden @[37.5rem]:inline-flex", ICON_BUTTON)}
            aria-label={pagesOpen ? "Hide pages" : "Show pages"}
            aria-pressed={pagesOpen}
            disabled={disabled}
            onClick={onTogglePages}
          >
            <PanelLeft />
          </Button>
          <span aria-hidden className="mx-1 hidden h-5 w-px bg-border @[37.5rem]:block" />
          <Button
            variant="ghost"
            size="icon-sm"
            className={ICON_BUTTON}
            aria-label="Previous page"
            disabled={disabled || page <= 1}
            onClick={() => onPage(page - 1)}
          >
            <ChevronLeft />
          </Button>
          <span className="hidden text-[13px] text-muted-foreground @[40rem]:inline">Page</span>
          <PageField page={page} pageCount={pageCount} disabled={disabled} onPage={onPage} />
          {pageCount > 0 ? (
            <>
              <span className="hidden shrink-0 text-[13px] text-muted-foreground tabular-nums @[35rem]:inline">
                of {pageCount}
              </span>
              <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums @[35rem]:hidden">
                / {pageCount}
              </span>
            </>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            className={ICON_BUTTON}
            aria-label="Next page"
            disabled={disabled || page >= pageCount}
            onClick={() => onPage(page + 1)}
          >
            <ChevronRight />
          </Button>
          <span aria-hidden className="mx-1 hidden h-5 w-px bg-border @[35rem]:block" />
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn("hidden @[35rem]:inline-flex", ICON_BUTTON)}
            aria-label="Zoom out"
            disabled={!canZoomOut}
            onClick={() => zoomTo(-1)}
          >
            <ZoomOut />
          </Button>
          <div className="ml-auto shrink-0 @[35rem]:ml-0">
            <AiChatMenu
              title="Zoom"
              testId="pdf-zoom-menu"
              open={zoomOpen}
              onOpenChange={setZoomOpen}
              trigger={
                <button
                  type="button"
                  data-testid="pdf-zoom"
                  aria-label={`Zoom, ${level}`}
                  disabled={disabled}
                  className={cn(
                    buttonVariants({ variant: "outline", size: "sm" }),
                    "tabular-nums max-lg:h-11",
                  )}
                >
                  {level}
                  <ChevronDown aria-hidden />
                </button>
              }
            >
              <ZoomItem zoom="page-width" current={zoom} onZoom={onZoom} />
              <ZoomItem zoom="page-fit" current={zoom} onZoom={onZoom} />
              <AiChatMenuSeparator />
              {PDF_ZOOM_PERCENTS.map((percent) => (
                <ZoomItem key={percent} zoom={percent} current={zoom} onZoom={onZoom} />
              ))}
            </AiChatMenu>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn("hidden @[35rem]:inline-flex", ICON_BUTTON)}
            aria-label="Zoom in"
            disabled={!canZoomIn}
            onClick={() => zoomTo(1)}
          >
            <ZoomIn />
          </Button>
          {searchOpen ? null : (
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn("@[35rem]:hidden", ICON_BUTTON)}
              aria-label="Search in this PDF"
              disabled={disabled}
              onClick={onSearchOpen}
            >
              <Search />
            </Button>
          )}
        </div>
        <div
          data-pdf-search-row={searchOpen ? "open" : "closed"}
          className={cn(
            "min-w-0 flex-1 items-center justify-end gap-1 @[35rem]:flex",
            searchOpen ? "flex" : "hidden",
          )}
        >
          <div className="relative min-w-0 flex-1 @[35rem]:max-w-48">
            <Search
              aria-hidden
              className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-3.5 text-muted-foreground"
            />
            <Input
              ref={searchRef}
              data-testid="pdf-search"
              type="search"
              value={query}
              disabled={disabled}
              placeholder="Search in this PDF"
              aria-label="Search in this PDF"
              className={cn("w-full pl-8", FIELD)}
              onChange={(event) => onQuery(event.currentTarget.value)}
            />
          </div>
          <span
            role="status"
            data-testid="pdf-match-count"
            className="shrink-0 whitespace-nowrap px-1 text-muted-foreground text-xs tabular-nums"
          >
            {matchLabel}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            className={ICON_BUTTON}
            aria-label="Previous match"
            disabled={disabled || !hasMatches}
            onClick={() => onFind("previous")}
          >
            <ChevronUp />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className={ICON_BUTTON}
            aria-label="Next match"
            disabled={disabled || !hasMatches}
            onClick={() => onFind("next")}
          >
            <ChevronDown />
          </Button>
          {searchOpen ? (
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn("@[35rem]:hidden", ICON_BUTTON)}
              aria-label="Close search"
              onClick={onSearchClose}
            >
              <X />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The page-number field: Enter or blur jumps; anything out of range or not a number resets to the current page. */
function PageField({
  page,
  pageCount,
  disabled,
  onPage,
}: {
  page: number;
  pageCount: number;
  disabled: boolean;
  onPage(page: number): void;
}) {
  const [draft, setDraft] = useState(String(page));
  useEffect(() => {
    setDraft(String(page));
  }, [page]);
  const commit = () => {
    const next = parsePageInput(draft, pageCount, page);
    setDraft(String(next));
    if (next !== page) onPage(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    commit();
  };
  return (
    <Input
      data-testid="pdf-page-input"
      inputMode="numeric"
      autoComplete="off"
      value={draft}
      disabled={disabled}
      aria-label={`Page number, ${pageCount} pages`}
      className={cn("w-12 shrink-0 px-1 text-center tabular-nums", FIELD)}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={commit}
      onKeyDown={onKeyDown}
    />
  );
}

function ZoomItem({
  zoom,
  current,
  onZoom,
}: {
  zoom: PdfZoom;
  current: PdfZoom;
  onZoom(zoom: PdfZoom): void;
}) {
  const checked = zoom === current;
  return (
    <AiChatMenuItem
      // An invisible check keeps every label aligned (the sheet sizes icons itself).
      icon={<Check aria-hidden className={cn("size-3.5", !checked && "invisible")} />}
      onSelect={() => onZoom(zoom)}
    >
      <span className="tabular-nums">{zoomLabel(zoom)}</span>
      {checked ? <span className="sr-only">, current</span> : null}
    </AiChatMenuItem>
  );
}
