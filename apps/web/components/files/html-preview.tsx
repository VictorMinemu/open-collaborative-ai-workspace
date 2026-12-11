"use client";

import { CodeXml, Download, FileWarning, GlobeLock, RotateCcw } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatBytes } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ApiRequestError } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * The isolated HTML preview (07.25-10; D-13…D-16, UI-SPEC § 6). An HTML file is shown only in a frame sandboxed to
 * scripts alone — an opaque origin that can run its inline scripts but reach no cookie, storage or DOM of the app —
 * whose `src` is the absolute URL the API mints for the viewer (`POST /files/preview-token`, a 120-second capability
 * token). The bytes never pass through this page (no inline document, no injected markup, no blob or data URL), so the
 * response's own CSP (`sandbox`, `connect-src 'none'`, data:-only images) always applies, and the web's `frame-src`
 * policy (`apps/web/proxy.ts`) stops the frame from navigating itself anywhere else.
 *
 * The URL is a bearer token: it lives only in this component's state, is never logged, and the frame sends no Referer.
 */

/** Mirrors `FILE_LIMITS.previewReMintSeconds` (contracts, plan 01): a fresh URL well inside the 120 s token life. */
export const REMINT_AFTER_MS = 100_000;
/** A frame that has not fired `load` by then shows the network state (UI-SPEC § 6.3). */
export const FRAME_TIMEOUT_MS = 15_000;

/** The API's `PreviewTokenResponse`, typed structurally so this component does not depend on the contracts plan. */
export interface MintedPreview {
  url: string;
  expiresAt: string;
}

export type PreviewStatus = "loading" | "ready" | "changed" | "gone" | "error";

/** `url` is the frame's `src` (only while `ready`); `loaded` once that frame fired `load`. */
export interface PreviewState {
  status: PreviewStatus;
  url: string | null;
  loaded: boolean;
}

export interface TooLargePreview {
  size: number;
  onViewCode(): void;
  onDownload(): void;
}

type Cancel = () => void;
type Schedule = (fn: () => void, ms: number) => Cancel;

const defaultSchedule: Schedule = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

const LOADING: PreviewState = { status: "loading", url: null, loaded: false };
const failed = (status: "changed" | "gone" | "error"): PreviewState => ({ status, url: null, loaded: false });

/** Only an absolute http(s) URL may become the frame's `src`: never `javascript:`, `data:`, `blob:` or a relative path. */
function frameUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function failureOf(err: unknown): "changed" | "gone" | "error" {
  if (err instanceof ApiRequestError) {
    if (err.code === "preview_file_changed") return "changed";
    if (err.status === 404) return "gone";
  }
  return "error";
}

export interface PreviewTokenController {
  /** Mints the first URL. */
  start(): void;
  /** Mints a new URL now and replaces the frame (Reload, Try again); the 100 s timer restarts from its answer. */
  reload(): void;
  /** The frame showing `url` fired `load`; a load from a frame already replaced is ignored. */
  frameLoaded(url: string): void;
  /** Stops every timer; answers still in flight are ignored. */
  dispose(): void;
}

/**
 * The preview's token lifecycle, framework-free (D-14). A URL is minted at start, {@link REMINT_AFTER_MS} after each
 * successful mint while the preview stays open, and on {@link PreviewTokenController.reload}. A page that has loaded
 * stays in place across those background mints (its interactive state is the person's): a background mint only
 * re-checks the file, so a file that changed or went away replaces the page with its state, while a network blip keeps
 * the page and tries again at the next tick. A frame that does not load within {@link FRAME_TIMEOUT_MS} is an error.
 */
export function createPreviewTokenController({
  mint,
  schedule = defaultSchedule,
  onState,
}: {
  mint: () => Promise<MintedPreview>;
  schedule?: Schedule;
  onState: (state: PreviewState) => void;
}): PreviewTokenController {
  let state: PreviewState = LOADING;
  let seq = 0;
  let disposed = false;
  let cancelRemint: Cancel | null = null;
  let cancelFrameTimeout: Cancel | null = null;

  const set = (next: PreviewState) => {
    state = next;
    onState(next);
  };
  const clearTimers = () => {
    cancelRemint?.();
    cancelRemint = null;
    cancelFrameTimeout?.();
    cancelFrameTimeout = null;
  };
  const scheduleRemint = () => {
    cancelRemint?.();
    cancelRemint = schedule(() => {
      cancelRemint = null;
      run();
    }, REMINT_AFTER_MS);
  };

  const run = () => {
    const mine = ++seq;
    const settled = () => disposed || mine !== seq;
    let answer: Promise<MintedPreview>;
    try {
      answer = mint();
    } catch (err) {
      answer = Promise.reject(err);
    }
    answer.then(
      (minted) => {
        if (settled()) return;
        const url = frameUrl(minted?.url);
        if (!url) {
          clearTimers();
          set(failed("error"));
          return;
        }
        scheduleRemint();
        // A loaded page stays as it is: the new URL only proves the file is still the one on screen.
        if (state.status === "ready" && state.loaded) return;
        set({ status: "ready", url, loaded: false });
        cancelFrameTimeout?.();
        cancelFrameTimeout = schedule(() => {
          cancelFrameTimeout = null;
          if (disposed || state.url !== url || state.loaded) return;
          clearTimers();
          set(failed("error"));
        }, FRAME_TIMEOUT_MS);
      },
      (err: unknown) => {
        if (settled()) return;
        const failure = failureOf(err);
        if (failure === "error" && state.status === "ready" && state.loaded) {
          scheduleRemint();
          return;
        }
        clearTimers();
        set(failed(failure));
      },
    );
  };

  return {
    start() {
      if (disposed) return;
      run();
    },
    reload() {
      if (disposed) return;
      clearTimers();
      set(LOADING);
      run();
    },
    frameLoaded(url) {
      if (disposed || state.status !== "ready" || state.url !== url || state.loaded) return;
      cancelFrameTimeout?.();
      cancelFrameTimeout = null;
      set({ ...state, loaded: true });
    },
    dispose() {
      disposed = true;
      seq++;
      clearTimers();
    },
  };
}

const NOTE = "This preview can't load anything from the internet.";

/** A message in place of the frame, inside the same box (UI-SPEC § 6.3). */
function StateBody({
  icon,
  text,
  action,
  alert = false,
}: {
  icon?: ReactNode;
  text: string;
  action?: ReactNode;
  alert?: boolean;
}) {
  return (
    <div
      role={alert ? "alert" : "status"}
      className="grid h-full min-h-80 place-content-center justify-items-center gap-3 px-4 text-center text-sm"
    >
      {icon}
      <p className="max-w-sm text-muted-foreground">{text}</p>
      {action}
    </div>
  );
}

/**
 * The preview as markup for a given state (no effects; `HtmlPreview` drives it). The frame's `sandbox` value is the
 * literal `allow-scripts` and nothing else; a new URL replaces the frame (`key`).
 */
export function HtmlPreviewView({
  name,
  state,
  tooLarge,
  onReload,
  onFrameLoad,
}: {
  name: string;
  state: PreviewState;
  tooLarge: TooLargePreview | null;
  onReload: () => void;
  onFrameLoad: (url: string) => void;
}) {
  const busy = !tooLarge && (state.status === "loading" || (state.status === "ready" && !state.loaded));
  const actionClass = "max-lg:h-11";

  let body: ReactNode = null;
  if (tooLarge) {
    body = (
      <StateBody
        icon={<FileWarning aria-hidden className="size-5 text-muted-foreground" />}
        text={`This page is too large to preview (${formatBytes(tooLarge.size)}). Download it or view the code.`}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" size="sm" className={actionClass} onClick={tooLarge.onViewCode}>
              <CodeXml /> View code
            </Button>
            <Button variant="outline" size="sm" className={actionClass} onClick={tooLarge.onDownload}>
              <Download /> Download
            </Button>
          </div>
        }
      />
    );
  } else if (state.status === "changed") {
    body = (
      <StateBody
        text="This file changed. Reload the preview."
        action={
          <Button variant="outline" size="sm" className={actionClass} onClick={onReload}>
            <RotateCcw /> Reload
          </Button>
        }
      />
    );
  } else if (state.status === "gone") {
    body = <StateBody text="This file isn't available anymore." />;
  } else if (state.status === "error") {
    body = (
      <StateBody
        alert
        text="Couldn't load the preview. Try again."
        action={
          <Button variant="outline" size="sm" className={actionClass} onClick={onReload}>
            <RotateCcw /> Try again
          </Button>
        }
      />
    );
  }

  const frameSrc = !tooLarge && state.status === "ready" ? state.url : null;

  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div
        data-testid="html-note"
        className="flex h-9 shrink-0 items-center gap-2 border-b px-3 text-[12px] text-muted-foreground"
      >
        <GlobeLock aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{NOTE}</span>
        {tooLarge ? null : (
          <Button
            variant="ghost"
            size="sm"
            aria-label="Reload preview"
            data-testid="html-reload"
            className="h-7 gap-1 px-2 text-xs max-lg:h-11"
            onClick={onReload}
          >
            <RotateCcw className="size-3.5" /> Reload
          </Button>
        )}
      </div>
      <div
        aria-busy={busy || undefined}
        className="relative flex min-h-0 flex-1 flex-col p-3 @max-[35rem]:p-0"
      >
        {frameSrc ? (
          <iframe
            key={frameSrc}
            sandbox="allow-scripts"
            src={frameSrc}
            title={`Preview of ${name}`}
            referrerPolicy="no-referrer"
            loading="lazy"
            data-testid="html-preview"
            onLoad={() => onFrameLoad(frameSrc)}
            className="block h-full min-h-80 w-full rounded-md border bg-white @max-[35rem]:rounded-none @max-[35rem]:border-x-0"
          />
        ) : null}
        {busy ? (
          <div
            className={cn(
              "grid place-items-center",
              frameSrc ? "absolute inset-3 @max-[35rem]:inset-0" : "flex-1",
            )}
          >
            <Skeleton className="col-start-1 row-start-1 h-full min-h-80 w-full motion-reduce:animate-none" />
            <Spinner className="col-start-1 row-start-1 text-muted-foreground" />
          </div>
        ) : null}
        {body}
      </div>
    </div>
  );
}

/**
 * An HTML file's preview inside the viewer. `mint` asks the API for a fresh preview URL as the viewer (the caller
 * binds it to the file); `tooLarge` is set for a page over the preview limit, which shows View code and Download and
 * never mints. The caller keys this component by the file, so a different file starts over.
 */
export function HtmlPreview({
  name,
  mint,
  tooLarge,
}: {
  name: string;
  mint: () => Promise<MintedPreview>;
  tooLarge: TooLargePreview | null;
}) {
  const [state, setState] = useState<PreviewState>(LOADING);
  const controller = useRef<PreviewTokenController | null>(null);
  // The latest `mint` without restarting the lifecycle when the caller passes a new closure on every render.
  const mintRef = useRef(mint);
  useEffect(() => {
    mintRef.current = mint;
  }, [mint]);

  const isTooLarge = tooLarge !== null;
  useEffect(() => {
    if (isTooLarge) return;
    const ctrl = createPreviewTokenController({ mint: () => mintRef.current(), onState: setState });
    controller.current = ctrl;
    setState(LOADING);
    ctrl.start();
    return () => {
      ctrl.dispose();
      if (controller.current === ctrl) controller.current = null;
    };
  }, [isTooLarge]);

  return (
    <HtmlPreviewView
      name={name}
      state={state}
      tooLarge={tooLarge}
      onReload={() => controller.current?.reload()}
      onFrameLoad={(url) => controller.current?.frameLoaded(url)}
    />
  );
}
