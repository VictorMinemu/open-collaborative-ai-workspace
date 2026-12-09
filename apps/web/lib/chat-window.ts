"use client";

import { Id } from "@ocw/contracts";
import { useCallback } from "react";
import { toast } from "sonner";
import { type OcwDesktopApi, useDesktop } from "./desktop";
import { agentChatInPath } from "./right-dock";

/**
 * "Open in a window" (07.23 D-06, D-18; UI-SPEC § 7.6, § 7.7). On the desktop app the checked IPC call takes the
 * conversation id and nothing else: the main process validates it and builds the same-origin URL itself, and focuses a
 * window already open for that chat (plan 04, T-07.23-30-01). On the web it is a same-origin popup named per chat, so a
 * second click focuses the open one. The window renders the bare `?window=1` layout (`AgentWindow`), which never
 * duplicates notifications or badge writes (Pitfall 7).
 */

export const CHAT_WINDOW_FEATURES = "popup,width=480,height=760";

/** The window's same-origin path (the desktop main process builds the same one from the id). */
export const chatWindowPath = (conversationId: string) =>
  `/agent/c/${encodeURIComponent(conversationId)}?window=1`;

/** One name per chat: opening it again focuses the open window. */
export const chatWindowName = (conversationId: string) => `ocw-agent-chat-${conversationId}`;

/** `opened`, or `focused` (the desktop app already had it open); `blocked`: the browser refused the popup. */
export type ChatWindowOutcome = "opened" | "focused" | "blocked" | "failed";

type WindowOpener = (url: string, target: string, features: string) => Window | null;

const browserOpen: WindowOpener = (url, target, features) => window.open(url, target, features);

export async function openChatWindow(
  conversationId: string,
  desktopApi: Pick<OcwDesktopApi, "openChatWindow"> | null,
  open: WindowOpener = browserOpen,
): Promise<ChatWindowOutcome> {
  if (!Id.safeParse(conversationId).success) return "failed";
  const desktop = desktopApi?.openChatWindow;
  if (desktop) {
    try {
      const result = await desktop(conversationId);
      if (!result.ok) return "failed";
      return result.focused ? "focused" : "opened";
    } catch {
      return "failed";
    }
  }
  return open(chatWindowPath(conversationId), chatWindowName(conversationId), CHAT_WINDOW_FEATURES)
    ? "opened"
    : "blocked";
}

/** The Open in a window buttons' action: opens (or focuses) the chat's window and says so when it can't. */
export function useOpenChatWindow(): (conversationId: string) => void {
  const desktop = useDesktop();
  return useCallback(
    (conversationId: string) => {
      void openChatWindow(conversationId, desktop).then((outcome) => {
        if (outcome === "blocked") {
          toast.error("Your browser blocked the window. Allow pop-ups for this site and try again.");
        } else if (outcome === "failed") {
          toast.error("Couldn't open the window. Try again.");
        }
      });
    },
    [desktop],
  );
}

/**
 * The chat a `?window=1` page shows: `/agent/c/<id>` (or `/agent/<botId>/c/<id>`) with `window=1`, else null (the page
 * renders in the app shell as usual). Only a well-formed id counts.
 */
export function windowChatId(pathname: string, windowParam: string | null): string | null {
  return windowParam === "1" ? agentChatInPath(pathname) : null;
}
