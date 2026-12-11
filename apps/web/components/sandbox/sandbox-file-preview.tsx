"use client";

import { FILE_SENTENCES, type SandboxFileEntry } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, Download, FolderOpen, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { AskAboutFile } from "@/components/files/ask-about-file";
import { FileActionMenu } from "@/components/files/file-action-menu";
import { FileViewer } from "@/components/files/file-viewer";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useIsDesktop } from "@/hooks/use-media-query";
import { usePersonalAgents } from "@/lib/agent-queries";
import { askTarget, type FileHostContext } from "@/lib/file-actions";
import { fileKeys } from "@/lib/file-query-keys";
import type { FileLocator } from "@/lib/file-refs";
import { useFileSource } from "@/lib/file-sources";
import { sandboxKeys } from "@/lib/sandbox-queries";
import { cn } from "@/lib/utils";
import { type DeleteTarget, deleteTargetOf } from "./sandbox-dialogs";

/**
 * A sandbox file opened on the bot page's Sandbox tab (07.8-15; 07.25 D-09, D-11, D-12, D-21, D-41; UI-SPEC § 3.3.4,
 * R20). The pane and the phone sheet render the shared `FileViewer host="sandbox-tab"`: Markdown rendered, HTML only in
 * the isolated frame, PDF in the viewer, text editable with the one conflict protocol by the people who may manage the
 * sandbox (the source decides from `viewerCan.files`; the API decides every write again). The visible Download stays
 * this tab's own button (`sandbox-download`); Delete is the shared menu's item, still `sandbox-delete` here, and opens
 * the tab's own delete dialog. The Ask composer shows only for the viewer's own personal agent (`askTarget`).
 * A file the bot changed while it is open shows the viewer's "This file changed." and Reload, never a silent swap.
 */

export interface PreviewFile {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
}

export function previewFileOf(entry: SandboxFileEntry): PreviewFile {
  return { path: entry.path, name: entry.name, size: entry.size ?? 0, modifiedAt: entry.modifiedAt };
}

/** The bot the sandbox belongs to, as the tab knows it (seeds the file's agent for a team bot). */
export interface SandboxAgent {
  id: string;
  name: string;
  enabled: boolean;
}

/** Where the shared menu sits on this tab: inside the viewer of that file, never in a message or the dock's view. */
export function sandboxFileContext(p: {
  windows: boolean;
  memoryOn: boolean;
  hasPersonalAgent: boolean;
}): FileHostContext {
  return {
    host: "sandbox-tab",
    inViewer: true,
    dockShowsIt: false,
    windows: p.windows,
    messageId: null,
    memoryOn: p.memoryOn,
    // Save to Files never applies to a sandbox file (its own reason comes first).
    savedFull: false,
    hasPersonalAgent: p.hasPersonalAgent,
    openedFrom: null,
  };
}

function DownloadButton({
  downloading,
  onDownload,
  className,
}: {
  downloading: boolean;
  onDownload: () => void;
  className?: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onDownload}
      disabled={downloading}
      data-testid="sandbox-download"
      className={className}
    >
      {downloading ? <Spinner /> : <Download />} Download
    </Button>
  );
}

/** Until the file's source answers: the header at once (name, back, Download), then the body's state. */
function Placeholder({
  name,
  back,
  download,
  state,
  onRetry,
}: {
  name: string;
  back?: ReactNode;
  download: ReactNode;
  state: "loading" | "error" | "unavailable";
  onRetry: () => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b pr-2 pl-2 max-md:h-14 sm:pr-4 sm:pl-4">
        {back}
        <h2 className="min-w-0 flex-1 truncate font-semibold text-sm leading-5" title={name}>
          {name}
        </h2>
        {download}
      </div>
      {state === "loading" ? (
        <div aria-busy className="grid gap-2 px-6 py-6">
          {["w-[70%]", "w-[55%]", "w-[80%]", "w-[40%]", "w-[65%]", "w-[50%]"].map((w) => (
            <Skeleton key={w} className={cn("h-3 motion-reduce:animate-none", w)} />
          ))}
        </div>
      ) : state === "error" ? (
        <div role="alert" className="grid justify-items-start gap-2 px-6 py-6 text-[13px]">
          <p className="text-muted-foreground">Couldn't open this file.</p>
          <Button variant="outline" size="sm" className="max-md:h-11" onClick={onRetry}>
            <RotateCcw aria-hidden /> Try again
          </Button>
        </div>
      ) : (
        <p role="status" className="px-6 py-6 text-[13px] text-muted-foreground">
          {FILE_SENTENCES.file_not_found}
        </p>
      )}
    </div>
  );
}

/**
 * The viewer of one sandbox file with the tab's Download and the shared menu, inside the `sandbox-preview` region the
 * tab's locators and keyboard users already know.
 */
function SandboxFileView({
  agent,
  file,
  autoFocusName,
  back,
  download,
  onDelete,
}: {
  agent: SandboxAgent;
  file: PreviewFile;
  autoFocusName: boolean;
  back?: ReactNode;
  /** The visible Download, in the viewer's header (pane) or nowhere (the sheet keeps it at the bottom). */
  download: ReactNode;
  onDelete: (target: DeleteTarget) => void;
}) {
  const qc = useQueryClient();
  const locator: FileLocator = { root: "sandbox", agentId: agent.id, ref: file.path };
  const { source, adapters, status } = useFileSource(locator, { agent });
  const personal = usePersonalAgents();
  const memoryOn = useModule("memory") !== "off";
  const windows = useIsDesktop();
  const ctx = sandboxFileContext({
    windows,
    memoryOn,
    hasPersonalAgent: (personal.data?.bots.length ?? 0) > 0,
  });

  const retry = () => {
    void qc.invalidateQueries({ queryKey: fileKeys.sandboxText(agent.id, file.path) });
    void qc.invalidateQueries({ queryKey: sandboxKeys.status(agent.id) });
  };

  return (
    <div
      role="region"
      aria-label={`Preview of ${file.name}`}
      data-testid="sandbox-preview"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {source ? (
        <FileViewer
          source={source}
          adapters={adapters}
          host="sandbox-tab"
          back={back}
          autoFocusName={autoFocusName}
          menu={(trigger) => (
            <>
              {download}
              <FileActionMenu
                item={source.item}
                ctx={ctx}
                trigger={trigger}
                handlers={{ delete: () => onDelete(deleteTargetOf(source.item)) }}
                testIds={{ delete: "sandbox-delete" }}
              />
            </>
          )}
          ask={<AskAboutFile source={source} target={askTarget(source.item, ctx)} />}
        />
      ) : (
        <Placeholder
          name={file.name}
          back={back}
          download={download}
          state={status === "ready" ? "loading" : status}
          onRetry={retry}
        />
      )}
    </div>
  );
}

/** Desktop pane (≥ 1024) and the in-place preview (768–1023, with "All files"). */
export function SandboxFilePane({
  agent,
  file,
  focusHeading,
  downloading,
  onDownload,
  onDelete,
  onBack,
}: {
  agent: SandboxAgent;
  file: PreviewFile;
  /** Opened from the keyboard: the file name heading takes focus. */
  focusHeading: boolean;
  downloading: boolean;
  onDownload: () => void;
  onDelete: (target: DeleteTarget) => void;
  /** In place (768–1023): back to the tree. */
  onBack?: () => void;
}) {
  return (
    <div data-testid="sandbox-file-pane" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SandboxFileView
        agent={agent}
        file={file}
        autoFocusName={focusHeading}
        back={
          onBack ? (
            <Button
              variant="ghost"
              className="h-11 shrink-0"
              onClick={onBack}
              data-testid="sandbox-all-files"
            >
              <ArrowLeft /> All files
            </Button>
          ) : undefined
        }
        download={
          <DownloadButton downloading={downloading} onDownload={onDownload} className="max-lg:h-11" />
        }
        onDelete={onDelete}
      />
    </div>
  );
}

/** The phone file sheet (< 768, UI-SPEC §3.2): full height, the viewer, Download at the bottom. */
export function SandboxFileSheet({
  agent,
  file,
  downloading,
  onDownload,
  onDelete,
  onClose,
}: {
  agent: SandboxAgent;
  file: PreviewFile | null;
  downloading: boolean;
  onDownload: () => void;
  onDelete: (target: DeleteTarget) => void;
  onClose: () => void;
}) {
  return (
    <Sheet open={file !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="bottom"
        showClose={false}
        data-testid="sandbox-file-sheet"
        className="h-dvh rounded-none border-t-0"
      >
        {file ? (
          <>
            {/* The dialog's name; the viewer's own heading shows it. */}
            <SheetTitle className="sr-only">{file.name}</SheetTitle>
            <SandboxFileView
              agent={agent}
              file={file}
              autoFocusName={false}
              back={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 shrink-0"
                  aria-label="Close file"
                  onClick={onClose}
                >
                  <ChevronDown />
                </Button>
              }
              download={null}
              onDelete={onDelete}
            />
            <div className="flex shrink-0 gap-2 border-t px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
              <DownloadButton downloading={downloading} onDownload={onDownload} className="h-11 flex-1" />
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** Nothing selected yet (desktop pane). */
export function PickAFile() {
  return (
    <EmptyState
      icon={FolderOpen}
      title="Pick a file to preview it"
      description={null}
      className="py-10 [&>p:empty]:hidden"
    />
  );
}
