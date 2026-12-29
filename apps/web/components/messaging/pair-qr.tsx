"use client";
import { type MessagingChallenge, MessagingQrFrame } from "@ocw/contracts";
import { QRCodeCanvas } from "qrcode.react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

/**
 * The WhatsApp Web QR pairing body (ADR-0070), shared by the org pairing dialog (`/api/v1/messaging/accounts/:id`) and
 * the personal link flow (`/api/v1/me/whatsapp`, Phase 34 D-01). Moved unchanged from the org `CodeDialog`: a 1 s poll
 * of `POST {basePath}/qr`, only fresh, unexpired frames are painted (and dropped at their own expiry), and the code is
 * removed and the pair cancelled through `POST {basePath}/pair/cancel` on `blur`, `pagehide`, `visibilitychange`, the
 * challenge deadline, a failed read, or when the caller closes it (UI-SPEC W4). The QR value lives only in component
 * state and a local canvas; it is never stored, logged or put in a URL.
 */

export type PairChallenge = MessagingChallenge & { revision: number };

export const usableFrame = (f: MessagingQrFrame, after: number, now = Date.now()) =>
  f.frame > after && Date.parse(f.expiresAt) > now;

export function LocalCode({ value }: { value: string }) {
  return (
    <div className="mx-auto w-full max-w-72 bg-white" aria-hidden="true">
      <QRCodeCanvas
        value={value}
        size={288}
        marginSize={4}
        level="M"
        style={{ display: "block", width: "100%", height: "auto" }}
      />
    </div>
  );
}

/** Cancels the pair on the server; the answer is ignored and a failure is swallowed (the server times it out). */
export function cancelPair(basePath: string, pair: PairChallenge): Promise<unknown> {
  return api
    .post(`${basePath}/pair/cancel`, {
      body: { expectedRevision: pair.revision, challengeId: pair.challengeId, epoch: pair.epoch, after: 0 },
    })
    .catch(() => null);
}

/**
 * What the caller's server state means for an open pair: `linked` (done, close without cancelling), `pairing` (the
 * server is waiting for this challenge), `stale` (the pair no longer matches the server: leave now), `lost` (the
 * connection dropped: leave once the server had been seen pairing) or `waiting` (nothing to do yet).
 */
export type PairStatus = "waiting" | "pairing" | "linked" | "stale" | "lost";

/** The step the dialog takes for a status, given whether the server was already seen pairing this challenge. */
export function pairStep(status: PairStatus, seen: boolean): "complete" | "seen" | "leave" | "wait" {
  if (status === "linked") return "complete";
  if (status === "pairing") return "seen";
  if (status === "stale" || (status === "lost" && seen)) return "leave";
  return "wait";
}

type WatchTargets = {
  win: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  doc: Pick<EventTarget, "addEventListener" | "removeEventListener"> & { readonly hidden: boolean };
};

/**
 * Polls `{basePath}/qr` and hides on leave. `onFrame` gets each fresh frame and `null` when the painted one expires;
 * `onHide` runs with `left` on blur, pagehide, visibilitychange or the challenge deadline, and with `failed` when the
 * server refuses a read (it ended the pairing). Returns the stop function.
 */
export function watchQr({
  basePath,
  pair,
  onFrame,
  onHide,
  isEnded,
  win = window,
  doc = document,
}: {
  basePath: string;
  pair: PairChallenge;
  onFrame: (frame: MessagingQrFrame | null) => void;
  onHide: (why: "left" | "failed") => void;
  isEnded: () => boolean;
} & Partial<WatchTargets>): () => void {
  const controller = new AbortController(),
    { signal } = controller;
  let poll: ReturnType<typeof setTimeout> | undefined,
    expire: ReturnType<typeof setTimeout> | undefined,
    after = 0;
  const hide = () => onHide("left");
  const deadline = setTimeout(hide, Math.max(0, Date.parse(pair.expiresAt) - Date.now()));
  const read = async () => {
    if (doc.hidden || signal.aborted || isEnded()) return;
    try {
      const next = await api.post(`${basePath}/qr`, {
        body: { expectedRevision: pair.revision, epoch: pair.epoch, challengeId: pair.challengeId, after },
        schema: MessagingQrFrame.nullable(),
        signal,
      });
      if (signal.aborted || isEnded()) return;
      if (next && usableFrame(next, after)) {
        clearTimeout(expire);
        after = next.frame;
        onFrame(next);
        expire = setTimeout(() => onFrame(null), Math.max(0, Date.parse(next.expiresAt) - Date.now()));
      }
      poll = setTimeout(read, 1000);
    } catch {
      if (!signal.aborted) onHide("failed");
    }
  };
  void read();
  win.addEventListener("blur", hide);
  win.addEventListener("pagehide", hide);
  doc.addEventListener("visibilitychange", hide);
  return () => {
    controller.abort();
    clearTimeout(deadline);
    clearTimeout(poll);
    clearTimeout(expire);
    win.removeEventListener("blur", hide);
    win.removeEventListener("pagehide", hide);
    doc.removeEventListener("visibilitychange", hide);
  };
}

export type PairQrView = {
  /** The current fresh frame, or null while waiting or after it expired. */
  frame: MessagingQrFrame | null;
  /** The QR canvas for the current frame, keyed by frame number, or null. */
  code: ReactNode;
  /** Ends the pair: `expired` tells the caller why; the pair is cancelled unless it completed. */
  leave: (expired: boolean) => void;
};
/** `failed`: the server ended the pairing, so the caller says why instead of that the member left. */
type OnEnd = (expired: boolean, failed: boolean) => void;

/**
 * The shared QR polling body. The caller maps its server state to `status` and renders its own frame (dialog, sheet
 * tab) and words around `code` through `children`. `onEnd` runs once when the pair ends; `onCancelled` after
 * the server cancel settles. Renders nothing once linked.
 */
export function PairQr({
  basePath,
  pair,
  status,
  onEnd,
  onCancelled,
  children,
}: {
  basePath: string;
  pair: PairChallenge;
  status: PairStatus;
  onEnd: OnEnd;
  onCancelled?: () => void;
  children: (view: PairQrView) => ReactNode;
}) {
  const [frame, setFrame] = useState<MessagingQrFrame | null>(null);
  const complete = useRef(false);
  const pairingSeen = useRef(false);
  const ended = useRef(false);
  const leave = useCallback(
    (expired: boolean, failed = false) => {
      if (ended.current) return;
      ended.current = true;
      setFrame(null);
      onEnd(expired, failed);
      if (!complete.current) void cancelPair(basePath, pair).then(onCancelled);
    },
    [onEnd, basePath, pair, onCancelled],
  );
  useEffect(() => {
    const step = pairStep(status, pairingSeen.current);
    if (step === "complete") {
      complete.current = true;
      leave(false);
    } else if (step === "seen") pairingSeen.current = true;
    else if (step === "leave") leave(true);
  }, [status, leave]);
  useEffect(() => {
    if (ended.current) return;
    return watchQr({
      basePath,
      pair,
      onFrame: setFrame,
      onHide: (why) => leave(true, why === "failed"),
      isEnded: () => ended.current,
    });
  }, [basePath, pair, leave]);
  if (status === "linked") return null;
  const code = frame && usableFrame(frame, 0) ? <LocalCode key={frame.frame} value={frame.value} /> : null;
  return <>{children({ frame, code, leave })}</>;
}
