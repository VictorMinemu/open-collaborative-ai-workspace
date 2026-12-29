"use client";

import type { Attachment } from "@ocw/contracts";
import { ImageOff } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { FileActionMenu } from "@/components/files/file-action-menu";
import { useRuntimeConfig } from "@/lib/config";
import { cn } from "@/lib/utils";
import {
  type CardViewer,
  ChatFileContextMenu,
  chatFileHandlers,
  FileCard,
  isMenuKey,
  useChatFile,
} from "./file-card";
import { imageBox } from "./files";
import { useChatImageSrc } from "./image-src";

/** Most image tiles shown under a message; the last one carries "+N" for the rest (all open in the lightbox). */
const MAX_TILES = 4;
const SINGLE_MAX_W = 480;
const SINGLE_MAX_H = 360;

/**
 * The files of a message (CHAT-12): images first, as one large preview or a 2-column grid of up to four tiles, then a
 * card per other file. Images load the API's webp preview (never the original, T-04-12-02) with their box reserved
 * from the stored dimensions, so nothing jumps while they load.
 *
 * With `viewer` (a chat that hosts the shared viewer, 07.25 D-42) every file carries the one file menu: a card opens the
 * viewer dialog and has its ⋯, a tile keeps opening the lightbox and opens the menu on a right-click or Shift+F10.
 * Without it (AI chats, a share view, the Work Zone stream) everything renders exactly as before.
 */
export function MessageAttachments({
  attachments,
  onOpenImage,
  className,
  viewer,
}: {
  attachments: Attachment[] | undefined;
  onOpenImage: (index: number) => void;
  /** Extra classes for the column (e.g. `items-end` for a right-aligned Work Zone prompt, 06.1). */
  className?: string;
  /** The chat these files are shown in and whether the viewer may post there. */
  viewer?: CardViewer;
}) {
  const list = attachments ?? [];
  if (list.length === 0) return null;
  const images = list.filter((a) => a.isImage && a.previewUrl);
  const files = list.filter((a) => !(a.isImage && a.previewUrl));
  return (
    <div className={cn("mt-1.5 flex flex-col gap-1.5", className)} data-testid="message-attachments">
      {images.length === 1 && images[0] ? (
        <SingleImage image={images[0]} onOpen={() => onOpenImage(0)} viewer={viewer} />
      ) : images.length > 1 ? (
        <ImageGrid images={images} onOpen={onOpenImage} viewer={viewer} />
      ) : null}
      {files.map((a) => (
        <FileCard key={a.id} attachment={a} {...(viewer ? { viewer } : {})} />
      ))}
    </div>
  );
}

function Preview({ image, className, sizes }: { image: Attachment; className?: string; sizes?: string }) {
  const { apiUrl } = useRuntimeConfig();
  const [state, setState] = useState<"loading" | "loaded" | "error">("loading");
  const { src, failed } = useChatImageSrc(image.id, `${apiUrl}${image.previewUrl}`);
  if (state === "error" || failed) {
    return (
      <span className="flex size-full flex-col items-center justify-center gap-1.5 p-2 text-muted-foreground">
        <ImageOff className="size-5" />
        <span className="max-w-full truncate text-[11.5px]">{image.filename}</span>
      </span>
    );
  }
  // The installed desktop's copy is still loading: the tile keeps its reserved box.
  if (!src) return null;
  return (
    // biome-ignore lint/performance/noImgElement: an authorized API redirect to a short-lived URL, not a static asset
    <img
      src={src}
      alt={image.filename}
      width={image.width ?? undefined}
      height={image.height ?? undefined}
      sizes={sizes}
      loading="lazy"
      decoding="async"
      draggable={false}
      data-testid="attachment-image"
      onLoad={() => setState("loaded")}
      onError={() => setState("error")}
      className={cn(
        "size-full object-cover transition-opacity duration-200",
        state === "loading" ? "opacity-0" : "opacity-100",
        className,
      )}
    />
  );
}

const tileClass =
  "relative block overflow-hidden rounded-lg border bg-muted outline-none transition-[filter,box-shadow] hover:brightness-[0.96] focus-visible:ring-[3px] focus-visible:ring-ring/40 dark:hover:brightness-110";

/** What a tile needs from its menu: the keys that open it (Shift+F10, the menu key). */
type TileKeys = { onKeyDown?: (e: KeyboardEvent<HTMLButtonElement>) => void };

/**
 * A tile's file menu (UI-SPEC § 10.1 Images): a right-click opens it at the pointer, Shift+F10 or the menu key as a
 * sheet (the tree rows' trigger-less menu); a click keeps opening the lightbox. Without `viewer` the tile is as before.
 */
function TileMenu({
  image,
  viewer,
  onOpen,
  className,
  children,
}: {
  image: Attachment;
  viewer: CardViewer | undefined;
  onOpen: () => void;
  className?: string;
  children: (keys: TileKeys) => ReactNode;
}) {
  if (!viewer) return children({});
  return (
    <ViewerTileMenu image={image} viewer={viewer} onOpen={onOpen} className={className}>
      {children}
    </ViewerTileMenu>
  );
}

function ViewerTileMenu({
  image,
  viewer,
  onOpen,
  className,
  children,
}: {
  image: Attachment;
  viewer: CardViewer;
  onOpen: () => void;
  className: string | undefined;
  children: (keys: TileKeys) => ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { item, ctx } = useChatFile(image, viewer, { menuOpen });
  const tile = useRef<HTMLElement | null>(null);
  const keyOpenedAt = useRef<number | null>(null);
  const handlers = chatFileHandlers(item, image, ctx, () => tile.current, { open: onOpen });
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!isMenuKey(e)) return;
    e.preventDefault();
    tile.current = e.currentTarget;
    keyOpenedAt.current = Date.now();
    setMenuOpen(true);
  };
  // The trigger-less menu is a sibling of the right-click area, never inside it: its portaled sheet and dialogs bubble
  // through the React tree, and a right-click there must not open the tile's context menu too.
  return (
    <>
      <ChatFileContextMenu
        item={item}
        ctx={ctx}
        handlers={handlers}
        keyOpenedAt={keyOpenedAt}
        className={className}
      >
        {children({ onKeyDown })}
      </ChatFileContextMenu>
      <FileActionMenu
        item={item}
        ctx={ctx}
        handlers={handlers}
        open={menuOpen}
        onOpenChange={(next) => {
          setMenuOpen(next);
          if (!next) keyOpenedAt.current = null;
        }}
      />
    </>
  );
}

function SingleImage({
  image,
  onOpen,
  viewer,
}: {
  image: Attachment;
  onOpen: () => void;
  viewer: CardViewer | undefined;
}) {
  const box = imageBox(image.width, image.height, SINGLE_MAX_W, SINGLE_MAX_H);
  return (
    <TileMenu image={image} viewer={viewer} onOpen={onOpen} className="max-w-full">
      {(keys) => (
        <button
          type="button"
          onClick={onOpen}
          onKeyDown={keys.onKeyDown}
          aria-label={`Open ${image.filename}`}
          data-testid="attachment-tile"
          className={cn(tileClass, "max-w-full")}
          style={{ width: box.width, aspectRatio: `${box.width} / ${box.height}` }}
        >
          <Preview image={image} />
        </button>
      )}
    </TileMenu>
  );
}

function ImageGrid({
  images,
  onOpen,
  viewer,
}: {
  images: Attachment[];
  onOpen: (index: number) => void;
  viewer: CardViewer | undefined;
}) {
  const shown = images.slice(0, MAX_TILES);
  const extra = images.length - shown.length;
  return (
    <div className="grid w-full max-w-[26rem] grid-cols-2 gap-1">
      {shown.map((image, i) => {
        // Three images: the first one spans the row, so the grid stays a rectangle.
        const wide = shown.length === 3 && i === 0;
        const more = extra > 0 && i === shown.length - 1;
        // With a menu the tile sits in its menu's wrapper, which takes the grid cell (the column span).
        const span = wide ? "col-span-2" : undefined;
        return (
          <TileMenu key={image.id} image={image} viewer={viewer} onOpen={() => onOpen(i)} className={span}>
            {(keys) => (
              <button
                type="button"
                onClick={() => onOpen(i)}
                onKeyDown={keys.onKeyDown}
                aria-label={more ? `Open ${image.filename} and ${extra} more` : `Open ${image.filename}`}
                data-testid="attachment-tile"
                className={cn(tileClass, wide ? "aspect-[2/1]" : "aspect-square", viewer ? "w-full" : span)}
              >
                <Preview image={image} sizes="(max-width: 640px) 50vw, 208px" />
                {more ? (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/50 font-semibold text-white text-xl tracking-tight">
                    +{extra}
                  </span>
                ) : null}
              </button>
            )}
          </TileMenu>
        );
      })}
    </div>
  );
}
