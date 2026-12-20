"use client";

import { useQueryClient } from "@tanstack/react-query";
import { FileWarning } from "lucide-react";
import { type ReactNode, useEffect, useId } from "react";
import { agentChatPath, agentColorVar } from "@/components/agent/model";
import { EmptyState } from "@/components/common/empty-state";
import { AskAboutFile } from "@/components/files/ask-about-file";
import { FileActionMenu } from "@/components/files/file-action-menu";
import { retryFailedReads, useStandaloneFileContext } from "@/components/files/file-dock";
import { FileViewer, type FileViewerAdapters } from "@/components/files/file-viewer";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { usePersonalAgents } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { askTarget } from "@/lib/file-actions";
import type { FileLocator } from "@/lib/file-refs";
import { useFileSource } from "@/lib/file-sources";
import { useSavedFilesLive } from "@/lib/files-queries";
import { openInOpener, useLinksOpenInOpener } from "@/lib/links-open-in-opener";

/**
 * A file in its own window (07.25 D-24, D-48; UI-SPEC § 3.3.3): what `/agent/<botId>/files/<root>/<ref>?window=1`
 * renders instead of the app shell, on the web (a 720 × 860 popup) and on the desktop (plan 13's checked IPC window
 * loads the same route). A bare `<main>` named by the viewer's `<h1>` file name, a 2 px agent-colour top border, and the
 * shared viewer in the window host: caption, mode buttons, Download and the menu (no Open in window, no Open in panel,
 * no Close), the body and the Ask composer.
 *
 * Nothing of the shell runs here: no rail, top bar, OsNotifier (notifications, title count, desktop badge), dock or ⌘K.
 * Links inside open in the window that opened this one. The route is user input like any Files URL (T-0725-32-T): only
 * `windowFileRef` (plan 11) builds the locator and the API decides the read; anything else is the unavailable state.
 */

/** The window's document title (§ 3.3.3): "{name} — {Agent} files". */
export function fileWindowTitle(name: string | null, agentName: string | null): string {
  return name && agentName ? `${name} — ${agentName} files` : "File";
}

const clientError = (err: unknown) => isApiError(err) && err.status < 500;
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function FileWindow({ locator }: { locator: FileLocator }) {
  // A detached window has its own query client and never mounts FilesPage.
  useSavedFilesLive({ enabled: locator.root === "saved" });
  const file = useFileSource(locator);
  const agents = usePersonalAgents();
  const qc = useQueryClient();
  const ctx = useStandaloneFileContext("window", locator.root, { windows: false });
  const nameId = useId();
  useLinksOpenInOpener();

  const agentId = locator.agentId;
  const agent = agentId ? (agents.data?.bots.find((b) => sameId(b.id, agentId)) ?? null) : null;
  const unavailable =
    file.status === "unavailable" ||
    !agentId ||
    (agents.isSuccess && !agent) ||
    (agents.isError && clientError(agents.error));
  const failed = !unavailable && (file.status === "error" || agents.isError);
  const source = unavailable || !agent ? null : file.source;

  const name = source?.item.name ?? null;
  const agentName = agent?.name ?? null;
  useEffect(() => {
    document.title = fileWindowTitle(name, agentName);
  }, [name, agentName]);

  let body: ReactNode;
  if (unavailable) {
    body = (
      <div data-testid="files-unavailable" className="flex min-h-0 flex-1">
        <EmptyState
          icon={FileWarning}
          title="This file isn't available"
          description="It may have been deleted or moved, or you can't open it."
        />
      </div>
    );
  } else if (failed) {
    body = (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-[13px] text-muted-foreground">Couldn't open this file.</p>
        <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => retryFailedReads(qc)}>
          Try again
        </Button>
      </div>
    );
  } else if (!source || !agentId) {
    body = (
      <div className="flex flex-1 items-center justify-center text-muted-foreground" aria-busy>
        <Spinner />
      </div>
    );
  } else {
    body = (
      <FileViewer
        source={source}
        adapters={file.adapters as FileViewerAdapters}
        host="window"
        nameId={nameId}
        autoFocusName
        menu={(trigger) => <FileActionMenu item={source.item} ctx={ctx} trigger={trigger} />}
        ask={
          <AskAboutFile
            source={source}
            target={askTarget(source.item, ctx)}
            // § 9.3: in the window, Open chat opens in the opener (the window never becomes a copy of the app).
            onOpenChat={(conversationId) => openInOpener(agentChatPath(agentId, conversationId))}
          />
        }
      />
    );
  }

  return (
    <main
      aria-labelledby={source ? nameId : undefined}
      aria-label={source ? undefined : unavailable ? "This file isn't available" : "File"}
      data-testid="file-window"
      style={agent ? { borderTopColor: agentColorVar(agent.color) } : undefined}
      className="flex h-dvh w-full min-w-0 flex-col overflow-hidden border-t-2 bg-background *:min-h-0"
    >
      {body}
    </main>
  );
}
