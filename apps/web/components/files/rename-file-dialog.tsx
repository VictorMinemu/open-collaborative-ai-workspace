"use client";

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
import { FIELD, LIVE_DELAY, rejectionText, TOUCH } from "./dialog-shared";

/**
 * Rename a file (07.25-12, D-22, UI-SPEC § 11.5): one dialog for every root. The runner (plan 22) passes the root's
 * rule set as `validate` (memory its path errors, the other roots `fileNameError` over the folder's names) and does the
 * rename in `onSubmit`; a rejection shows inline and the dialog stays open. The field opens with the name's stem
 * selected (never the extension), its error shows after the first blur or 400 ms without typing, and Enter submits.
 */

const MAX_NAME = 255;

/** The default name rules (Saved, sandbox, a new folder in the picker); `existing` = the names already in the folder. */
export function fileNameError(name: string, existing: readonly string[]): string | null {
  if (name.trim().length === 0) return "Enter a name.";
  if (name.includes("/") || name.includes("\\")) return "Names can't contain / or \\.";
  if ([...name].length > MAX_NAME) return "Names can be up to 255 characters.";
  const key = name.normalize("NFC");
  if (existing.some((n) => n.normalize("NFC") === key)) return "A file with this name is already here.";
  return null;
}

/** The part of a name to select for a rename: before the last dot, or the whole name (`.env`, `Makefile`). */
export function stemRange(name: string): [number, number] {
  const dot = name.lastIndexOf(".");
  return [0, dot > 0 ? dot : name.length];
}

export interface RenameFileDialogProps {
  open: boolean;
  /** The current name. */
  name: string;
  /** The root's rules: the sentence for a name it refuses, or null. */
  validate: (name: string) => string | null;
  /** Renames; a rejection's sentence shows inline (see `rejectionText`). Resolving closes the dialog. */
  onSubmit: (name: string) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  /** Where focus goes when the dialog closes (the row or the menu's trigger). */
  returnFocus?: RefObject<HTMLElement | null>;
  /** "Propose" in a memory scope where the viewer only proposes (UI-SPEC § 11.3). */
  submitLabel?: string;
}

export function RenameFileDialog(props: RenameFileDialogProps) {
  if (!props.open) return null;
  // Keyed on the name: reopening for another file starts fresh.
  return <RenameForm key={props.name} {...props} />;
}

function RenameForm({
  name,
  validate,
  onSubmit,
  onOpenChange,
  returnFocus,
  submitLabel = "Rename",
}: RenameFileDialogProps) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(name);
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (value === name) return;
    const t = window.setTimeout(() => setTouched(true), LIVE_DELAY);
    return () => window.clearTimeout(t);
  }, [value, name]);

  // The stem is selected once, on the first focus (the dialog's initial focus): a selection set before the field has
  // focus is lost when it receives it.
  const placed = useRef(false);
  const placeCaret = (el: HTMLInputElement) => {
    if (placed.current) return;
    placed.current = true;
    const [start, end] = stemRange(el.value);
    el.setSelectionRange(start, end);
  };

  const unchanged = value === name;
  const localError = unchanged ? null : validate(value);
  const shownLocalError = touched && localError ? localError : undefined;
  const error = serverError ?? shownLocalError;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (pending || unchanged || localError) return;
    setPending(true);
    onSubmit(value).then(
      () => {
        setPending(false);
        onOpenChange(false);
      },
      (err: unknown) => {
        setPending(false);
        setServerError(rejectionText(err, "Couldn't rename it. Try again."));
        inputRef.current?.focus();
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent data-testid="file-rename-dialog" initialFocus={inputRef} finalFocus={returnFocus}>
        <form onSubmit={submit} className="grid gap-5" noValidate>
          <DialogHeader>
            <DialogTitle className="break-all">Rename “{name}”</DialogTitle>
            <DialogDescription className="sr-only">Enter a new name for this file.</DialogDescription>
          </DialogHeader>
          <FormField id={id} label="Name" error={error}>
            <Input
              ref={inputRef}
              id={id}
              value={value}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!error}
              aria-describedby={describedBy(id, error)}
              className={FIELD}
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
              className={TOUCH}
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            {/* Off while the name is unchanged or its live error shows (a server error leaves Try again possible). */}
            <Button type="submit" className={TOUCH} disabled={pending || unchanged || !!shownLocalError}>
              {pending ? <Spinner /> : null}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
