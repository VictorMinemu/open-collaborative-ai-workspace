"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Lightbox, type LightboxImage } from "@/components/chat/attachments/lightbox";
import { useModule } from "@/components/shell/module-gate";
import { useRightDock } from "@/components/shell/right-dock";
import { useIsDesktop } from "@/hooks/use-media-query";
import { useAgentChat, usePersonalAgents } from "@/lib/agent-queries";
import { useRuntimeConfig } from "@/lib/config";
import { askTarget, type FileHostContext, type FileItem } from "@/lib/file-actions";
import { downloadFile } from "@/lib/file-mutations";
import { type FileLocator, locatorKey } from "@/lib/file-refs";
import { useFileSource } from "@/lib/file-sources";
import { type FileViewerRequest, useFileViewerRequest } from "@/lib/file-viewer-request";
import { useSavedQuota } from "@/lib/files-queries";
import { useOfferFile } from "@/lib/use-open-context";
import { AskAboutFile } from "./ask-about-file";
import { FileActionMenu } from "./file-action-menu";
import { FileViewerDialog } from "./file-viewer-dialog";

/**
 * The one host of the shared viewer outside the Files page (07.25 D-18, D-19, D-24, D-41, D-42; UI-SPEC § 3.3.5, § 8,
 * § 9.3). Whatever asked for a file with `requestFileViewer` (a chat card, a menu's Open or Ask about this) is shown
 * here: an image in the one lightbox, every other type in `FileViewerDialog`, with the shared menu in its header and,
 * when `askTarget` gives one, the Ask composer under it. Mounted once in the app shell and once in an agent window.
 *
 * Presentation only: the source reads the file through the API, which decides whether the viewer may (T-0725-21-E),
 * and file bytes reach the screen only inside `FileViewer` (an HTML file only through its isolated frame,
 * T-0725-31-E). Nothing here renders a file's content.
 */
export function FileViewerHost({ inWindow = false }: { inWindow?: boolean }) {
  const { request, close } = useFileViewerRequest();
  if (!request) return null;
  // A new file (or the same one asked about) starts fresh: its own source, focus return and Ask composer.
  const key = `${locatorKey(request.locator)}|${request.opener.intent ?? "view"}`;
  return <HostedFile key={key} request={request} close={close} inWindow={inWindow} />;
}

/** "This file isn't available anymore." (FILE_SENTENCES.file_not_found) and the viewer's error sentence. */
const UNAVAILABLE = "This file isn't available anymore.";
const FAILED = "Couldn't open this file.";

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The agent whose Files view holds the file: the locator's own, else the viewer's personal agent whose DM is the chat it
 * was opened from, else that agent chat's agent (asked only once the DM lookup found none). `resolving` while unknown.
 */
function useHostAgent(request: FileViewerRequest): { agentId: string | null; resolving: boolean } {
  const own = request.locator.agentId;
  const from = request.opener.openedFrom?.conversationId ?? null;
  const personal = usePersonalAgents({ enabled: own === null && from !== null });
  const dm =
    own === null && from !== null
      ? personal.data?.bots.find((b) => b.dmId !== null && sameId(b.dmId, from))
      : undefined;
  const askChat = own === null && from !== null && personal.isSuccess && !dm;
  const chat = useAgentChat(askChat ? from : null);
  if (own !== null || from === null) return { agentId: own, resolving: false };
  if (personal.isPending) return { agentId: null, resolving: true };
  if (dm) return { agentId: dm.id, resolving: false };
  if (askChat && chat.isPending) return { agentId: null, resolving: true };
  return { agentId: askChat ? (chat.data?.agentId ?? null) : null, resolving: false };
}

function HostedFile({
  request,
  close,
  inWindow,
}: {
  request: FileViewerRequest;
  close: () => void;
  inWindow: boolean;
}) {
  const { opener } = request;
  const { agentId, resolving } = useHostAgent(request);
  const locator = useMemo<FileLocator>(
    () => ({ root: request.locator.root, ref: request.locator.ref, agentId }),
    [request.locator.root, request.locator.ref, agentId],
  );
  const { source, adapters, status } = useFileSource(
    resolving ? null : locator,
    opener.attachment ? { attachment: opener.attachment } : undefined,
  );
  useOfferFile(source?.item ?? null, "dialog");
  const failed = !resolving && (status === "unavailable" || status === "error");

  // A file the viewer can't open (gone, never theirs) or that failed to load: say so once and drop the request.
  useEffect(() => {
    if (!failed) return;
    toast.error(status === "unavailable" ? UNAVAILABLE : FAILED);
    close();
  }, [failed, status, close]);

  if (resolving || !source) return null;
  const image = source.item.viewerKind === "image" && opener.intent !== "ask" && !!source.item.previewUrl;
  return image ? (
    <HostedImage request={request} item={source.item} close={close} inWindow={inWindow} />
  ) : (
    <HostedDialog request={request} source={source} adapters={adapters} close={close} inWindow={inWindow} />
  );
}

/**
 * The menu's place: inside the file's own viewer (no Open), the dialog host, the chat it came from (the Ask target when
 * the viewer may post, D-41). Unknown facts never disable an action (the API decides each act again).
 */
function useHostContext(item: FileItem, request: FileViewerRequest, inWindow: boolean, menuOpen: boolean) {
  const windows = useIsDesktop();
  const dock = useRightDock();
  const memory = useModule("memory");
  const personal = usePersonalAgents();
  const quota = useSavedQuota({ enabled: menuOpen });
  const from = request.opener.openedFrom;
  const docked =
    dock?.item?.kind === "file" &&
    locatorKey({ root: dock.item.root, agentId: dock.item.agentId, ref: dock.item.ref }) ===
      locatorKey(item.locator);
  const q = quota.data;
  const message = item.message;
  const ctx: FileHostContext = {
    host: "dialog",
    inViewer: true,
    // An agent window has no dock: no Open in panel there.
    dockShowsIt: inWindow || dock === null || docked,
    windows: !inWindow && windows,
    // Opened over the message's own chat: Go to message would only land where the viewer already is.
    messageId:
      message && from && sameId(message.conversationId, from.conversationId) ? message.messageId : null,
    memoryOn: memory !== "off",
    savedFull: q ? q.usedBytes >= q.maxBytes || q.usedCount >= q.maxCount : false,
    hasPersonalAgent: personal.data ? personal.data.bots.length > 0 : true,
    openedFrom: from,
  };
  return ctx;
}

/** Focuses the chat's composer once it is on screen (after the viewer dialog closed over it). */
function chatComposer(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="composer"]');
}

function HostedDialog({
  request,
  source,
  adapters,
  close,
  inWindow,
}: {
  request: FileViewerRequest;
  source: NonNullable<ReturnType<typeof useFileSource>["source"]>;
  adapters: ReturnType<typeof useFileSource>["adapters"];
  close: () => void;
  inWindow: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const item = source.item;
  const ctx = useHostContext(item, request, inWindow, menuOpen);
  // Where focus goes when the dialog closes: the card that opened it, or the chat's composer after Ask sent (§ 9.3).
  const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(request.opener.returnFocus);
  const target = askTarget(item, ctx);
  const from = request.opener.openedFrom;

  const onSent = (conversationId: string) => {
    // Asked in the chat beneath: the dialog closes and the question is at the chat's bottom, focus in its composer.
    // A question that went to a new chat keeps the dialog, with its "Sent to … · Open chat" line.
    if (!from || !sameId(conversationId, from.conversationId)) return;
    setReturnFocus(chatComposer() ?? request.opener.returnFocus);
    setOpen(false);
  };

  return (
    <FileViewerDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
      onClosed={close}
      source={source}
      adapters={adapters}
      returnFocus={returnFocus}
      menu={(trigger) => (
        <FileActionMenu item={item} ctx={ctx} trigger={trigger} open={menuOpen} onOpenChange={setMenuOpen} />
      )}
      ask={
        target ? (
          <AskAboutFile source={source} target={target} onSent={onSent} showSent={target.kind !== "chat"} />
        ) : undefined
      }
    />
  );
}

/** An image asked for outside its message's own lightbox (a card of an image without previews): the one lightbox. */
function HostedImage({
  request,
  item,
  close,
  inWindow,
}: {
  request: FileViewerRequest;
  item: FileItem;
  close: () => void;
  inWindow: boolean;
}) {
  const { apiUrl } = useRuntimeConfig();
  const [menuOpen, setMenuOpen] = useState(false);
  const ctx = useHostContext(item, request, inWindow, menuOpen);
  const seed = request.opener.attachment;
  const returnFocus = useRef(request.opener.returnFocus);
  const image: LightboxImage = {
    id: item.locator.ref,
    name: item.name,
    src: item.previewUrl ?? "",
    size: item.size,
    ...(seed
      ? { downloadHref: `${apiUrl}${seed.downloadUrl}` }
      : { onDownload: () => void downloadFile(item) }),
    ...(seed ? { width: seed.width, height: seed.height } : {}),
  };
  const onClose = () => {
    close();
    const back = returnFocus.current;
    if (back?.isConnected) requestAnimationFrame(() => back.focus());
  };
  return (
    <Lightbox
      images={[image]}
      index={0}
      onClose={onClose}
      menu={({ trigger }) => (
        <FileActionMenu item={item} ctx={ctx} trigger={trigger} open={menuOpen} onOpenChange={setMenuOpen} />
      )}
    />
  );
}
