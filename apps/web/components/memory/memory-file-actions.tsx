"use client";

import {
  MEMORY_LIMITS,
  MEMORY_ROOT_FILE,
  type MemoryFileMeta,
  type MemoryScope,
  memoryPathKey,
  parseMemoryPath,
} from "@ocw/contracts";
import { Ellipsis, FilePlus, FolderPlus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { type FileActionHandlers, FileActionMenu } from "@/components/files/file-action-menu";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { usePersonalAgents } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import type { FileHostContext, FileItem } from "@/lib/file-actions";
import {
  fileName,
  folderIndexPath,
  moveKind,
  newFileContent,
  PATH_EXISTS,
  parentFolder,
  pathErrorText,
  saveErrorText,
} from "@/lib/memory-edit";
import {
  useCreateMemoryFile,
  useDeleteMemoryFile,
  useMemoryFiles,
  useRenameMemoryFile,
} from "@/lib/memory-queries";
import { folderNodeId, type MemoryNode, memoryAncestorIds, memoryHref, scopeNodeId } from "@/lib/memory-tree";
import { useMembers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useMemoryTreeState } from "./memory-tree";

/**
 * File and folder actions (Phase 07.2, 07.2-12, MEM-01, MEM-02, D-08, UI-SPEC "File actions"): New file, New folder
 * (created with its `INDEX.md`), Rename, Move, Delete, Copy path. Paths are validated live with the shared grammar
 * (`parseMemoryPath`) and against the scope's listing; the API re-checks everything. `MEMORY.md` can be edited but
 * never renamed or deleted. Triggers only open a request; one `MemoryActionDialogs` host (in the shell) runs it.
 *
 * A file's menus (the header's ⋯ and a file row's ⋯) are the shared `FileActionMenu` in host `memory` (07.25 D-21,
 * D-43; UI-SPEC R11): the same items, order and reasons as on the Files page, with memory's own path and delete
 * dialogs behind Rename…, Move… and Delete…. A scope the viewer only reads shows them disabled with the D-28 sentence;
 * memory never offers person proposals (D-28). Folder and scope rows keep New file… and New folder….
 */

export type MemoryActionRequest =
  | { kind: "new-file"; scope: MemoryScope; folder: string }
  | { kind: "new-folder"; scope: MemoryScope; folder: string }
  /** One path dialog, two modes: Rename… (and F2) selects the name's stem, Move… the folder part (D-43). */
  | { kind: "rename"; mode: "rename" | "move"; scope: MemoryScope; file: MemoryFileMeta }
  | { kind: "delete"; scope: MemoryScope; file: MemoryFileMeta };

interface ActionsState {
  request: MemoryActionRequest | null;
  open: (r: MemoryActionRequest) => void;
  close: () => void;
}

export const useMemoryActions = create<ActionsState>()((set) => ({
  request: null,
  open: (request) => set({ request }),
  close: () => set({ request: null }),
}));

export const canWriteScope = (scope: MemoryScope | null | undefined) => !!scope?.viewerCan.includes("write");
export const isRootFile = (path: string) => path === MEMORY_ROOT_FILE;

// ---------------------------------------------------------------- triggers

/** The tree column's New file / New folder buttons (writers of the target scope only). */
export function MemoryCreateButtons({ scope, folder }: { scope: MemoryScope | null; folder: string }) {
  const open = useMemoryActions((s) => s.open);
  if (!scope || !canWriteScope(scope)) return null;
  return (
    <span className="flex items-center gap-0.5">
      <Tooltip content="New file">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="New file"
          onClick={() => open({ kind: "new-file", scope, folder })}
        >
          <FilePlus />
        </Button>
      </Tooltip>
      <Tooltip content="New folder">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="New folder"
          onClick={() => open({ kind: "new-folder", scope, folder })}
        >
          <FolderPlus />
        </Button>
      </Tooltip>
    </span>
  );
}

// ---------------------------------------------------------------- the shared file menu (07.25 D-43)

/**
 * A memory file as the shared menu sees it (plan 11's `FileItem`): the memory locator without an agent (the `/memory`
 * page is no agent's Files view), permissions from the scope's `write` unless the caller says otherwise (the header
 * passes the file's own answer).
 */
export function memoryFileItem(
  scope: MemoryScope,
  file: MemoryFileMeta,
  write: boolean = canWriteScope(scope),
): FileItem {
  return {
    locator: { root: "memory", agentId: null, ref: `${scope.id}/${file.path}` },
    name: fileName(file.path),
    size: file.bytes,
    contentType: "text/markdown",
    viewerKind: "markdown",
    version: file.version,
    location: ["Memory", scope.label, ...file.path.split("/").slice(0, -1)],
    editable: write && file.bytes <= MEMORY_LIMITS.fileBytes,
    canChange: write,
    readOnly: !write,
    rootFile: isRootFile(file.path),
    agent: null,
  };
}

/** The `/memory` page as a menu host: no dock, no windows, no chat; memory is on (the page exists). */
export function memoryHostContext({
  inViewer,
  hasPersonalAgent,
}: {
  inViewer: boolean;
  hasPersonalAgent: boolean;
}): FileHostContext {
  return {
    host: "memory",
    inViewer,
    dockShowsIt: false,
    windows: false,
    messageId: null,
    memoryOn: true,
    savedFull: false,
    hasPersonalAgent,
    openedFrom: null,
  };
}

/** Copy path (UI-SPEC § 11.1, existing): the scope-relative path, never anything else. */
async function copyMemoryPath(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(path);
    toast.success("Path copied");
  } catch {
    toast.error("Couldn't copy the path.");
  }
}

/**
 * Memory's own acts behind the shared items: Rename…, Move… and Delete… open memory's dialogs, Copy path copies, and a
 * row's Open goes to the file. Everything else (Download) is the runner's.
 */
function useMemoryFileHandlers(
  scope: MemoryScope,
  file: MemoryFileMeta,
  open?: () => void,
): FileActionHandlers {
  const request = useMemoryActions((s) => s.open);
  return {
    ...(open ? { open } : {}),
    rename: () => request({ kind: "rename", mode: "rename", scope, file }),
    move: () => request({ kind: "rename", mode: "move", scope, file }),
    delete: () => request({ kind: "delete", scope, file }),
    "copy-path": () => void copyMemoryPath(file.path),
  };
}

/** Whether the viewer has a personal agent, from the cache only (the page never fetches it for the menu). */
function useHasPersonalAgent(): boolean {
  return (usePersonalAgents({ enabled: false }).data?.bots.length ?? 0) > 0;
}

/** The file header's ⋯ menu: the shared menu inside the file's viewer (no Open). */
export function MemoryFileMenu({
  scope,
  file,
  canWrite,
  compact,
}: {
  scope: MemoryScope;
  file: MemoryFileMeta;
  canWrite: boolean;
  compact: boolean;
}) {
  const handlers = useMemoryFileHandlers(scope, file);
  const hasPersonalAgent = useHasPersonalAgent();
  return (
    <FileActionMenu
      item={memoryFileItem(scope, file, canWrite)}
      ctx={memoryHostContext({ inViewer: true, hasPersonalAgent })}
      handlers={handlers}
      trigger={
        <Button
          variant="ghost"
          size={compact ? "icon" : "icon-sm"}
          className={cn(compact && "size-11")}
          aria-label="File actions"
        >
          <Ellipsis />
        </Button>
      }
    />
  );
}

/** A file row's ⋯ menu: the shared menu, controlled by the tree (Shift+F10, right-click), with Open. */
function MemoryFileRowMenu({
  scope,
  file,
  trigger,
  open,
  onOpenChange,
}: {
  scope: MemoryScope;
  file: MemoryFileMeta;
  trigger: React.ReactElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const handlers = useMemoryFileHandlers(scope, file, () => router.push(memoryHref(scope.id, file.path)));
  const hasPersonalAgent = useHasPersonalAgent();
  return (
    <FileActionMenu
      item={memoryFileItem(scope, file)}
      ctx={memoryHostContext({ inViewer: false, hasPersonalAgent })}
      handlers={handlers}
      trigger={trigger}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}

/**
 * A tree row's ⋯ menu (writers of the row's scope only; UI-SPEC "Tree rows"): files get the shared file menu, scopes
 * and folders New file… and New folder… in that place. Not a tab stop (`tabIndex=-1`): keyboard users have Shift+F10,
 * F2, Delete and the file header's menu.
 */
export function MemoryRowMenu({
  node,
  scope,
  compact,
  open,
  onOpenChange,
}: {
  node: MemoryNode;
  scope: MemoryScope | undefined;
  compact: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const request = useMemoryActions((s) => s.open);
  if (!scope || !canWriteScope(scope)) return null;
  const folder = node.kind === "folder" && node.path ? `${node.path}/` : "";
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const trigger = (
    <Button
      variant="ghost"
      size="icon-xs"
      tabIndex={-1}
      className={cn(compact ? "size-11" : "size-6", "text-muted-foreground")}
      aria-label={`Actions for ${node.name}`}
      onClick={stop}
      onPointerDown={stop}
      onKeyDown={stop}
    >
      <Ellipsis />
    </Button>
  );
  if (node.kind === "file" && node.file) {
    return (
      <MemoryFileRowMenu
        scope={scope}
        file={node.file}
        trigger={trigger}
        open={open}
        onOpenChange={onOpenChange}
      />
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent align="end" data-testid="memory-row-menu">
        <DropdownMenuItem
          className={cn(compact && "min-h-11")}
          onClick={() => request({ kind: "new-file", scope, folder })}
        >
          <FilePlus />
          New file…
        </DropdownMenuItem>
        <DropdownMenuItem
          className={cn(compact && "min-h-11")}
          onClick={() => request({ kind: "new-folder", scope, folder })}
        >
          <FolderPlus />
          New folder…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** F2 and Delete on a focused file row (writers; never `MEMORY.md`). */
export function rowShortcut(node: MemoryNode, key: "F2" | "Delete", scope: MemoryScope | undefined): boolean {
  if (node.kind !== "file" || !node.file || !scope || !canWriteScope(scope) || isRootFile(node.file.path))
    return false;
  useMemoryActions
    .getState()
    .open(
      key === "F2"
        ? { kind: "rename", mode: "rename", scope, file: node.file }
        : { kind: "delete", scope, file: node.file },
    );
  return true;
}

// ---------------------------------------------------------------- the dialogs host

/** Runs the open request; after a change it opens the right file (UI-SPEC "File actions" and "Focus management"). */
export function MemoryActionDialogs() {
  const request = useMemoryActions((s) => s.request);
  const close = useMemoryActions((s) => s.close);
  const onOpenChange = (o: boolean) => {
    if (!o) close();
  };
  if (!request) return null;
  if (request.kind === "delete") return <DeleteDialog request={request} onOpenChange={onOpenChange} />;
  const key = request.kind === "rename" ? `rename:${request.mode}` : request.kind;
  return <PathDialog key={key} request={request} onOpenChange={onOpenChange} />;
}

function PersonPath({ onChoose }: { onChoose: (path: string) => void }) {
  const members = useMembers();
  if (!members.isSuccess || members.isFetching) return null;
  const active = members.data.members.filter((member) => member.status === "active");
  if (!active.length) return null;
  return (
    <label className="grid gap-2 text-sm">
      Person file
      <select
        className="h-10 max-w-full rounded-md border bg-background px-2 max-lg:h-11"
        value=""
        onChange={(event) => {
          if (event.target.value) onChoose(`people/${event.target.value}.md`);
        }}
      >
        <option value="">Choose a person (optional)</option>
        {active.map((member) => (
          <option key={member.userId} value={member.userId}>
            {member.displayName}
          </option>
        ))}
      </select>
    </label>
  );
}

const LIVE_DELAY = 400;

/** The requests the path dialog runs (New file, New folder, Rename and Move). */
export type MemoryPathRequest = Exclude<MemoryActionRequest, { kind: "delete" }>;

/** The path dialog's title: "Rename “{name}”", "Move “{name}”", or the create titles as before (D-43). */
export function pathDialogTitle(request: MemoryPathRequest): string {
  switch (request.kind) {
    case "new-file":
      return "New file";
    case "new-folder":
      return "New folder";
    case "rename":
      return `${request.mode === "move" ? "Move" : "Rename"} “${fileName(request.file.path)}”`;
  }
}

/**
 * The field's first-focus selection `[start, end]`: Rename selects the name's stem, Move the folder part (the caret at
 * 0 for a file at the scope's root), New file and New folder put the caret at the end.
 */
export function pathSelection(value: string, request: MemoryPathRequest): [number, number] {
  if (request.kind !== "rename") return [value.length, value.length];
  const slash = value.lastIndexOf("/") + 1;
  if (request.mode === "move") return [0, slash];
  return [slash, value.endsWith(".md") ? value.length - 3 : value.length];
}

function PathDialog({
  request,
  onOpenChange,
}: {
  request: MemoryPathRequest;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const reveal = useMemoryTreeState((s) => s.reveal);
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const files = useMemoryFiles(request.scope.id).data?.files ?? [];
  const createFile = useCreateMemoryFile();
  const rename = useRenameMemoryFile();
  const pending = createFile.isPending || rename.isPending;

  const initial = request.kind === "rename" ? request.file.path : request.folder;
  const [value, setValue] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  // The error shows after the first blur or 400 ms without typing (UI-SPEC "File actions").
  useEffect(() => {
    if (value === initial) return;
    const t = window.setTimeout(() => setTouched(true), LIVE_DELAY);
    return () => window.clearTimeout(t);
  }, [value, initial]);

  // Rename selects the stem, Move the folder part; New file and New folder put the caret at the end. Done once, on the
  // first focus (the dialog's initial focus): a selection set before the field has focus is lost when it receives it.
  const placed = useRef(false);
  const placeCaret = (el: HTMLInputElement) => {
    if (placed.current) return;
    placed.current = true;
    el.setSelectionRange(...pathSelection(el.value, request));
  };

  const folderResult = request.kind === "new-folder" ? folderIndexPath(value) : null;
  const pathResult = request.kind === "new-folder" ? null : parseMemoryPath(value);
  const target = folderResult?.ok ? folderResult.path : pathResult?.ok ? pathResult.path : null;
  const ownId = request.kind === "rename" ? request.file.id : null;
  const exists =
    !!target && files.some((f) => f.id !== ownId && memoryPathKey(f.path) === memoryPathKey(target));
  const parseError =
    folderResult && !folderResult.ok
      ? folderResult.reason
      : pathResult && !pathResult.ok
        ? pathResult.reason
        : null;
  const localError = parseError ? pathErrorText(parseError) : exists ? PATH_EXISTS : null;
  const error = serverError ?? (touched ? (localError ?? undefined) : undefined);

  const kind = request.kind === "rename" && target ? moveKind(request.file.path, target) : null;
  const title = pathDialogTitle(request);
  // The words follow the path typed (a new folder moves, the same folder renames); until it changes, the mode's word.
  const moving =
    kind === "move" || (kind !== "rename" && request.kind === "rename" && request.mode === "move");
  const submit =
    request.kind === "new-file"
      ? "Create"
      : request.kind === "new-folder"
        ? "Create folder"
        : moving
          ? "Move"
          : "Rename";
  const label = request.kind === "new-folder" ? "Folder" : "Path";
  const folderShown = folderResult?.ok
    ? folderResult.folder.slice(0, -1)
    : value.replace(/\/+$/u, "") || "folder";
  const hint =
    request.kind === "new-file"
      ? "Folders are created from the path. Names end in .md."
      : request.kind === "new-folder"
        ? `Creates ${folderShown}/INDEX.md so the folder isn't empty.`
        : undefined;

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!target || localError || pending || kind === "same") return;
    const scopeId = request.scope.id;
    const onError = (err: unknown) => {
      setServerError(isApiError(err) && err.code === "memory_path_exists" ? PATH_EXISTS : saveErrorText(err));
      inputRef.current?.focus();
    };
    if (request.kind === "rename") {
      const from = request.file.path;
      rename.mutate(
        { fileId: request.file.id, path: target, expectedVersion: request.file.version, from },
        {
          onSuccess: (file) => {
            onOpenChange(false);
            toast.success(kind === "move" ? `Moved to ${file.path}` : `Renamed to ${fileName(file.path)}`);
            reveal(memoryAncestorIds(scopeId, file.path));
            router.replace(memoryHref(scopeId, file.path));
          },
          onError,
        },
      );
      return;
    }
    const content =
      request.kind === "new-folder" && folderResult?.ok
        ? `# ${fileName(folderResult.folder.slice(0, -1))}\n`
        : newFileContent(target);
    createFile.mutate(
      { scopeId, path: target, content },
      {
        onSuccess: (file) => {
          onOpenChange(false);
          toast.success(`Created ${fileName(file.path)}`);
          reveal(memoryAncestorIds(scopeId, file.path));
          router.push(`${memoryHref(scopeId, file.path)}${request.kind === "new-file" ? "?tab=edit" : ""}`);
        },
        onError,
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent data-testid="memory-path-dialog" initialFocus={inputRef}>
        <form onSubmit={onSubmit} className="grid gap-5" noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {request.kind === "rename" ? (
              <DialogDescription>
                {request.scope.label} · {request.file.path}
              </DialogDescription>
            ) : (
              <DialogDescription>{request.scope.label}</DialogDescription>
            )}
          </DialogHeader>
          {request.kind === "new-file" && (
            <PersonPath
              onChoose={(path) => {
                setValue(path);
                setServerError(null);
                inputRef.current?.focus();
              }}
            />
          )}
          <FormField id={id} label={label} hint={hint} error={error}>
            <Input
              ref={inputRef}
              id={id}
              value={value}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!error}
              aria-describedby={describedBy(id, error, hint)}
              className="font-mono max-lg:h-11"
              onFocus={(e) => placeCaret(e.currentTarget)}
              onBlur={() => setTouched(true)}
              onChange={(e) => {
                setValue(e.target.value);
                setServerError(null);
              }}
            />
          </FormField>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="max-lg:h-11"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" className="max-lg:h-11" disabled={pending || kind === "same"}>
              {pending ? <Spinner /> : null}
              {submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  request,
  onOpenChange,
}: {
  request: Extract<MemoryActionRequest, { kind: "delete" }>;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const reveal = useMemoryTreeState((s) => s.reveal);
  const requestFocus = useMemoryTreeState((s) => s.requestFocus);
  const files = useMemoryFiles(request.scope.id).data?.files ?? [];
  const remove = useDeleteMemoryFile();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const { file, scope } = request;

  const confirm = () =>
    remove.mutate(
      { fileId: file.id, scopeId: scope.id, path: file.path, expectedVersion: file.version },
      {
        onSuccess: () => {
          onOpenChange(false);
          toast.success(`Deleted ${fileName(file.path)}`);
          // The parent folder's INDEX.md when it still exists, else the scope's MEMORY.md; focus the parent row.
          const folder = parentFolder(file.path);
          const index = `${folder}INDEX.md`;
          const next =
            folder && files.some((f) => f.id !== file.id && memoryPathKey(f.path) === memoryPathKey(index))
              ? index
              : MEMORY_ROOT_FILE;
          const remaining = folder && files.some((f) => f.id !== file.id && f.path.startsWith(folder));
          reveal(memoryAncestorIds(scope.id, next));
          requestFocus(remaining ? folderNodeId(scope.id, folder.slice(0, -1)) : scopeNodeId(scope.id));
          router.replace(memoryHref(scope.id, next));
        },
        onError: (err) => setError(saveErrorText(err)),
      },
    );

  return (
    <Dialog open onOpenChange={(o) => !remove.isPending && onOpenChange(o)}>
      <DialogContent data-testid="memory-delete-dialog" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle className="break-all">Delete {file.path}?</DialogTitle>
          <DialogDescription>
            Everyone with access to {scope.label} memory loses this file, bots included.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm"
          >
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className="max-lg:h-11"
            disabled={remove.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="destructive" className="max-lg:h-11" disabled={remove.isPending} onClick={confirm}>
            {remove.isPending ? <Spinner /> : <Trash2 />}
            Delete file
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
