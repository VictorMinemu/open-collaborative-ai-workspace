"use client";

import { type KeyImportPreview, type KeyImportResult, KEY_IMPORT_LIMITS as limits } from "@ocw/contracts";
import { FileUp } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { dateTimeText } from "@/lib/clock";
import { ActiveKeyImport } from "@/lib/key-import";
import { reviewImport } from "./import-confirm";
import { type PrivateChange, PrivateConfirmation } from "./private-confirmation";

const reasons = {
  unsupported: "Unsupported entry",
  origin: "Needs one exact HTTPS site",
  factor: "Contains a second factor",
  incomplete: "Missing or invalid login fields",
};
const touch = "max-md:h-auto max-md:min-h-11 max-md:whitespace-normal max-md:py-2";

export function ImportInstructions() {
  return (
    <div className="grid gap-3 text-sm">
      <p className="rounded-lg border bg-muted/40 p-3">
        Exports may contain unencrypted passwords. Choose one file from a device you trust.
      </p>
      <p>
        Choose an unencrypted personal Bitwarden JSON export. Only logins for one exact HTTPS origin are
        supported. Entries with extra fields or a second factor are skipped.
      </p>
      <p className="text-muted-foreground">
        Up to 2 MiB, {limits.records} entries and {limits.selected} selections. The preview expires in five
        minutes.
      </p>
      <details className="text-muted-foreground">
        <summary className="cursor-pointer py-2">File limits</summary>
        <p>
          Up to 24 levels, 64 fields per entry and 8 KiB per string. Decoded text is limited to 2 MiB. A
          preview can be up to 128 KiB and the selected logins up to 1 MiB.
        </p>
      </details>
    </div>
  );
}

export function ImportRows({
  preview,
  selected,
  onChange,
}: {
  preview: KeyImportPreview;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const eligible = preview.rows.filter((row) => "id" in row).length;
  return (
    <div className="grid min-w-0 shrink-0 gap-2">
      <p role="status" className="text-muted-foreground text-sm">
        {selected.length} of {eligible} eligible {eligible === 1 ? "entry" : "entries"} selected
        {eligible > limits.selected ? <> · Limit {limits.selected}</> : null}
      </p>
      <ul
        className="max-h-[44dvh] min-h-11 min-w-0 divide-y overflow-y-auto overscroll-contain rounded-lg border"
        data-testid="import-entries"
      >
        {preview.rows.map((row) => {
          const checked = "id" in row && selected.includes(row.id);
          return (
            <li key={row.ordinal} className="min-w-0 text-sm">
              {"id" in row ? (
                <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 has-disabled:cursor-default">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0"
                    checked={checked}
                    disabled={!checked && selected.length >= limits.selected}
                    onChange={() =>
                      onChange(checked ? selected.filter((id) => id !== row.id) : [...selected, row.id])
                    }
                  />
                  <span className="min-w-0 break-all">
                    {row.ordinal}. {row.origin}
                  </span>
                </label>
              ) : (
                <p className="px-3 py-3 text-muted-foreground">
                  {row.ordinal}. Skipped · {reasons[row.reason]}
                </p>
              )}
            </li>
          );
        })}
        {preview.rows.length === 0 ? <li className="p-3 text-sm">No entries found.</li> : null}
      </ul>
    </div>
  );
}

export function KeyImportDialog({ refresh }: { refresh: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [change, setChange] = useState<PrivateChange | null>(null);
  const [preview, setPreview] = useState<KeyImportPreview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const active = useRef<ActiveKeyImport | null>(null);
  const abandon = useCallback(() => {
    const current = active.current;
    active.current = null;
    current?.cancel();
    if (file.current) file.current.value = "";
  }, []);
  const reset = useCallback(
    (failure = false) => {
      abandon();
      setChange(null);
      setPreview(null);
      setSelected([]);
      setChecking(false);
      setOpen(failure);
      setFailed(failure);
    },
    [abandon],
  );
  useEffect(() => abandon, [abandon]);
  useEffect(() => {
    if (!open) return;
    const close = () => reset();
    const hide = () => {
      if (document.hidden && active.current) close();
    };
    window.addEventListener("pagehide", close);
    document.addEventListener("visibilitychange", hide);
    const timer = preview
      ? window.setTimeout(() => reset(true), Math.max(0, Date.parse(preview.expiresAt) - Date.now()))
      : undefined;
    return () => {
      window.removeEventListener("pagehide", close);
      document.removeEventListener("visibilitychange", hide);
      window.clearTimeout(timer);
    };
  }, [open, preview, reset]);

  async function choose(input: HTMLInputElement) {
    const source = input.files?.[0];
    input.value = "";
    if (!source || active.current) return;
    const job = new ActiveKeyImport();
    active.current = job;
    setChecking(true);
    setFailed(false);
    try {
      const result = await job.preview(source);
      if (active.current === job) {
        setPreview(result);
        setChecking(false);
      }
    } catch {
      if (active.current === job) reset(true);
    }
  }
  async function review() {
    const job = active.current;
    if (!job || checking || !selected.length) return;
    setChecking(true);
    const done = (result: KeyImportResult) => {
      if (active.current !== job) return;
      reset();
      toast.success(`Personal sign-ins · ${result.created} created, ${result.skipped} skipped`);
      void refresh();
    };
    const error = () => {
      if (active.current === job) reset(true);
    };
    try {
      const pending = await reviewImport(job, selected, done, error);
      if (active.current === job) setChange(pending);
    } catch {
      error();
    }
  }
  return (
    <>
      <Button variant="outline" className={touch} onClick={() => setOpen(true)}>
        <FileUp aria-hidden />
        Import from Bitwarden
      </Button>
      {change ? (
        <PrivateConfirmation
          change={change}
          onClose={() => {
            if (active.current) reset();
          }}
        />
      ) : (
        <Dialog
          open={open}
          onOpenChange={(show) => {
            if (!show) reset();
          }}
        >
          <DialogContent className="max-h-[90dvh] min-w-0 overflow-y-auto" data-testid="key-import-dialog">
            <DialogHeader>
              <DialogTitle>{preview ? "Choose entries" : "Import from Bitwarden"}</DialogTitle>
              <DialogDescription>
                {preview
                  ? `Only selected entries will be saved as Personal sign-ins. They expire ${dateTimeText(new Date(preview.profileExpiresAt))}. Agents receive no automatic access.`
                  : "Review the entries before saving them in Keychain."}
              </DialogDescription>
            </DialogHeader>
            {preview ? (
              <ImportRows
                preview={preview}
                selected={selected}
                onChange={(ids) => {
                  if (!checking) setSelected(ids);
                }}
              />
            ) : checking ? (
              <p role="status">Checking file</p>
            ) : (
              <ImportInstructions />
            )}
            {failed ? (
              <p role="alert" className="text-destructive text-sm">
                This import could not be confirmed. Check your saved sign-ins and choose a supported file
                again.
              </p>
            ) : null}
            <input
              ref={file}
              hidden
              type="file"
              accept=".json,application/json"
              aria-label="Bitwarden JSON export"
              onChange={(e) => void choose(e.currentTarget)}
            />
            <DialogFooter className="shrink-0 max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-background max-sm:py-1 max-sm:[&>button]:min-h-11">
              <Button className={touch} variant="outline" onClick={() => reset()}>
                Cancel
              </Button>
              {preview ? (
                <Button
                  className={touch}
                  disabled={!selected.length || checking}
                  onClick={() => void review()}
                >
                  Import selected entries
                </Button>
              ) : (
                <Button className={touch} disabled={checking} onClick={() => file.current?.click()}>
                  {failed ? "Choose file again" : "Choose file"}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
