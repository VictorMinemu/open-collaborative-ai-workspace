"use client";

import type { Attachment } from "@ocw/contracts";
import { ImageOff, Maximize2 } from "lucide-react";
import { useState } from "react";
import { Lightbox, type LightboxImage, type LightboxMenu } from "@/components/chat/attachments/lightbox";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * An image in the viewer (D-18, D-42, UI-SPEC § 8): a fitted preview in a button that opens the one lightbox, with
 * arrows across `gallery` (the folder's or the message's images) and the host's file menu. No zoom, pan or arrows in
 * the pane (U-6). Only raster types reach it: SVG is shown as code (F3). `src` null: the source is still loading.
 */
export function ImageBody({
  name,
  src,
  gallery,
  menu,
}: {
  name: string;
  src: string | null;
  gallery?: { images: ReadonlyArray<Attachment | LightboxImage>; index: number };
  menu?: LightboxMenu;
}) {
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);

  if (src === null) {
    return (
      <div data-testid="image-body" className="flex min-h-0 flex-1 items-center justify-center p-6">
        <Skeleton className="aspect-[4/3] w-full max-w-md motion-reduce:animate-none" />
      </div>
    );
  }

  if (broken === src) {
    return (
      <div
        data-testid="image-body"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 bg-muted/40 p-6 text-muted-foreground"
      >
        <ImageOff aria-hidden className="size-5" />
        <span className="max-w-full truncate text-[13px]">{name}</span>
      </div>
    );
  }

  const images = gallery?.images ?? [{ id: src, name, src }];
  return (
    <div data-testid="image-body" className="flex min-h-0 flex-1 bg-muted/40 p-4">
      <button
        type="button"
        aria-label={`View ${name} full screen`}
        onClick={() => setOpen(true)}
        className="group relative flex min-h-0 min-w-0 flex-1 cursor-zoom-in items-center justify-center rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        {/* biome-ignore lint/performance/noImgElement: an object URL or a short-lived API URL; next/image cannot load it */}
        <img
          src={src}
          alt={name}
          draggable={false}
          onError={() => setBroken(src)}
          className="max-h-full max-w-full select-none object-contain"
        />
        <span
          aria-hidden
          className="pointer-events-none absolute right-2 bottom-2 rounded-md bg-background/85 p-1 text-muted-foreground opacity-0 shadow-xs transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        >
          <Maximize2 className="size-3" />
        </span>
      </button>
      {open ? (
        <Lightbox images={images} index={gallery?.index ?? 0} onClose={() => setOpen(false)} menu={menu} />
      ) : null}
    </div>
  );
}
