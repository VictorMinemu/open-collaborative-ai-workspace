"use client";

import type { MiniAppLinkReveal, MiniAppPublicLink, MiniAppPublicState, MiniAppScope } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { changePublicLink, type LinkChange } from "@/lib/mini-app-share-queries";

export const publicModes = { read: "Read-only page", submit: "Submit-only form" };
export const publicExpiry = (iso: string) =>
  dateTimeText(new Date(iso), "en", { dateStyle: "medium", timeStyle: "short" });

export function revealDeadline(link: MiniAppPublicLink, receivedAt: number) {
  return Math.min(receivedAt + 120_000, Date.parse(link.expiresAt));
}

export function samePublicLink(
  state: MiniAppPublicState,
  link: MiniAppPublicLink,
  now: number,
  revealUntil = Number.POSITIVE_INFINITY,
) {
  return (
    now < revealUntil &&
    state.enabled &&
    link.active &&
    link.canRotate &&
    Date.parse(link.expiresAt) > now &&
    state.links.some(
      (item) =>
        item.active &&
        item.canRotate &&
        item.id === link.id &&
        item.mode === link.mode &&
        item.revision === link.revision &&
        item.expiresAt === link.expiresAt,
    )
  );
}

export function PublicLinkList({
  state,
  busy,
  select,
}: {
  state: MiniAppPublicState;
  busy: boolean;
  select: (change: LinkChange) => void;
}) {
  if (!state.enabled) return null;
  return (
    <div className="grid min-w-0 divide-y text-sm">
      {state.approved.map((approved) => (
        <div
          key={approved.previewId}
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-3"
        >
          <div className="wrap-anywhere grid min-w-0 gap-1">
            <strong>{publicModes[approved.mode]}</strong>
            <span>{approved.destination}</span>
            <span className="text-muted-foreground">
              Approved · Expires {publicExpiry(approved.expiresAt)}
            </span>
          </div>
          <Button className="min-h-11" disabled={busy} onClick={() => select({ op: "activate", approved })}>
            Activate link
          </Button>
        </div>
      ))}
      {state.links
        .filter((item) => item.active)
        .map((link) => (
          <div key={link.id} className="grid min-w-0 gap-2 py-3">
            <strong>{publicModes[link.mode]}</strong>
            <p className="text-muted-foreground">Active · Expires {publicExpiry(link.expiresAt)}</p>
            <div className="flex flex-wrap gap-2">
              {link.canRotate && (
                <Button
                  variant="outline"
                  className="min-h-11"
                  disabled={busy}
                  onClick={() => select({ op: "rotate", link })}
                >
                  Rotate link
                </Button>
              )}
              <Button
                variant="outline"
                className="min-h-11"
                disabled={busy}
                onClick={() => select({ op: "revoke", link })}
              >
                Revoke link
              </Button>
            </div>
          </div>
        ))}
    </div>
  );
}

function Reveal({ value, clear }: { value: MiniAppLinkReveal; clear: () => void }) {
  const [notice, setNotice] = useState<"copied" | "manual">();
  const title = useRef<HTMLHeadingElement>(null);
  const fallback = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, []);
  useEffect(() => {
    if (notice === "manual") {
      fallback.current?.focus();
      fallback.current?.select();
    }
  }, [notice]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value.url);
      setNotice("copied");
    } catch {
      setNotice("manual");
    }
  }
  return (
    <div className="grid min-w-0 gap-2 text-sm">
      <h4 ref={title} className="font-semibold" tabIndex={-1}>
        Copy this link now. It won’t be shown again.
      </h4>
      <p>Anyone with the link can open it until {publicExpiry(value.link.expiresAt)}.</p>
      {notice === "manual" && (
        <label className="grid min-w-0 gap-2">
          Select and copy the link
          <textarea
            ref={fallback}
            readOnly
            autoComplete="off"
            spellCheck={false}
            className="w-full resize-none rounded-md border p-2 text-base"
            value={value.url}
          />
        </label>
      )}
      {notice === "copied" && <p role="status">Link copied.</p>}
      <div className="flex flex-wrap gap-2">
        <Button className="min-h-11" onClick={() => void copy()}>
          Copy link
        </Button>
        <Button variant="outline" className="min-h-11" onClick={clear}>
          Done
        </Button>
      </div>
    </div>
  );
}

export function PublicLinkControls({
  state,
  scope,
  setSaving,
}: {
  state: MiniAppPublicState;
  scope: MiniAppScope;
  setSaving: (saving: boolean) => void;
}) {
  const cache = useQueryClient();
  const [choice, setChoice] = useState<LinkChange>();
  const [revealed, setRevealed] = useState<MiniAppLinkReveal & { until: number }>();
  const visibility = useRef(0);
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const flight = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      flight.current?.abort();
    },
    [],
  );
  useEffect(() => {
    const clear = () => {
      visibility.current++;
      setRevealed(undefined);
    };
    const onVisibility = () => {
      if (document.hidden) clear();
    };
    window.addEventListener("pagehide", clear);
    window.addEventListener("offline", clear);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("offline", clear);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  useEffect(() => {
    if (!revealed) return;
    const clear = () => setRevealed(undefined);
    if (!samePublicLink(state, revealed.link, Date.now(), revealed.until)) {
      clear();
      return;
    }
    const timer = setTimeout(clear, revealed.until - Date.now());
    return () => clearTimeout(timer);
  }, [revealed, state]);
  async function confirm(change: LinkChange) {
    if (flight.current || !state.enabled || document.hidden || !navigator.onLine) return;
    const opened = visibility.current;
    const request = new AbortController();
    flight.current = request;
    setBusy(true);
    setSaving(true);
    setNotice(undefined);
    setRevealed(undefined);
    try {
      const result = await changePublicLink(scope, change, request.signal);
      const received = Date.now();
      await cache.invalidateQueries({ queryKey: ["mini-apps"] });
      if (request.signal.aborted) return;
      if (!result) setNotice("Link revoked.");
      else if (opened === visibility.current && !document.hidden && navigator.onLine)
        setRevealed({ ...result, until: revealDeadline(result.link, received) });
      else setNotice("The link was hidden. Rotate it to get a new one.");
    } catch {
      if (!request.signal.aborted)
        setNotice("This link is unavailable. Check the current access before trying again.");
    } finally {
      if (flight.current === request) flight.current = null;
      if (!request.signal.aborted) {
        setBusy(false);
        setSaving(false);
        setChoice(undefined);
      }
    }
  }
  if (!state.enabled) return null;
  if (revealed && samePublicLink(state, revealed.link, Date.now(), revealed.until))
    return <Reveal value={revealed} clear={() => setRevealed(undefined)} />;
  const current =
    choice &&
    (choice.op === "activate"
      ? state.approved.some((a) => a.previewId === choice.approved.previewId)
      : state.links.some(
          (l) =>
            l.id === choice.link.id &&
            l.revision === choice.link.revision &&
            (choice.op !== "rotate" || l.canRotate),
        ));
  return (
    <section aria-label="Public links" className="grid min-w-0 gap-2">
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {choice && current ? (
        <div className="grid gap-2 text-sm">
          <strong>
            {choice.op === "activate"
              ? "Activate this approved link?"
              : choice.op === "rotate"
                ? "Rotate this link?"
                : "Revoke this link?"}
          </strong>
          <p>
            {choice.op === "activate"
              ? "Anyone with the link can open the approved version."
              : "The previous link will stop working. Existing visitors will lose access."}{" "}
            Revoking access cannot remove downloaded copies.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => setChoice(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant={choice.op === "revoke" ? "destructive" : "default"}
              className="min-h-11"
              disabled={busy}
              onClick={() => void confirm(choice)}
            >
              {choice.op === "activate"
                ? "Activate and reveal"
                : choice.op === "rotate"
                  ? "Confirm rotation"
                  : "Confirm revocation"}
            </Button>
          </div>
        </div>
      ) : (
        <PublicLinkList state={state} busy={busy} select={setChoice} />
      )}
    </section>
  );
}
