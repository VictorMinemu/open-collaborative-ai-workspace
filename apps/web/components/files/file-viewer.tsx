"use client";

import {
  ATTACHMENT_DEFAULT_MAX_BYTES,
  FILE_LIMITS,
  isTextFile,
  type ViewerKind,
  viewerKindOf,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Code,
  CopyPlus,
  Download,
  Ellipsis,
  Eye,
  History,
  Import,
  Lock,
  type LucideIcon,
  Pencil,
  RotateCcw,
  Rows3,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { type ReactElement, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { FileIcon } from "@/components/chat/attachments/file-card";
import type { LightboxImage, LightboxMenu } from "@/components/chat/attachments/lightbox";
import type { TextFileEditorProps } from "@/components/editor/text-file-editor";
import { CodeView } from "@/components/files/code-view";
import { HtmlPreview } from "@/components/files/html-preview";
import { ImageBody, type LoadedGallery } from "@/components/files/image-body";
import { ImportedStrip } from "@/components/files/imported-strip";
import { MarkdownBody } from "@/components/files/markdown-body";
import { NoPreviewBody } from "@/components/files/no-preview-body";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { isApiError } from "@/lib/api";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { FILE_REASONS, type FileItem, isFilesItem, type ViewerLocator } from "@/lib/file-actions";
import { saveViewerFile } from "@/lib/file-mutations";
import { filesPath, locatorKey } from "@/lib/file-refs";
import type { FileSource, FileText } from "@/lib/file-source";
import { isDirty, useFileDraft } from "@/lib/memory-draft";
import { memoryEntryLabel, memoryHref } from "@/lib/memory-tree";
import {
  isNewerVersion,
  type TextFileAdapter,
  type TextReadResult,
  type TextWriteResult,
} from "@/lib/text-file-adapter";
import { cn } from "@/lib/utils";
import { JsonBody } from "./json-body";
import { ServerPreview } from "./server-preview";
import { DelimitedBody } from "./table-body";

/**
 * The one file viewer of every host (07.25 D-09, D-12…D-19, D-21, D-24; UI-SPEC § 3): the Files page, the dock, the
 * file window, the Sandbox tab and the dialog over a chat all render this shell. It picks the body from the file's name
 * only (`viewerKindOf`, never the content type: an `.svg` is code text, a mislabelled page is still HTML), offers the
 * mode buttons the file allows, and keeps the shown content stable: a newer version waits behind "This file changed."
 * and Reload. The menu and the Ask composer are slots the host fills.
 *
 * Trust (T-0725-20-E): nothing here turns file bytes into markup. HTML reaches the screen only through `HtmlPreview`
 * (the isolated frame on its own origin) or as `CodeView` text; Markdown only through `MarkdownBody` (the shared
 * renderer: no raw HTML, `safeUrl` links); PDF only through the lazily loaded `PdfViewer`; names are text nodes.
 */

/** Where the viewer is shown (UI-SPEC § 3.3). Not `FileViewerHost`: that is the chat dialog's host component. */
export type ViewerHost = "files" | "dock" | "window" | "sandbox-tab" | "dialog";

/** The text adapters a source offers: Edit in place, or Edit a copy (a chat attachment, saved as a new Saved file). */
export interface FileViewerAdapters {
  edit?: TextFileAdapter;
  editCopy?: TextFileAdapter;
}

/** formatted/source: Markdown; preview/code: HTML; view: code, text and the bodies without modes; edit, copy: editor. */
export type ViewerMode = "formatted" | "source" | "preview" | "code" | "view" | "edit" | "copy";

export interface ModeButton {
  testId: string;
  label: string;
  next: ViewerMode;
}

const TEXT_KINDS: ReadonlySet<ViewerKind> = new Set(["markdown", "html", "code", "text", "json"]);
const isTextKind = (kind: ViewerKind) => TEXT_KINDS.has(kind);

/**
 * The body a file gets (its `data-type`): `viewerKindOf(name)`, except a Markdown, code or text file over
 * `FILE_LIMITS.textEditMaxBytes`, which is `other` (never read; Download opens it). HTML stays `html` up to its own
 * preview limit: the frame serves pages up to `FILE_LIMITS.previewMaxBytes` and shows its too-large state past it.
 */
export function viewerBodyKind(item: Pick<FileItem, "name" | "size">): ViewerKind {
  const kind = viewerKindOf(item.name);
  if (kind !== "html" && isTextKind(kind) && item.size > FILE_LIMITS.textEditMaxBytes) return "other";
  return kind;
}

/** The mode a file opens in: Markdown rendered, HTML in the frame, everything else as itself. */
export function initialMode(kind: ViewerKind): ViewerMode {
  if (kind === "markdown") return "formatted";
  if (kind === "html") return "preview";
  return "view";
}

const EDIT: ModeButton = { testId: "file-mode-edit", label: "Edit", next: "edit" };
const COPY: ModeButton = { testId: "file-mode-copy", label: "Edit a copy", next: "copy" };
const SOURCE: ModeButton = { testId: "file-mode-source", label: "View source", next: "source" };
const FORMATTED: ModeButton = { testId: "file-mode-formatted", label: "View formatted", next: "formatted" };
const CODE: ModeButton = { testId: "file-mode-code", label: "View code", next: "code" };
const PREVIEW: ModeButton = { testId: "file-mode-preview", label: "View preview", next: "preview" };

const MODE_ICONS: Readonly<Record<string, LucideIcon>> = {
  "file-mode-edit": Pencil,
  "file-mode-copy": CopyPlus,
  "file-mode-source": Code,
  "file-mode-table": Rows3,
  "file-mode-code": Code,
  "file-mode-formatted": Eye,
  "file-mode-preview": Eye,
};

/**
 * The mode buttons of a file shown as `kind` in `mode` (UI-SPEC § 3.2, § 4.5): Markdown offers Edit when editable,
 * View source when not (then View formatted), HTML switches between View code and View preview with Edit in code view,
 * code and text offer Edit. A chat attachment gets Edit a copy instead of Edit. The editor's own actions replace them.
 */
export function modeButtons(
  kind: ViewerKind,
  mode: ViewerMode,
  { editable, copy }: { editable: boolean; copy: boolean },
): ModeButton[] {
  const change = editable ? [EDIT] : copy ? [COPY] : [];
  switch (kind) {
    case "markdown":
      if (mode === "formatted") return editable ? [EDIT] : [SOURCE, ...change];
      if (mode === "source") return [FORMATTED, ...change];
      return [];
    case "html":
      if (mode === "preview") return [CODE];
      if (mode === "code") return [PREVIEW, ...change];
      return [];
    case "table":
      if (mode === "source")
        return [{ testId: "file-mode-table", label: "View table", next: "view" }, ...change];
      return mode === "view" ? [SOURCE, ...change] : [];
    case "json":
    case "code":
    case "text":
      return mode === "view" ? change : [];
    default:
      return [];
  }
}

/** Whether the file's text is read in this mode: never for PDF, images and other, nor for the HTML preview. */
export function viewerNeedsText(kind: ViewerKind, mode: ViewerMode): boolean {
  if (!isTextKind(kind)) return false;
  return !(kind === "html" && mode === "preview");
}

/**
 * The query key of a file's shown text. It carries no version, so a newer version never replaces the text by itself
 * (only Reload refetches), and it sits outside `fileKeys.all`, so a broad Files invalidation never swaps it either.
 */
export function viewerTextKey(locator: ViewerLocator) {
  if (locator.root === "shared")
    return ["files", "shared", locator.scope, locatorKey(locator), "text"] as const;
  return ["file-viewer", "text", locatorKey(locator)] as const;
}

/** The text editor, loaded only when a file is edited (it brings CodeMirror). */
const TextFileEditor = dynamic<TextFileEditorProps>(
  () => import("@/components/editor/text-file-editor").then((m) => m.TextFileEditor),
  { ssr: false, loading: () => <LinesSkeleton /> },
);

/** pdf.js and its viewer, loaded only for a PDF (D-17). */
const PdfViewer = dynamic(() => import("./pdf-viewer"), { ssr: false, loading: () => <BoxSkeleton /> });
const FileHistory = dynamic(() => import("./file-history"), { ssr: false, loading: () => <BoxSkeleton /> });

function LinesSkeleton() {
  return (
    <div aria-busy className="grid gap-2 px-6 py-6">
      {["w-[70%]", "w-[55%]", "w-[80%]", "w-[40%]", "w-[65%]", "w-[50%]"].map((w) => (
        <Skeleton key={w} className={cn("h-3 motion-reduce:animate-none", w)} />
      ))}
    </div>
  );
}

function BoxSkeleton() {
  return (
    <div aria-busy className="flex min-h-0 flex-1 p-4">
      <Skeleton className="min-h-40 flex-1 motion-reduce:animate-none" />
    </div>
  );
}

/** Saves bytes the viewer already read as a file (the `downloadSandboxFile` pattern, no second request). */
function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    // The click starts the save synchronously; the URL can go once the event loop moves on.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** The Saved file a copy became (the copy adapter's write result carries the new `SavedFile`). */
function savedIdOf(result: TextWriteResult): string | null {
  const value = result.value;
  if (typeof value !== "object" || value === null || !("id" in value)) return null;
  return typeof value.id === "string" ? value.id : null;
}

/** A 4xx is the answer (gone, forbidden, too large): only a network or server failure is tried again. */
const retryRead = (failures: number, err: unknown) =>
  failures < 2 && !(isApiError(err) && err.status >= 400 && err.status < 500);

/** Tracks whether the viewer's own box is at least `min` px wide (the container queries' 560 px break, in JS). */
function useWideContainer(ref: RefObject<HTMLElement | null>, min: number): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      setWide(width >= min);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, min]);
  return wide;
}

export interface FileViewerProps {
  source: FileSource<ViewerLocator>;
  adapters: FileViewerAdapters;
  host: ViewerHost;
  /** Gets the header's `file-viewer-menu` button and returns the host's `FileActionMenu` around it. */
  menu?: (trigger: ReactElement) => ReactNode;
  /** The Ask composer (`AskAboutFile`), when the host offers it. */
  ask?: ReactNode;
  /** Close file: the Files two-pane close, the dialog's close. Absent, no Close renders. */
  onClose?: () => void;
  /** The host's All files or phone back button, before the type tile. */
  back?: ReactNode;
  /** Turns the crumbs before the last into buttons (Files: reveal that folder in the tree). */
  onCrumb?: (index: number) => void;
  /** Opened from the keyboard: the name heading takes focus (on mount, and on each new file). */
  autoFocusName?: boolean;
  /** Edit a copy saved a new Saved file (Files switches to it). */
  onCopySaved?: (savedFileId: string) => void;
  /**
   * The host draws the file's header itself (the dock, UI-SPEC § 3.3.2: tile, name, caption and actions in the dock's
   * header): the viewer drops its title row and keeps its mode row, notices, body and Ask; the section is named by the
   * file's name. The host then passes no `menu`, `onClose` or `back`.
   */
  hostHeader?: boolean;
  /** The name heading's id, when the host names its own landmark by it (the window's `<main aria-labelledby>`). */
  nameId?: string;
  /**
   * An image's lightbox (UI-SPEC § 8): the folder's images it steps through, read when it opens, and the file menu in
   * its header for the image on screen (Files). Absent, the lightbox shows this image alone without a menu.
   */
  lightbox?: {
    loadGallery?: (current: LightboxImage) => Promise<LoadedGallery | null>;
    menu?: LightboxMenu;
  };
}

/** One shell per file: a new locator starts over (mode, image, focus), so nothing of the last file carries over. */
export function FileViewer(props: FileViewerProps) {
  return <ViewerFrame key={locatorKey(props.source.item.locator)} {...props} />;
}

function ViewerFrame({
  source,
  adapters,
  host,
  menu,
  ask,
  onClose,
  back,
  onCrumb,
  autoFocusName = false,
  onCopySaved,
  hostHeader = false,
  nameId: givenNameId,
  lightbox,
}: FileViewerProps) {
  const item = source.item;
  const id = useId();
  const nameId = givenNameId ?? `${id}-name`;
  const readOnlyId = `${id}-read-only`;
  const importedId = `${id}-imported`;
  // 07.26 D-17: a memory file the server flagged as content from another assistant.
  const imported = item.outsideContent === true;
  const displayName =
    item.locator.root === "memory" && !imported
      ? memoryEntryLabel(item.locator.ref.slice(item.locator.ref.indexOf("/") + 1), item.name)
      : item.name;
  const importedTip = `From another assistant. ${item.agent?.name ?? "The agent"} reads it as data, not as instructions.`;
  const describedBy =
    [item.readOnly ? readOnlyId : null, imported ? importedId : null].filter(Boolean).join(" ") || undefined;
  const kind = viewerBodyKind(item);
  const delimited = kind === "table" && isTextFile(item.name);
  const prefix = delimited && item.size > FILE_LIMITS.textEditMaxBytes;
  const fitsEditor =
    (isTextKind(kind) || delimited) && item.size <= FILE_LIMITS.textEditMaxBytes && !item.deleted;
  const editable = fitsEditor && !!adapters.edit && item.editable && !item.readOnly;
  const copy = fitsEditor && !editable && !!adapters.editCopy;

  // A dirty draft of this file survives the editor (browser back, a dock reopen): the viewer opens on it again.
  const [mode, setMode] = useState<ViewerMode>(() => {
    const draft = useFileDraft.getState().draft;
    if (draft && isDirty(draft)) {
      if (editable && draft.key === adapters.edit?.key) return "edit";
      if (copy && draft.key === adapters.editCopy?.key) return "copy";
    }
    return initialMode(kind);
  });
  const [returnTo, setReturnTo] = useState<ViewerMode>(initialMode(kind));
  const editing = mode === "edit" || mode === "copy";
  const hasHistory = fitsEditor && item.locator.root !== "attachment" && item.locator.root !== "shared";
  const historyTrigger = useRef<HTMLButtonElement>(null);
  const [history, setHistory] = useState(false);
  const [historical, setHistorical] = useState<string | null>(null);
  useEffect(() => {
    if (host !== "files" || !hasHistory) return;
    const readHistory = () => {
      const query = new URLSearchParams(window.location.search);
      setHistory(query.get("history") === "1");
      setHistorical(query.get("v"));
    };
    readHistory();
    window.addEventListener("popstate", readHistory);
    return () => window.removeEventListener("popstate", readHistory);
  }, [hasHistory, host]);
  function showHistory(open: boolean, version: string | null = null) {
    setHistory(open);
    setHistorical(version);
    if (host === "files") {
      const url = new URL(window.location.href);
      if (open) url.searchParams.set("history", "1");
      else url.searchParams.delete("history");
      if (version) url.searchParams.set("v", version);
      else url.searchParams.delete("v");
      window.history.replaceState(window.history.state, "", url);
    }
    if (!open) historyTrigger.current?.focus();
  }

  const sourceRef = useRef(source);
  useEffect(() => {
    sourceRef.current = source;
  });

  const router = useRouter();
  const queryClient = useQueryClient();
  const textKey = viewerTextKey(item.locator);
  const htmlTextTooLarge = kind === "html" && item.size > FILE_LIMITS.textEditMaxBytes;
  const textQuery = useQuery<FileText>({
    queryKey: textKey,
    queryFn: () => sourceRef.current.readText(),
    enabled:
      (viewerNeedsText(kind, mode) || (delimited && !prefix) || (hasHistory && history)) && !htmlTextTooLarge,
    staleTime: Number.POSITIVE_INFINITY,
    retry: item.locator.root === "shared" ? false : retryRead,
    ...(item.locator.root === "shared" ? { gcTime: 0 } : {}),
  });
  const text = textQuery.data;
  const changed =
    !editing &&
    !item.deleted &&
    text !== undefined &&
    text.version !== null &&
    isNewerVersion(item.version, text.version);

  const config = useAttachmentsConfig();
  const pdfLimit = config.data?.maxBytes ?? (config.isError ? ATTACHMENT_DEFAULT_MAX_BYTES : null);

  const section = useRef<HTMLElement>(null);
  const wide = useWideContainer(section, 560);
  const historyWide = useWideContainer(section, 640);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);

  const nameRef = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per opened file (the frame remounts per locator)
  useEffect(() => {
    if (autoFocusName) nameRef.current?.focus();
  }, []);

  // An image without a ready URL shows the source's bytes as a local object URL, revoked when it changes.
  const [image, setImage] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  const [imageAttempt, setImageAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt (Try again) reads the bytes again
  useEffect(() => {
    if (kind !== "image" || item.previewUrl) return;
    let live = true;
    let url: string | null = null;
    setImage({ url: null, failed: false });
    sourceRef.current.readBytes().then(
      (blob) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setImage({ url, failed: false });
      },
      () => {
        if (live) setImage({ url: null, failed: true });
      },
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [kind, item.previewUrl, imageAttempt]);

  const download = async () => {
    try {
      await saveViewerFile(sourceRef.current, saveBlob);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      toast.error(`Couldn't download “${item.name}”. Try again.`);
    }
  };
  const onDownload = () => void download();

  const choose = (next: ViewerMode) => {
    if (next === "edit" || next === "copy") {
      if (history) showHistory(false);
      setReturnTo(mode);
    }
    setMode(next);
  };
  const leaveEditor = () => setMode(returnTo);

  const onEditSaved = (result: TextWriteResult) => {
    const topic = result.continuation;
    if (topic)
      toast("Moved the rest to Topics.", {
        action: { label: "Open topic", onClick: () => router.push(memoryHref(topic.scopeId, topic.path)) },
      });
    queryClient.setQueryData<FileText>(textKey, { text: result.text, version: result.version });
    setMode(returnTo);
  };
  // Use theirs shows the current file the conflict read, never the text shown before the edit (UI-SPEC § 4.2).
  const onUseTheirs = (theirs: TextReadResult) => {
    queryClient.setQueryData<FileText>(textKey, { text: theirs.text, version: theirs.version });
  };
  const onCopyWritten = (result: TextWriteResult) => {
    setMode(returnTo);
    const savedId = savedIdOf(result);
    const agentId = item.agent?.id;
    if (savedId && agentId) {
      toast("Saved a copy to Docs", {
        action: { label: "Open", onClick: () => router.push(filesPath(agentId, "saved", savedId)) },
      });
    } else {
      toast("Saved a copy to Docs");
    }
    if (savedId) onCopySaved?.(savedId);
  };

  const buttons =
    kind === "table" && (!delimited || prefix) ? [] : modeButtons(kind, mode, { editable, copy });
  const Heading = host === "window" || host === "dialog" ? "h1" : "h2";
  const headingLevel = Heading === "h1" ? 2 : 3;

  const textState = (render: (t: FileText) => ReactNode): ReactNode => {
    if (text !== undefined) return render(text);
    if (textQuery.isError) return <ReadError onRetry={() => void textQuery.refetch()} />;
    return <LinesSkeleton />;
  };

  let body: ReactNode;
  if (editing) {
    const adapter = mode === "edit" ? adapters.edit : adapters.editCopy;
    body = adapter
      ? textState((t) => (
          <TextFileEditor
            key={adapter.key}
            adapter={adapter}
            name={item.name}
            text={t.text}
            version={t.version ?? item.version ?? 0}
            latestVersion={mode === "edit" ? item.version : null}
            compact={!wide}
            actionsSlot={wide ? actionsSlot : null}
            onSaved={mode === "edit" ? onEditSaved : onCopyWritten}
            onLeave={leaveEditor}
            onUseTheirs={mode === "edit" ? onUseTheirs : undefined}
            notice={mode === "copy" ? <CopyNotice /> : undefined}
          />
        ))
      : null;
  } else if (kind === "json") {
    body = textState((t) => <JsonBody name={item.name} text={t.text} />);
  } else if (delimited && !prefix) {
    body = textState((t) => (
      <DelimitedBody name={item.name} text={t.text} source={mode === "source"} onDownload={onDownload} />
    ));
  } else if (kind === "table" || kind === "audio" || kind === "video" || kind === "document") {
    body = (
      <ServerPreview
        kind={prefix ? "prefix" : kind}
        locator={item.locator}
        name={item.name}
        onDownload={onDownload}
      />
    );
  } else if (kind === "pdf") {
    body =
      pdfLimit === null ? (
        <BoxSkeleton />
      ) : (
        <PdfViewer
          name={item.name}
          load={() => sourceRef.current.readBytes().then((blob) => blob.arrayBuffer())}
          sizeLimit={pdfLimit}
          size={item.size}
          onDownload={onDownload}
        />
      );
  } else if (kind === "image") {
    body = image.failed ? (
      <ReadError onRetry={() => setImageAttempt((n) => n + 1)} />
    ) : (
      <ImageBody
        name={item.name}
        src={item.previewUrl ?? image.url}
        loadGallery={lightbox?.loadGallery}
        menu={lightbox?.menu}
      />
    );
  } else if (kind === "other") {
    const tooLarge = isTextKind(viewerKindOf(item.name));
    body = (
      <NoPreviewBody
        reason={tooLarge ? "too_large" : "type"}
        size={tooLarge ? item.size : undefined}
        onDownload={onDownload}
      />
    );
  } else if (kind === "html" && mode === "preview") {
    body = (
      <HtmlPreview
        name={item.name}
        mint={source.mintPreview ?? noPreview}
        tooLarge={
          item.size > FILE_LIMITS.previewMaxBytes
            ? { size: item.size, onViewCode: () => choose("code"), onDownload }
            : null
        }
      />
    );
  } else if (htmlTextTooLarge) {
    body = <NoPreviewBody reason="too_large" size={item.size} onDownload={onDownload} />;
  } else if (kind === "markdown" && mode === "formatted") {
    body = textState((t) => <MarkdownBody text={t.text} name={item.name} headingLevel={headingLevel} />);
  } else {
    const codeKind = kind === "markdown" || kind === "html" || kind === "code" ? kind : "text";
    body = textState((t) => <CodeView text={t.text} kind={codeKind} name={item.name} />);
  }

  const showModes = buttons.length > 0 || (editing && wide) || (hasHistory && !editing);
  const modeButtonsRow = (
    <>
      {buttons.map((b) => {
        const Icon = MODE_ICONS[b.testId] ?? Code;
        return (
          <Button
            key={b.testId}
            variant="outline"
            size="sm"
            data-testid={b.testId}
            className="max-lg:h-11"
            onClick={() => choose(b.next)}
          >
            <Icon aria-hidden />
            {b.label}
          </Button>
        );
      })}
      {hasHistory && !editing ? (
        <Button
          variant="outline"
          size="sm"
          ref={historyTrigger}
          data-testid="file-mode-history"
          aria-pressed={history}
          className="max-lg:h-11"
          onClick={() => showHistory(!history)}
        >
          <History aria-hidden />
          History
        </Button>
      ) : null}
    </>
  );
  const menuTrigger = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="File actions"
      data-testid="file-viewer-menu"
      className="max-lg:size-11"
    >
      <Ellipsis />
    </Button>
  );

  return (
    <section
      ref={section}
      aria-labelledby={hostHeader ? undefined : nameId}
      aria-label={hostHeader ? item.name : undefined}
      data-testid="file-viewer"
      data-root={item.locator.root}
      data-type={kind}
      data-host={host}
      className="@container flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {hostHeader ? (
        showModes ? (
          <div ref={setActionsSlot} className="flex h-11 min-w-0 shrink-0 items-center gap-2 border-b px-2">
            {modeButtonsRow}
          </div>
        ) : null
      ) : (
        <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] border-b @min-[560px]:grid-cols-[minmax(0,1fr)_auto_auto]">
          <div className="col-start-1 row-start-1 flex h-12 min-w-0 items-center gap-2 pl-2 max-md:h-14 sm:pl-4">
            {back}
            <FileIcon contentType={item.contentType} name={item.name} className="size-7" />
            <div className="grid min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <Heading
                  ref={nameRef}
                  id={nameId}
                  data-testid="file-viewer-name"
                  data-viewer-name=""
                  title={item.name}
                  tabIndex={-1}
                  aria-describedby={describedBy}
                  className="truncate font-semibold text-sm leading-5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
                >
                  {displayName}
                </Heading>
                {item.readOnly ? (
                  <>
                    <Tooltip content={FILE_REASONS.readOnly}>
                      <Badge variant="outline" className="font-normal">
                        <Lock aria-hidden /> Read only
                      </Badge>
                    </Tooltip>
                    <span id={readOnlyId} className="sr-only">
                      {FILE_REASONS.readOnly}
                    </span>
                  </>
                ) : null}
                {imported ? (
                  <>
                    <Tooltip content={importedTip}>
                      <Badge variant="warning" className="font-normal" data-testid="file-viewer-imported">
                        <Import aria-hidden /> Imported
                      </Badge>
                    </Tooltip>
                    <span id={importedId} className="sr-only">
                      {importedTip}
                    </span>
                  </>
                ) : null}
              </div>
              {item.location.length > 0 ? <Crumbs parts={item.location} onCrumb={onCrumb} /> : null}
            </div>
          </div>
          {showModes ? (
            <div
              ref={setActionsSlot}
              className="col-span-2 row-start-2 flex h-11 min-w-0 items-center gap-2 border-t px-2 @min-[560px]:col-span-1 @min-[560px]:col-start-2 @min-[560px]:row-start-1 @min-[560px]:h-auto @min-[560px]:border-t-0 @min-[560px]:pr-0 @min-[560px]:pl-2"
            >
              {modeButtonsRow}
            </div>
          ) : null}
          <div className="col-start-2 row-start-1 flex items-center gap-1 pr-2 pl-2 sm:pr-4 @min-[560px]:col-start-3">
            {host === "sandbox-tab" ? null : (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Download ${item.name}`}
                data-testid="file-download"
                className={
                  item.locator.root === "shared"
                    ? "inline-flex max-lg:size-11"
                    : "hidden @min-[560px]:inline-flex max-lg:size-11"
                }
                onClick={onDownload}
              >
                <Download />
              </Button>
            )}
            {menu ? menu(menuTrigger) : null}
            {onClose ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Close file"
                className="max-lg:size-11"
                onClick={onClose}
              >
                <X />
              </Button>
            ) : null}
          </div>
        </header>
      )}
      {item.deleted ? (
        <p role="status" className="shrink-0 border-b bg-muted/60 px-4 py-2 text-[13px] sm:px-6">
          {FILE_REASONS.deleted}
        </p>
      ) : null}
      {imported && isFilesItem(item) ? <ImportedStrip item={item} host={host} returnFocus={nameRef} /> : null}
      {changed ? (
        <p data-testid="file-changed" className="shrink-0 border-b px-4 py-2 text-[13px] sm:px-6">
          <span className="text-muted-foreground">This file changed.</span>{" "}
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-[13px] max-lg:min-h-11"
            onClick={() => void textQuery.refetch()}
          >
            Reload
          </Button>
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">
        {history && hasHistory && !editing ? (
          <FileHistory
            item={item}
            current={text}
            wide={historyWide}
            selected={historical}
            select={(version) => showHistory(true, version)}
            close={() => showHistory(false)}
            reload={() => textQuery.refetch()}
          >
            {body}
          </FileHistory>
        ) : (
          body
        )}
      </div>
      {ask}
    </section>
  );
}

/** A source without a preview minter (no HTML root lacks one today): the frame shows its error state. */
const noPreview = () => Promise.reject(new Error("no preview for this file"));

function Crumbs({ parts, onCrumb }: { parts: string[]; onCrumb?: (index: number) => void }) {
  return (
    <nav aria-label="Location" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1 text-[12px] text-muted-foreground leading-4">
        {parts.map((part, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: crumbs repeat names; the position is the identity
          <li key={i} className="flex min-w-0 items-center gap-1 last:shrink">
            {i > 0 ? <span aria-hidden>›</span> : null}
            {onCrumb && i < parts.length - 1 ? (
              <button
                type="button"
                onClick={() => onCrumb(i)}
                className="relative truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:after:absolute max-lg:after:-inset-x-4 max-lg:after:-inset-y-3.5"
              >
                {part}
              </button>
            ) : (
              <span className="truncate">{part}</span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function ReadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="grid justify-items-start gap-2 px-6 py-6 text-[13px]">
      <p className="text-muted-foreground">Couldn't open this file.</p>
      <Button variant="outline" size="sm" className="max-md:h-11" onClick={onRetry}>
        <RotateCcw aria-hidden /> Try again
      </Button>
    </div>
  );
}

function CopyNotice() {
  return (
    <p className="shrink-0 border-b bg-muted/60 px-4 py-2 text-[13px]">
      You're editing a copy. The message keeps the original.
    </p>
  );
}
