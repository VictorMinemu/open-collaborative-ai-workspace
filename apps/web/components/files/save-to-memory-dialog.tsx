"use client";

import { parseMemoryPath } from "@ocw/contracts";
import { KeyRound } from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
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
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import {
  PATH_EXISTS,
  pathErrorText,
  SAVE_FAILED,
  saveErrorText,
  secretFindings,
  secretHeadline,
} from "@/lib/memory-edit";
import { FIELD, InlineError, LIVE_DELAY, OFFLINE, TOUCH } from "./dialog-shared";
import { FolderPicker } from "./folder-picker";
import { stemRange } from "./rename-file-dialog";

/**
 * Save a text file to memory (07.25-12, D-32, UI-SPEC § 11.7): into the viewer's Personal scope with this agent, in a
 * folder picked from that scope, as `{base}.md`. The runner (plan 22) ensures the scope (`EnsureMemoryScopeRequest
 * { kind: "personal", agentId }`), passes its folders and creates the file in `onSubmit`. The path is checked live with
 * memory's own grammar (`parseMemoryPath`) and words; memory's refusals come back as memory says them, a secret as the
 * red strip (memory refuses secrets, it never takes an acknowledgement). The success toast and Open are the runner's.
 */

/** The proposed memory name: the file's base with `.md` (memory files are Markdown). */
export function memoryFileName(name: string): string {
  const [, end] = stemRange(name);
  return `${name.slice(0, end)}.md`;
}

/** Memory's sentence for the target path `{folder}{name}`, or null when memory would take it. */
export function memoryTargetError(folder: string, name: string): string | null {
  if (name.trim().length === 0) return "Enter a name.";
  const parsed = parseMemoryPath(`${folder}${name}`);
  return parsed.ok ? null : pathErrorText(parsed.reason);
}

export type MemoryDialogError =
  | { kind: "secret"; headline: string; detail: string }
  | { kind: "text"; message: string };

const SECRET_DETAIL = "Secrets can't be stored in memory. Remove it first.";
const SAVE_TO_MEMORY_FAILED = "Couldn't save it to memory. Try again.";

/** How a refusal of the memory create route shows in the dialog. */
export function memoryDialogError(err: unknown): MemoryDialogError {
  const secret = secretFindings(err);
  if (secret) return { kind: "secret", headline: secretHeadline(secret.lines), detail: SECRET_DETAIL };
  if (isApiError(err)) {
    if (err.isNetwork) return { kind: "text", message: OFFLINE };
    if (err.code === "memory_path_exists") return { kind: "text", message: PATH_EXISTS };
    const text = saveErrorText(err);
    return { kind: "text", message: text === SAVE_FAILED ? SAVE_TO_MEMORY_FAILED : text };
  }
  if (err instanceof Error && err.message.trim().length > 0) return { kind: "text", message: err.message };
  return { kind: "text", message: SAVE_TO_MEMORY_FAILED };
}

export interface SaveToMemoryDialogProps {
  open: boolean;
  /** The file's name (`notes.txt`). */
  name: string;
  /** The Personal scope's folders (paths ending in `/`). */
  folders: readonly string[];
  /** Creates `{folder}{name}` in the Personal scope; a rejection goes through `memoryDialogError`. */
  onSubmit: (target: { folder: string; name: string }) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}

export function SaveToMemoryDialog(props: SaveToMemoryDialogProps) {
  if (!props.open) return null;
  return <SaveToMemoryForm key={props.name} {...props} />;
}

const BLOCKING =
  "border-red-200 bg-red-50 text-red-800 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300";
const HINT = "Memory files are Markdown. The text is saved as is.";

function SaveToMemoryForm({ name, folders, onSubmit, onOpenChange, returnFocus }: SaveToMemoryDialogProps) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const initial = memoryFileName(name);
  const [folder, setFolder] = useState("");
  const [value, setValue] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<MemoryDialogError | null>(null);
  // A path refusal (taken, invalid) belongs to the Name field; the rest (scope full, too large) to the dialog.
  const [refusalOnField, setRefusalOnField] = useState(false);

  useEffect(() => {
    if (value === initial) return;
    const t = window.setTimeout(() => setTouched(true), LIVE_DELAY);
    return () => window.clearTimeout(t);
  }, [value, initial]);

  const placed = useRef(false);
  const placeCaret = (el: HTMLInputElement) => {
    if (placed.current) return;
    placed.current = true;
    const end = el.value.endsWith(".md") ? el.value.length - 3 : el.value.length;
    el.setSelectionRange(0, end);
  };

  const localError = memoryTargetError(folder, value);
  const fieldError =
    refusal?.kind === "text" && refusalOnField
      ? refusal.message
      : touched && localError
        ? localError
        : undefined;
  const dialogError = refusal?.kind === "text" && !refusalOnField ? refusal.message : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (pending || localError) return;
    setPending(true);
    setRefusal(null);
    onSubmit({ folder, name: value }).then(
      () => {
        setPending(false);
        onOpenChange(false);
      },
      (err: unknown) => {
        setPending(false);
        setRefusal(memoryDialogError(err));
        setRefusalOnField(
          isApiError(err) && (err.code === "memory_path_exists" || err.code === "memory_path_invalid"),
        );
        inputRef.current?.focus();
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent data-testid="file-memory-dialog" initialFocus={inputRef} finalFocus={returnFocus}>
        <form onSubmit={submit} className="grid gap-5" noValidate>
          <DialogHeader>
            <DialogTitle>Save to memory</DialogTitle>
            <DialogDescription className="text-[13px]">
              Saved in your personal memory. Only you can see this. Admins can't.
            </DialogDescription>
          </DialogHeader>
          <FolderPicker
            rootLabel="Personal"
            folders={folders}
            selected={folder}
            onSelect={(f) => {
              setFolder(f);
              setRefusal(null);
            }}
          />
          <FormField id={id} label="Name" hint={HINT} error={fieldError}>
            <Input
              ref={inputRef}
              id={id}
              value={value}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!fieldError}
              aria-describedby={describedBy(id, fieldError, HINT)}
              className={FIELD}
              onFocus={(e) => placeCaret(e.currentTarget)}
              onBlur={() => setTouched(true)}
              onChange={(e) => {
                setValue(e.target.value);
                setRefusal(null);
              }}
            />
          </FormField>
          {refusal?.kind === "secret" ? (
            <div
              role="alert"
              data-testid="file-memory-secret"
              className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm ${BLOCKING}`}
            >
              <KeyRound aria-hidden className="mt-0.5 size-4 shrink-0" />
              <div className="grid min-w-0 gap-1">
                <p className="font-semibold">{refusal.headline}</p>
                <p className="text-xs">{refusal.detail}</p>
              </div>
            </div>
          ) : null}
          <InlineError message={dialogError} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={TOUCH}
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" className={TOUCH} disabled={pending}>
              {pending ? <Spinner /> : null}
              Save to memory
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
