"use client";

import { Plus } from "lucide-react";
import { type FormEvent, type RefObject, useId, useReducer, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { FIELD, InlineError, rejectionText, TOUCH } from "./dialog-shared";
import { FolderPicker } from "./folder-picker";
import { fileNameError } from "./rename-file-dialog";

/**
 * Move a file (07.25-12, D-38, UI-SPEC § 11.6): a folder of the file's own root, picked in `FolderPicker`. New folder
 * adds a child of the selection to the picker only (it exists once the file moves in), named by the rename rules. Move
 * here is off while the selection is the current folder. The runner (plan 22) moves in `onSubmit(folder)`; a rejection
 * shows inline ("A file with this name is already in {folder}." or "Couldn't move it. Try again.").
 */

export interface MoveState {
  /** The picked folder ("" = the root). */
  selected: string;
  /** Folders made in the picker, not on the server yet. */
  extra: string[];
  /** The New folder field is open. */
  adding?: boolean;
  draft?: string;
  nameError?: string | null;
}

export type MoveAction =
  | { type: "select"; folder: string }
  | { type: "start-add" }
  | { type: "cancel-add" }
  | { type: "draft"; value: string }
  /** `siblings`: the folder names already under `parent` (a known one is selected, never added twice). */
  | { type: "add"; parent: string; name: string; siblings?: readonly string[] };

export function moveReducer(state: MoveState, action: MoveAction): MoveState {
  switch (action.type) {
    case "select":
      return { ...state, selected: action.folder };
    case "start-add":
      return { ...state, adding: true, draft: "", nameError: null };
    case "cancel-add":
      return { ...state, adding: false, draft: "", nameError: null };
    case "draft":
      return { ...state, draft: action.value, nameError: null };
    case "add": {
      const name = action.name.trim();
      const error = fileNameError(name, []);
      if (error) return { ...state, nameError: error };
      const folder = `${action.parent}${name}/`;
      const known = state.extra.includes(folder) || (action.siblings ?? []).includes(name);
      return {
        ...state,
        selected: folder,
        extra: known ? state.extra : [...state.extra, folder],
        adding: false,
        draft: "",
        nameError: null,
      };
    }
  }
}

/** The folder Move here sends, or null while it is off (the selection is the current folder). */
export function moveSubmission(state: MoveState, current: string): string | null {
  return state.selected === current ? null : state.selected;
}

/** The names of the folders directly under `parent`. */
function childNames(folders: readonly string[], parent: string): string[] {
  return folders.flatMap((f) => {
    if (!f.startsWith(parent) || f === parent) return [];
    const rest = f.slice(parent.length).replace(/\/$/u, "");
    return rest.includes("/") ? [] : [rest];
  });
}

export interface MoveFileDialogProps {
  open: boolean;
  name: string;
  /** The root's name in the picker and the intro ("Saved", "Personal", "Sandbox (/workspace)"). */
  rootLabel: string;
  /** The root's folders (paths ending in `/`). */
  folders: readonly string[];
  /** The file's folder now ("" = the root). */
  current: string;
  onSubmit: (folder: string) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  /** A lazy root (the sandbox) loads a folder's children when it opens. */
  onExpand?: (folder: string) => void;
  returnFocus?: RefObject<HTMLElement | null>;
  /** "Propose" in a memory scope where the viewer only proposes. */
  submitLabel?: string;
}

export function MoveFileDialog(props: MoveFileDialogProps) {
  if (!props.open) return null;
  return <MoveForm key={`${props.name}\u0000${props.current}`} {...props} />;
}

function MoveForm({
  name,
  rootLabel,
  folders,
  current,
  onSubmit,
  onOpenChange,
  onExpand,
  returnFocus,
  submitLabel = "Move here",
}: MoveFileDialogProps) {
  const id = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const [state, dispatch] = useReducer(moveReducer, { selected: current, extra: [] });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const all = [...folders, ...state.extra];
  const target = moveSubmission(state, current);

  const add = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dispatch({
      type: "add",
      parent: state.selected,
      name: state.draft ?? "",
      siblings: childNames(all, state.selected),
    });
  };

  const submit = () => {
    if (pending || target === null) return;
    setPending(true);
    setError(null);
    onSubmit(target).then(
      () => {
        setPending(false);
        onOpenChange(false);
      },
      (err: unknown) => {
        setPending(false);
        setError(rejectionText(err, "Couldn't move it. Try again."));
      },
    );
  };

  const fieldId = `${id}-folder`;
  const nameError = state.nameError ?? undefined;

  return (
    <Dialog open onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent
        data-testid="file-move-dialog"
        // The picker's tab stop (the current folder's row) takes focus, so the arrows work at once.
        initialFocus={() =>
          pickerRef.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ?? true
        }
        finalFocus={returnFocus}
      >
        <DialogHeader>
          <DialogTitle className="break-all">Move “{name}”</DialogTitle>
          <DialogDescription className="text-[13px]">Pick a folder in {rootLabel}.</DialogDescription>
        </DialogHeader>
        <div ref={pickerRef} className="grid gap-2">
          <FolderPicker
            rootLabel={rootLabel}
            folders={all}
            selected={state.selected}
            current={current}
            onSelect={(folder) => {
              dispatch({ type: "select", folder });
              setError(null);
            }}
            onExpand={onExpand}
          />
          {state.adding ? (
            <form onSubmit={add} className="grid gap-2" noValidate>
              <label htmlFor={fieldId} className="sr-only">
                Folder name
              </label>
              <div className="flex gap-2">
                <Input
                  id={fieldId}
                  autoFocus
                  placeholder="Folder name"
                  value={state.draft ?? ""}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={!!nameError}
                  aria-describedby={describedBy(fieldId, nameError)}
                  className={FIELD}
                  onChange={(e) => dispatch({ type: "draft", value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      dispatch({ type: "cancel-add" });
                    }
                  }}
                />
                <Button type="submit" variant="outline" className={TOUCH}>
                  Add
                </Button>
              </div>
              {nameError ? (
                <p id={`${fieldId}-error`} role="alert" className="text-[13px] text-destructive">
                  {nameError}
                </p>
              ) : null}
            </form>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={`justify-self-start ${TOUCH}`}
              onClick={() => dispatch({ type: "start-add" })}
            >
              <Plus />
              New folder
            </Button>
          )}
        </div>
        <InlineError message={error} />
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
          <Button type="button" className={TOUCH} disabled={pending || target === null} onClick={submit}>
            {pending ? <Spinner /> : null}
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
