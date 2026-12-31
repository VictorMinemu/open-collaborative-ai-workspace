"use client";

import { type ReactNode, useMemo, useState } from "react";
import { useWorkOutboxDelivery } from "@/lib/use-work-outbox";
import { useWorkZoneOrgSync } from "@/lib/workzone-queries";
import { NewSessionDialog } from "./new-session-dialog";
import { NewProjectDialog } from "./projects/new-project-dialog";
import { ShareFolderDialog } from "./projects/share-folder-dialog";
import { SessionSidebar } from "./session-sidebar";
import { TerminalsProvider } from "./terminal/terminals-context";
import { type NewSessionPreselect, WorkZoneContext } from "./work-zone-context";

/**
 * Work Zone chrome: session sidebar + content, the shared "New session" and "New project" dialogs (the sidebar's "+"
 * buttons open them, 07.10-05) and live org sync.
 */
export function WorkZoneShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<NewSessionPreselect | undefined>();
  const [projectOpen, setProjectOpen] = useState(false);
  const [defaultParentId, setDefaultParentId] = useState<string | undefined>();
  const [sharing, setSharing] = useState<string | null>(null);
  useWorkZoneOrgSync();
  useWorkOutboxDelivery();
  const ctx = useMemo(
    () => ({
      openNewSession(next?: NewSessionPreselect) {
        setTarget(next);
        setOpen(true);
      },
      openNewProject(parentId?: string) {
        setDefaultParentId(parentId);
        setProjectOpen(true);
      },
      openShareFolder: setSharing,
    }),
    [],
  );
  return (
    <WorkZoneContext.Provider value={ctx}>
      <TerminalsProvider>
        <SessionSidebar />
        <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      </TerminalsProvider>
      <NewSessionDialog open={open} onOpenChange={setOpen} initialTarget={target} />
      <NewProjectDialog open={projectOpen} onOpenChange={setProjectOpen} defaultParentId={defaultParentId} />
      <ShareFolderDialog projectId={sharing} onClose={() => setSharing(null)} />
    </WorkZoneContext.Provider>
  );
}
