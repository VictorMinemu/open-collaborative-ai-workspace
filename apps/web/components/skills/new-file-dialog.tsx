"use client";

import { isExecutableMagic, isSkillPath, STORE_SKILL_LIMITS } from "@ocw/contracts";
import { FilePlus, Upload } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { formatBytes } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { TOUCH } from "./save-version-dialog";

/**
 * 07.27 (D-02, D-13, D-49, D-59; UI-SPEC § 2.4): New file and Upload file in the Files toolbar (plan 33 passes both
 * into `FilesTab`'s `toolbarActions`). Both check what the server will check again, with the closed § 2.4 sentences:
 * a new path is relative, at most 4 folders deep, new (ignoring case) and within 100 files; an upload is no program
 * (ELF, Mach-O or PE on its first bytes, `isExecutableMagic`), at most 256 KB for text and 1 MB for anything else, and
 * keeps the skill within 5 MB. Nothing here calls the API: `onCreate` / `onUpload` get the checked path or file.
 */

const RELATIVE = "Use a relative path without “..”.";
const TOO_DEEP = "Up to 4 folders deep.";
const EXISTS = "A file with this path already exists.";
const FULL = "This skill already has 100 files.";
/** Discretion (no UI-SPEC sentence): a segment outside the store's SkillPath rule (D-49). */
const BAD_NAME = "Names can use letters, numbers, dots, dashes and underscores.";

/** Text and code files the store keeps as text (the editor opens them); anything else is a binary asset. */
const TEXT_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "text",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rb",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "sql",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "r",
  "lua",
  "pl",
  "svg",
]);

/** The path as typed, without a leading `./` and surrounding spaces. */
export function normalizeNewPath(path: string): string {
  const trimmed = path.trim();
  return trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
}

/**
 * The § 2.4 refusal for a new file's path, or null when it may be created. `existing` are the working copy's paths
 * (compared ignoring case, as the store does); `count` is how many files the working copy has.
 */
export function validateNewPath(path: string, existing: readonly string[], count: number): string | null {
  const p = normalizeNewPath(path);
  if (p === "" || p.startsWith("/") || p.includes("\\") || /^[a-z][a-z0-9+.-]*:/iu.test(p)) return RELATIVE;
  const segments = p.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return RELATIVE;
  if (segments.length > STORE_SKILL_LIMITS.depth + 1) return TOO_DEEP;
  if (!isSkillPath(p)) return BAD_NAME;
  const lower = p.toLowerCase();
  if (existing.some((e) => e.toLowerCase() === lower)) return EXISTS;
  if (count >= STORE_SKILL_LIMITS.files) return FULL;
  return null;
}

/** True for a file the store keeps as text (by MIME type or extension). */
export function isTextUpload(file: { name: string; type?: string }): boolean {
  if (file.type?.startsWith("text/")) return true;
  const dot = file.name.lastIndexOf(".");
  return dot > 0 && TEXT_EXTENSIONS.has(file.name.slice(dot + 1).toLowerCase());
}

/**
 * The § 2.4 refusal for an upload, or null: a program by its first bytes, a file over its limit (256 KB text, 1 MB
 * otherwise), or a skill that would pass 5 MB with it (`totalBytes` = the working copy's size now).
 */
export function uploadRefusal(
  file: { name: string; size: number; type?: string; head: Uint8Array },
  totalBytes: number,
): string | null {
  if (isExecutableMagic(file.head)) return "Programs can't be added to a skill.";
  const limit = isTextUpload(file) ? STORE_SKILL_LIMITS.textBytes : STORE_SKILL_LIMITS.binaryBytes;
  if (file.size > limit)
    return `This file is ${formatBytes(file.size)}. Files can be up to ${formatBytes(limit)}.`;
  if (totalBytes + file.size > STORE_SKILL_LIMITS.versionBytes) return "This skill would be over 5 MB.";
  return null;
}

/** Bytes read to recognise a program header. */
const HEAD_BYTES = 16;

/** Reads the file's first bytes and answers `uploadRefusal`. */
export async function checkUpload(file: File, totalBytes: number): Promise<string | null> {
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  return uploadRefusal({ name: file.name, size: file.size, type: file.type, head }, totalBytes);
}

export interface NewFileDialogProps {
  open: boolean;
  existingPaths: readonly string[];
  fileCount: number;
  /** Tests and a reopened dialog start with this path. */
  initialPath?: string;
  onCreate: (path: string) => void;
  onOpenChange: (open: boolean) => void;
}

/** The New file button (`skill-new-file`) and its dialog (`skill-new-file-dialog`). */
export function NewFileDialog({
  open,
  existingPaths,
  fileCount,
  initialPath = "",
  onCreate,
  onOpenChange,
}: NewFileDialogProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const fieldId = `skill-new-file-path-${uid}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState(initialPath);
  const [tried, setTried] = useState(false);
  const error = validateNewPath(path, existingPaths, fileCount);
  const shown = tried && error ? error : undefined;

  const close = () => {
    setPath("");
    setTried(false);
    onOpenChange(false);
  };
  const create = () => {
    setTried(true);
    if (error) return;
    onCreate(normalizeNewPath(path));
    setPath("");
    setTried(false);
  };

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="skill-new-file"
        className={TOUCH}
        onClick={() => onOpenChange(true)}
      >
        <FilePlus aria-hidden />
        New file
      </Button>
      <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
        <DialogContent data-testid="skill-new-file-dialog" initialFocus={inputRef}>
          <DialogHeader>
            <DialogTitle>New file</DialogTitle>
            <DialogDescription className="sr-only">
              Creates an empty file in your working copy.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              create();
            }}
          >
            <FormField
              id={fieldId}
              label="Path"
              hint="Up to 4 folders deep. Text files only; upload images and other assets."
              error={shown}
            >
              <Input
                ref={inputRef}
                id={fieldId}
                data-testid="skill-new-file-path"
                value={path}
                placeholder="references/pricing.md"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!!shown}
                aria-describedby={describedBy(fieldId, shown, "hint")}
                className={cn(TOUCH, "font-mono max-lg:text-base")}
                onChange={(e) => setPath(e.currentTarget.value)}
              />
            </FormField>
            <DialogFooter>
              <Button type="button" variant="outline" className={TOUCH} onClick={close}>
                Cancel
              </Button>
              <Button
                type="button"
                data-testid="skill-new-file-create"
                className={TOUCH}
                disabled={normalizeNewPath(path) === ""}
                onClick={create}
              >
                Create file
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Upload file (`skill-upload-file`): a file input into the current folder. The chosen file is checked on its first
 * bytes and size before `onUpload`; a refusal is a toast with its § 2.4 sentence and nothing is sent.
 */
export function UploadFileButton({
  folder,
  totalBytes,
  onUpload,
}: {
  /** The folder the file lands in ("" = the skill's root). */
  folder: string;
  totalBytes: number;
  onUpload: (file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const input = e.currentTarget;
          const file = input.files?.[0];
          input.value = "";
          if (!file) return;
          void checkUpload(file, totalBytes).then((refusal) => {
            if (refusal) toast.error(refusal);
            else onUpload(file);
          });
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="skill-upload-file"
        data-folder={folder}
        className={TOUCH}
        onClick={() => inputRef.current?.click()}
      >
        <Upload aria-hidden />
        Upload file
      </Button>
    </>
  );
}
