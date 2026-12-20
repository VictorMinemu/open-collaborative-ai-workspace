"use client";

import {
  INSTALLED_WORKSPACE_ORIGIN,
  MINI_APP_VIEWER_PATH,
  MiniAppOrigin,
  type MiniAppSnapshot,
  type WorkspaceBridge,
} from "@ocw/contracts";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useRuntimeConfig } from "@/lib/config";
import { type AppDispatch, type ChannelEnd, createMiniAppChannel } from "@/lib/mini-app-channel";
/** The installed shell keeps routes in local history state. A preview or a
 * web route must never opt itself into a desktop member exchange. */
export function memberViewerFragment(
  location: Pick<Location, "href" | "origin">,
  top: boolean,
  installed: boolean,
  correlation: string,
) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(correlation)) return null;
  if (installed)
    return top &&
      location.origin === INSTALLED_WORKSPACE_ORIGIN &&
      location.href === `${INSTALLED_WORKSPACE_ORIGIN}/login`
      ? `#desktop.${correlation}`
      : null;
  const web = MiniAppOrigin.safeParse(location.origin);
  return web.success && web.data === location.origin ? `#member.${correlation}` : null;
}

export async function installedViewer(workspace: WorkspaceBridge, correlation?: string) {
  if (!workspace.viewer) return null;
  const viewer = workspace.viewer;
  try {
    const reply = await workspace.request(
      correlation
        ? {
            method: "POST",
            path: "/workspace/viewer",
            viewer,
            contentType: "application/json",
            body: { correlation },
          }
        : { method: "GET", path: "/workspace/viewer", viewer },
    );
    const parsed = MiniAppOrigin.safeParse(reply.data);
    return reply.status === 200 && parsed.success && parsed.data === reply.data ? parsed.data : null;
  } catch {
    return null;
  }
}

type Props = {
  origin: string;
  snapshot: MiniAppSnapshot;
  title: string;
  onClose: (end: ChannelEnd) => void;
} & (
  | { mode: "sample" }
  | {
      mode: "live";
      signal: AbortSignal;
      dispatch: AppDispatch;
      subscribe: (invalidate: (aliases: string[]) => void) => () => void;
    }
);

/** Dedicated app boundary. The ordinary HTML preview is always data-free and never receives a port. */
export function MiniAppFrame(props: Props) {
  const { title, mode, origin, snapshot } = props;
  const { workspace } = useRuntimeConfig();
  const generation = props.mode === "live" ? props.signal : undefined;
  const slot = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const current = useRef(props);
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    current.current = props;
  });
  useLayoutEffect(() => {
    const target = slot.current;
    const verified = MiniAppOrigin.safeParse(origin);
    if (!target || !verified.success || verified.data !== origin || origin === location.origin) {
      current.current.onClose("failed");
      return;
    }
    setReady(false);
    const frame = document.createElement("iframe");
    const correlation = crypto.randomUUID();
    const fragment = memberViewerFragment(location, window === window.top, !!workspace, correlation);
    if (!fragment) {
      current.current.onClose("failed");
      return;
    }
    const url = origin + MINI_APP_VIEWER_PATH + fragment;
    frame.title = title;
    frame.className = "block h-full w-full border-0";
    frame.referrerPolicy = "no-referrer";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("credentialless", "");
    const life = new AbortController();
    let unsubscribe: (() => void) | undefined;
    function remove() {
      if (life.signal.aborted) return;
      life.abort();
      frame.remove();
      unsubscribe?.();
    }
    const channel = createMiniAppChannel({
      source: () => frame.contentWindow,
      correlation,
      mode,
      snapshot,
      theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
      dispatch: async (message, signal) => {
        const active = current.current;
        if (active.mode !== "live" || active.snapshot !== snapshot || frame.src !== url || !frame.isConnected)
          throw new Error("Viewer closed");
        return active.dispatch(message, signal);
      },
      ready: () => {
        setReady(true);
        const active = current.current;
        if (active.mode === "live") unsubscribe = active.subscribe(channel.invalidate);
      },
      closed: (reason) => {
        remove();
        current.current.onClose(reason);
      },
    });
    const stop = () => {
      channel.close();
      remove();
      current.current.onClose("failed");
    };
    const { signal } = life;
    if (generation?.aborted) {
      channel.close();
      remove();
      return;
    }
    generation?.addEventListener(
      "abort",
      () => {
        channel.close();
        remove();
      },
      { once: true, signal },
    );
    window.addEventListener("message", channel.greet, { signal });
    window.addEventListener("pagehide", stop, { signal });
    window.addEventListener("offline", stop, { signal });
    frame.addEventListener("error", stop, { signal });
    frame.addEventListener(
      "load",
      () => {
        if (frame.src !== url) return stop();
        channel.loaded();
      },
      { signal },
    );
    const show = (approved: string | null) => {
      if (signal.aborted) return;
      if (
        approved !== origin ||
        slot.current !== target ||
        current.current.snapshot !== snapshot ||
        !target.isConnected
      )
        return stop();
      frame.src = url;
      target.replaceChildren(frame);
    };
    if (workspace) void installedViewer(workspace, correlation).then(show);
    else show(origin);
    return () => {
      channel.close();
      remove();
    };
  }, [mode, origin, snapshot, title, generation, workspace]);
  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={title}>
      <Button className="sr-only focus:not-sr-only" variant="outline" onClick={() => end.current?.focus()}>
        Skip app
      </Button>
      {!ready && (
        <p role="status" className="text-muted-foreground text-sm">
          Opening app…
        </p>
      )}
      <div ref={slot} className="min-h-0 flex-1" />
      <Button
        ref={end}
        className="min-h-11 self-start text-muted-foreground"
        variant="ghost"
        onClick={() => props.onClose("close")}
      >
        Return to workspace
      </Button>
    </section>
  );
}
