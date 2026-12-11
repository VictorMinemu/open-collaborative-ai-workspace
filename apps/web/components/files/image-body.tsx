"use client";

import type { Attachment } from "@ocw/contracts";
import { ImageOff, Maximize2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Lightbox, type LightboxImage, type LightboxMenu } from "@/components/chat/attachments/lightbox";
import { Skeleton } from "@/components/ui/skeleton";

/** A gallery read when the lightbox opens: its images, the open one's index, and what frees their object URLs. */
export interface LoadedGallery {
  images: ReadonlyArray<LightboxImage>;
  index: number;
  release(): void;
}

/** What the lightbox shows once open: the given or loaded images, and the release of the loaded ones. */
interface OpenLightbox {
  images: ReadonlyArray<Attachment | LightboxImage>;
  index: number;
  release?: () => void;
}

/**
 * An image in the viewer (D-18, D-42, UI-SPEC § 8): a fitted preview in a button that opens the one lightbox, with
 * arrows across `gallery` (the message's images) or the images `loadGallery` reads when it opens (a folder's, never
 * fetched before the person asks for them), and the host's file menu. No zoom, pan or arrows in the pane (U-6). Only
 * raster types reach it: SVG is shown as code (F3). `src` null: the source is still loading.
 */
export function ImageBody({
  name,
  src,
  gallery,
  loadGallery,
  menu,
}: {
  name: string;
  src: string | null;
  gallery?: { images: ReadonlyArray<Attachment | LightboxImage>; index: number };
  /** Reads the folder's images when the lightbox opens; null or a failure opens this image alone. */
  loadGallery?: ((current: LightboxImage) => Promise<LoadedGallery | null>) | undefined;
  menu?: LightboxMenu | undefined;
}) {
  const [shown, setShown] = useState<OpenLightbox | null>(null);
  const [opening, setOpening] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);
  // The loaded gallery's object URLs go when the lightbox closes, and when the viewer goes while it is open.
  const release = useRef<(() => void) | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      release.current?.();
      release.current = null;
    };
  }, []);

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

  const current: LightboxImage = { id: src, name, src };
  const images = gallery?.images ?? [current];
  const show = (next: OpenLightbox) => {
    release.current = next.release ?? null;
    setShown(next);
  };
  const onOpen = () => {
    if (opening) return;
    const alone = { images, index: gallery?.index ?? 0 };
    if (!loadGallery) {
      show(alone);
      return;
    }
    setOpening(true);
    loadGallery(current)
      .catch(() => null)
      .then((loaded) => {
        if (!live.current) {
          loaded?.release();
          return;
        }
        setOpening(false);
        show(loaded && loaded.images.length > 1 ? loaded : alone);
        if (loaded && loaded.images.length <= 1) loaded.release();
      });
  };
  const onClose = () => {
    release.current?.();
    release.current = null;
    setShown(null);
  };
  return (
    <div data-testid="image-body" className="flex min-h-0 flex-1 bg-muted/40 p-4">
      <button
        type="button"
        aria-label={`View ${name} full screen`}
        aria-busy={opening || undefined}
        onClick={onOpen}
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
      {shown ? <Lightbox images={shown.images} index={shown.index} onClose={onClose} menu={menu} /> : null}
    </div>
  );
}
