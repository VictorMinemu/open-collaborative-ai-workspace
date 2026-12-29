"use client";

import { Dialog } from "@base-ui/react/dialog";
import type { Attachment } from "@ocw/contracts";
import { ChevronLeft, ChevronRight, Download, Ellipsis, X } from "lucide-react";
import {
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { Spinner } from "@/components/ui/spinner";
import { useRuntimeConfig } from "@/lib/config";
import { cn } from "@/lib/utils";
import { formatBytes } from "./files";
import { useChatImageSrc } from "./image-src";

const SWIPE_PX = 50;

const iconButton =
  "inline-flex size-10 shrink-0 items-center justify-center rounded-full text-white/85 outline-none transition-colors hover:bg-white/15 hover:text-white focus-visible:ring-[3px] focus-visible:ring-white/40";

/**
 * An image from any root (07.25 D-18): chat attachments go through `toLightboxImage`; the sandbox and Saved pass their
 * own source (an object URL or a presigned GET) and either a download URL or a download action.
 */
export interface LightboxImage {
  id: string;
  name: string;
  src: string;
  /** A chat attachment's id: the installed desktop loads it through the workspace transfer (`useChatImageSrc`). */
  attachmentId?: string;
  /** Download as a link (absolute, or same-origin). Takes precedence over `onDownload`. */
  downloadHref?: string;
  /** Download as an action (the root's own fetch), when there is no link. */
  onDownload?: () => void;
  size?: number;
  width?: number | null;
  height?: number | null;
}

/** The host's file menu in the lightbox header: it renders `trigger` (or its own trigger rendering it) before Download. */
export type LightboxMenu = (args: {
  image: LightboxImage;
  index: number;
  trigger: ReactElement;
}) => ReactNode;

const isAttachment = (image: Attachment | LightboxImage): image is Attachment => "filename" in image;

/**
 * A chat attachment as a lightbox image: the large webp rendition (else the preview), never the original, and the API
 * download. Any other image is used as given.
 */
export function toLightboxImage(image: Attachment | LightboxImage, apiUrl: string): LightboxImage {
  if (!isAttachment(image)) return image;
  return {
    id: image.id,
    name: image.filename,
    src: `${apiUrl}${image.largeUrl ?? image.previewUrl ?? ""}`,
    attachmentId: image.id,
    downloadHref: `${apiUrl}${image.downloadUrl}`,
    size: image.size,
    width: image.width,
    height: image.height,
  };
}

/**
 * The white file-menu button of the lightbox header (UI-SPEC § 8). Props and ref are forwarded, so a Base UI menu
 * trigger can render it.
 */
export function LightboxMenuButton({ className, ...props }: ComponentPropsWithRef<"button">) {
  return (
    <button
      type="button"
      aria-label="File actions"
      title="File actions"
      data-testid="lightbox-menu"
      {...props}
      className={cn(iconButton, className)}
    >
      <Ellipsis className="size-5" />
    </button>
  );
}

/** Download: a link when the image has one, else a button calling its action, else nothing. */
export function LightboxDownload({ image }: { image: LightboxImage }) {
  const label = `Download ${image.name}`;
  if (image.downloadHref) {
    return (
      <a
        href={image.downloadHref}
        data-testid="lightbox-download"
        aria-label={label}
        title="Download"
        rel="noopener"
        className={iconButton}
      >
        <Download className="size-5" />
      </a>
    );
  }
  if (!image.onDownload) return null;
  const onDownload = image.onDownload;
  return (
    <button
      type="button"
      data-testid="lightbox-download"
      aria-label={label}
      title="Download"
      onClick={() => onDownload()}
      className={iconButton}
    >
      <Download className="size-5" />
    </button>
  );
}

/**
 * Full-screen image viewer (CHAT-12, 07.25 D-18): the one image viewer for chats, Files, the dock and the sandbox.
 * Previous/next with the arrow keys, the buttons or a swipe, the host's file menu (`menu`) and Download, and Escape or
 * × to close. Events never bubble to the message row behind it (a tap there opens the thread on phones).
 */
export function Lightbox({
  images: sources,
  index,
  onClose,
  menu,
}: {
  images: ReadonlyArray<Attachment | LightboxImage>;
  index: number;
  onClose: () => void;
  menu?: LightboxMenu;
}) {
  const { apiUrl } = useRuntimeConfig();
  const images = useMemo(() => sources.map((image) => toLightboxImage(image, apiUrl)), [sources, apiUrl]);
  const [current, setCurrent] = useState(() => Math.min(Math.max(0, index), images.length - 1));
  const [loaded, setLoaded] = useState<string | null>(null);
  const swipe = useRef<{ x: number; id: number } | null>(null);
  const image = images[current];
  const shown = useChatImageSrc(image?.attachmentId, image?.src ?? "");
  if (!image) return null;
  const many = images.length > 1;
  const go = (delta: number) => setCurrent((i) => (i + delta + images.length) % images.length);
  const stop = (e: SyntheticEvent) => e.stopPropagation();

  const onKeyDown = (e: KeyboardEvent) => {
    if (!many) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      go(1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      go(-1);
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: only stops React events from reaching the message row
    <div className="contents" onClick={stop} onPointerDown={stop} onPointerUp={stop} onContextMenu={stop}>
      <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
        <Dialog.Portal>
          {/* forceRender: on phones the thread is itself a sheet (a dialog), and Base UI skips a nested dialog's
              backdrop by default, which left the viewer see-through with its white header unreadable. */}
          <Dialog.Backdrop
            forceRender
            data-testid="lightbox-backdrop"
            className="fixed inset-0 z-50 bg-black/95 backdrop-blur-sm transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0"
          />
          <Dialog.Popup
            data-testid="lightbox"
            aria-label={image.name}
            onKeyDown={onKeyDown}
            className="fixed inset-0 z-50 flex flex-col text-white outline-none transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0"
          >
            <header className="flex shrink-0 items-center gap-2 px-3 pt-[max(env(safe-area-inset-top),8px)] pb-2 sm:px-4">
              <div className="min-w-0 flex-1 px-1">
                <Dialog.Title className="truncate font-medium text-[14px] leading-5">
                  {image.name}
                </Dialog.Title>
                <p className="text-[12px] text-white/60 tabular-nums">
                  {[
                    many ? `${current + 1} of ${images.length}` : null,
                    image.width && image.height ? `${image.width} × ${image.height}` : null,
                    image.size === undefined ? null : formatBytes(image.size),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              {menu ? menu({ image, index: current, trigger: <LightboxMenuButton /> }) : null}
              <LightboxDownload image={image} />
              <Dialog.Close aria-label="Close" data-testid="lightbox-close" className={iconButton}>
                <X className="size-5" />
              </Dialog.Close>
            </header>

            {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: swipe and click-outside; the buttons and arrow keys do the same */}
            <div
              className="relative flex min-h-0 flex-1 items-center justify-center px-2 pb-[max(env(safe-area-inset-bottom),12px)] sm:px-16"
              onPointerDown={(e) => {
                if (e.pointerType === "touch") swipe.current = { x: e.clientX, id: e.pointerId };
              }}
              onPointerUp={(e) => {
                const s = swipe.current;
                swipe.current = null;
                if (!s || s.id !== e.pointerId || !many) return;
                const dx = e.clientX - s.x;
                if (Math.abs(dx) > SWIPE_PX) go(dx < 0 ? 1 : -1);
              }}
              onClick={(e) => {
                // A click on the dark area around the image closes, like a backdrop.
                if (e.target === e.currentTarget) onClose();
              }}
            >
              {loaded !== image.id && !shown.failed ? (
                <Spinner className="absolute size-6 text-white/70" />
              ) : null}
              {/* biome-ignore lint/performance/noImgElement: an authorized API redirect to a short-lived URL */}
              <img
                key={image.id}
                src={shown.src}
                alt={image.name}
                draggable={false}
                data-testid="lightbox-image"
                onLoad={() => setLoaded(image.id)}
                onError={() => setLoaded(image.id)}
                className={cn(
                  "max-h-full max-w-full select-none rounded-sm object-contain shadow-2xl transition-opacity duration-200",
                  loaded === image.id ? "opacity-100" : "opacity-0",
                )}
              />
              {many ? (
                <>
                  <button
                    type="button"
                    aria-label="Previous image"
                    data-testid="lightbox-prev"
                    onClick={() => go(-1)}
                    className={cn(iconButton, "absolute left-2 bg-black/40 sm:left-4")}
                  >
                    <ChevronLeft className="size-6" />
                  </button>
                  <button
                    type="button"
                    aria-label="Next image"
                    data-testid="lightbox-next"
                    onClick={() => go(1)}
                    className={cn(iconButton, "absolute right-2 bg-black/40 sm:right-4")}
                  >
                    <ChevronRight className="size-6" />
                  </button>
                </>
              ) : null}
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
