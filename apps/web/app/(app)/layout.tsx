"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect } from "react";
import { AgentWindow } from "@/components/agent/agent-window";
import { QuickChat } from "@/components/agent/quick-chat";
import { FullPageLoader } from "@/components/common/full-page-loader";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { FileWindow } from "@/components/files/file-window";
import { SharedWindow } from "@/components/files/shared-with-me";
import { AppShell } from "@/components/shell/app-shell";
import { isApiError, isUnavailable } from "@/lib/api";
import { windowChatId } from "@/lib/chat-window";
import { parseSharedRoute } from "@/lib/file-refs";
import { windowFileRef } from "@/lib/file-window";
import { signedInMe, useMe, useSetupStatus } from "@/lib/queries";
import { windowQuick } from "@/lib/quick-chat";

/**
 * Client-side auth guard for every workspace page: `/me` → shell; 401 → /setup (fresh server) or /login.
 * The API enforces auth on every request; this only decides what to render.
 *
 * `/agent/c/<id>?window=1` (07.23 D-06, Pitfall 7) is an agent chat opened in its own window: the bare `AgentWindow`
 * instead of the shell, so the second window has no rail, top bar, OsNotifier (OS notifications, title count, desktop
 * badge), WorkProjectNotices, PoolAlertBanner, dock or ⌘K hotkey. The query client, realtime and toasts come from the
 * root providers. `/agent/<botId>/files/<root>/<ref>?window=1` (07.25 D-24, D-48) is a file opened in its own window
 * (the web popup or the desktop app's file window): the bare `FileWindow`, decided before the chat window.
 */
export default function AppLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const windowParam = useSearchParams().get("window");
  const quick = windowQuick(pathname, windowParam);
  const windowFile = windowFileRef(pathname, windowParam);
  const windowChat = windowChatId(pathname, windowParam);
  const me = useMe();
  const unauthenticated = isApiError(me.error, 401);
  const setup = useSetupStatus(unauthenticated && !quick);

  useEffect(() => {
    if (quick || !unauthenticated || !setup.data) return;
    if (!setup.data.setupComplete) router.replace("/setup");
    // The query travels too (07.12, D-13): a signed-out owner opening a server's `?pair=` link gets it back after
    // sign-in. The effect runs only in the browser. The login page passes `next` through `safeNext`
    // (lib/safe-next.ts), which keeps only a same-origin path: no `//`, backslash, control character or scheme.
    else router.replace(`/login?next=${encodeURIComponent(`${pathname}${window.location.search}`)}`);
  }, [quick, unauthenticated, setup.data, pathname, router]);

  // The server did not answer the first `/me` (it is being updated): keep asking, so the page opens by itself.
  const unanswered = !signedInMe(me) && isUnavailable(me.error);
  const { refetch } = me;
  useEffect(() => {
    if (!unanswered) return;
    const timer = setInterval(() => void refetch({ cancelRefetch: false }), 5_000);
    return () => clearInterval(timer);
  }, [unanswered, refetch]);

  // A 401 wins over the cached `/me`: the session ended, so the shell is not rendered while sign-in opens.
  if (quick) return <QuickChat bare />;
  const member = signedInMe(me);
  if (member) {
    const sharedWindow =
      windowParam === "1" && pathname.startsWith("/agent/files/shared/")
        ? parseSharedRoute(pathname.split("/").slice(2))
        : null;
    if (sharedWindow) return <SharedWindow target={sharedWindow} />;
    if (windowFile) return <FileWindow locator={windowFile} />;
    return windowChat ? (
      <AgentWindow conversationId={windowChat} />
    ) : (
      <AppShell me={member}>{children}</AppShell>
    );
  }

  const failed = (me.isError && !unauthenticated) || setup.isError;
  if (failed) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <ServerUnreachable
          onRetry={() => (setup.isError ? setup.refetch() : me.refetch())}
          retrying={me.isFetching || setup.isFetching}
        />
      </div>
    );
  }

  return <FullPageLoader />;
}
