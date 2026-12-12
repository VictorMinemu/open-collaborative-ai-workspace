"use client";

import { IMPORT_LIMITS, type ImportRefusalCode, type ImportSource } from "@ocw/contracts";
import { CircleX, Upload } from "lucide-react";
import { type DragEvent, type Ref, useId, useRef, useState } from "react";
import { formatBytes, middleEllipsis } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
  type ClientRefusal,
  IMPORT_FILE_ACCEPT,
  IMPORT_SENTENCES,
  pasteMeter,
  type RefusalContext,
  refusalSentence,
} from "@/lib/import-model";
import { cn } from "@/lib/utils";

/** The first file of a drop or a pick (one file at a time, § 4.5). */
function firstFile(list: FileList | null | undefined): File | null {
  return list && list.length > 0 ? (list[0] ?? null) : null;
}

/**
 * The dropzone (UI-SPEC § 4.5): Choose file is the keyboard path (Enter/Space open the hidden input), dropping is an
 * extra (no drag on phones: "Choose the ZIP from your files"). The hint's limit is the server's (`maxBytes`); null means
 * this server has no object storage, so uploads are off and only a paste works. Choosing a file hands it to the page at
 * once, which checks it (`checkImportFile`) before any create or PUT.
 */
export function ImportDropzone({
  maxBytes,
  disabled = false,
  onFile,
  accept,
  hint,
}: {
  /** The server's limit; null: no storage (uploads off); undefined: not known yet (the default limit is shown). */
  maxBytes: number | null | undefined;
  disabled?: boolean;
  onFile: (file: File) => void;
  /** The file types the picker offers (07.27 skills: ".zip"); the assistant import's four types by default. */
  accept?: string;
  /** The line under Choose file (07.27 skills: "ZIP · up to 20 MB · up to 50 skills"); the assistant import's by default. */
  hint?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const off = maxBytes === null;
  const inert = off || disabled;
  const limit = formatBytes(maxBytes ?? IMPORT_LIMITS.defaultMaxBytes);

  const depth = useRef(0);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    depth.current = 0;
    setOver(false);
    if (inert) return;
    const file = firstFile(e.dataTransfer?.files);
    if (file) onFile(file);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target; Choose file is the keyboard path
    <div
      data-testid="import-dropzone"
      data-state={off ? "off" : over ? "over" : "idle"}
      onDragEnter={(e) => {
        if (inert) return;
        e.preventDefault();
        depth.current += 1;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (inert) return;
        e.preventDefault();
      }}
      onDragLeave={() => {
        // Leaving a child fires too: only the last leave ends the hover.
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={onDrop}
      className={cn(
        "grid min-h-40 place-items-center gap-2 rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors",
        over && "border-primary bg-brand-soft/40",
        off && "bg-muted/30",
      )}
    >
      <Upload aria-hidden className="size-5 text-muted-foreground" />
      {off ? (
        <p className="max-w-sm text-[13px] text-muted-foreground">{IMPORT_SENTENCES.uploadsOff}</p>
      ) : (
        <>
          <p className="flex flex-wrap items-center justify-center gap-2 text-sm max-sm:w-full">
            {over ? (
              <span>{IMPORT_SENTENCES.dropActive}</span>
            ) : (
              <>
                <span className="max-sm:hidden">{IMPORT_SENTENCES.dropWords}</span>
                <span className="sm:hidden">{IMPORT_SENTENCES.dropPhone}</span>
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={inert}
              className="max-lg:h-11 max-sm:w-full"
              onClick={() => inputRef.current?.click()}
            >
              {IMPORT_SENTENCES.chooseFile}
            </Button>
          </p>
          <p className="text-[12px] text-muted-foreground">{hint ?? IMPORT_SENTENCES.dropHint(limit)}</p>
        </>
      )}
      <input
        ref={inputRef}
        type="file"
        accept={accept ?? IMPORT_FILE_ACCEPT}
        data-testid="import-file"
        disabled={inert}
        tabIndex={-1}
        aria-hidden
        className="sr-only"
        onChange={(e) => {
          const file = firstFile(e.currentTarget.files);
          // The same file can be chosen again after a refusal.
          e.currentTarget.value = "";
          if (file) onFile(file);
        }}
      />
    </div>
  );
}

/**
 * The pasted answer (UI-SPEC § 4.5): "{n} KB of 256 KB" from 200 KB (amber from 240 KB); Preview is disabled while the
 * field is empty or over the limit. A `.md` / `.txt` dropped on the field is read like a paste (`onFile`).
 */
export function PasteAnswer({
  value,
  onChange,
  onPreview,
  onFile,
  pending = false,
  textareaRef,
}: {
  value: string;
  onChange: (text: string) => void;
  onPreview: () => void;
  onFile?: (file: File) => void;
  pending?: boolean;
  textareaRef?: Ref<HTMLTextAreaElement>;
}) {
  const id = `import-paste-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const meter = pasteMeter(value);
  const empty = value.trim().length === 0;
  const hint = meter.show ? IMPORT_SENTENCES.pasteMeter(meter.kb) : undefined;
  return (
    <div data-testid="import-paste" className="grid gap-3">
      <FormField
        id={id}
        label={IMPORT_SENTENCES.pasteLabel}
        hint={
          hint ? (
            <span
              className={cn("tabular-nums", meter.warn && "text-amber-700 dark:text-amber-400")}
              data-testid="import-paste-meter"
            >
              {hint}
            </span>
          ) : undefined
        }
      >
        <Textarea
          id={id}
          ref={textareaRef}
          rows={8}
          value={value}
          placeholder={IMPORT_SENTENCES.pastePlaceholder}
          aria-describedby={describedBy(id, undefined, hint)}
          aria-invalid={meter.over || undefined}
          disabled={pending}
          onChange={(e) => onChange(e.target.value)}
          onDrop={(e) => {
            const file = firstFile(e.dataTransfer?.files);
            if (!file || !onFile) return;
            e.preventDefault();
            onFile(file);
          }}
          className="field-sizing-content max-h-96 max-lg:text-base"
        />
      </FormField>
      <div>
        <Button
          type="button"
          data-testid="import-paste-preview"
          disabled={empty || meter.over || pending}
          className="max-lg:h-11 max-sm:w-full"
          onClick={onPreview}
        >
          {pending ? <Spinner /> : null}
          {IMPORT_SENTENCES.pastePreview}
        </Button>
      </div>
    </div>
  );
}

/** What this tab knows about an upload it is running (a reload knows only the import's status). */
export interface UploadState {
  name: string;
  size: number;
  fraction: number;
}

/**
 * Uploading and reading (UI-SPEC § 4.6), in place of step 2, polite: the file's name, a progress bar and Cancel while
 * the bytes go up; then "Reading your {source} export…" and that the person may leave (it keeps going).
 */
export function ImportProgress({
  phase,
  source,
  upload,
  onCancel,
  cancelling = false,
}: {
  phase: "uploading" | "reading";
  source: ImportSource;
  upload?: UploadState | null;
  onCancel?: () => void;
  cancelling?: boolean;
}) {
  const percent = Math.round((upload?.fraction ?? 0) * 100);
  return (
    <div
      data-testid="import-progress"
      data-phase={phase}
      aria-live="polite"
      className="grid gap-3 rounded-xl border bg-card p-5"
    >
      {phase === "uploading" ? (
        <>
          <p className="font-semibold text-sm">
            {upload
              ? IMPORT_SENTENCES.uploading(middleEllipsis(upload.name, 40))
              : IMPORT_SENTENCES.uploading(`your ${source === "paste" ? "answer" : "export"}`)}
          </p>
          <div
            role="progressbar"
            aria-label={IMPORT_SENTENCES.uploadProgressLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={upload ? percent : undefined}
            aria-valuetext={
              upload
                ? IMPORT_SENTENCES.uploadProgress(
                    percent,
                    formatBytes(upload.size * upload.fraction),
                    formatBytes(upload.size),
                  )
                : undefined
            }
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-150 ease-linear motion-reduce:transition-none"
              style={{ width: `${upload ? percent : 0}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12px] text-muted-foreground tabular-nums">
              {upload
                ? IMPORT_SENTENCES.uploadProgress(
                    percent,
                    formatBytes(upload.size * upload.fraction),
                    formatBytes(upload.size),
                  )
                : null}
            </p>
            {onCancel ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="import-cancel-upload"
                disabled={cancelling}
                className="max-lg:h-11"
                onClick={onCancel}
              >
                {IMPORT_SENTENCES.cancel}
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <p className="flex items-center gap-2 font-semibold text-sm">
            <Spinner className="size-4" />
            {IMPORT_SENTENCES.reading(source)}
          </p>
          <p className="text-[12px] text-muted-foreground">{IMPORT_SENTENCES.readingLeave}</p>
        </>
      )}
    </div>
  );
}

/** A refusal to show: a server code or the client's own (no storage, offline), with what its sentence needs. */
export interface Refusal {
  code: ImportRefusalCode | ClientRefusal;
  ctx: RefusalContext;
}

/**
 * A refusal (UI-SPEC § 4.7) in the step 2 box: the sentence for its code, announced, and one way on: Choose another
 * file, or Edit the text for a paste.
 */
export function ImportRefused({ refusal, onAction }: { refusal: Refusal; onAction?: () => void }) {
  const paste = refusal.ctx.paste || refusal.ctx.source === "paste";
  return (
    <div
      role="alert"
      data-testid="import-refused"
      data-code={refusal.code}
      className="grid gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4"
    >
      <p className="flex items-start gap-2 text-sm">
        <CircleX aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
        <span>{refusalSentence(refusal.code, refusal.ctx)}</span>
      </p>
      {onAction ? (
        <div>
          <Button type="button" size="sm" variant="outline" className="max-lg:h-11" onClick={onAction}>
            {paste ? IMPORT_SENTENCES.editText : IMPORT_SENTENCES.chooseAnother}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
