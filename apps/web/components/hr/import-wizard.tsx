"use client";

import type {
  HrImportError,
  HrImportParsed,
  HrImportPreviewRequest,
  HrImportPreviewResult,
  HrImportResolution,
  HrImportTemplate,
  HrImportUnresolved,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, FileSpreadsheet } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { createDm } from "@/lib/chat-queries";
import {
  ALREADY_IMPORTED_LINE,
  type ApplyVars,
  fileToBase64,
  importErrorText,
  OWN_RECORD_LINE,
  PREVIEW_CHANGED_LINE,
  useApplyImport,
  useCreateDirectImport,
  useCreateImport,
  useDeleteImportTemplate,
  useDiscardImport,
  useImportTemplates,
  usePreviewImport,
  useSaveImportTemplate,
} from "@/lib/hr-import-queries";
import { useHrAccess } from "@/lib/hr-queries";
import type { ModuleStatus } from "@/lib/modules";
import { type UploadHandle, uploadAttachment } from "@/lib/upload";
import { TOUCH } from "./hr-section";
import {
  type ApplyOutcome,
  type CheckState,
  checkImportFile,
  columnsKey,
  confirmQuestion,
  draftToMapping,
  emptyDraft,
  type ImportStepIndex,
  MapColumnsView,
  type MappingDraft,
  mappingToDraft,
  Notice,
  PreviewView,
  ResolveNamesView,
  TemplatesView,
  UploadStepView,
} from "./import-steps";
import { ManagersOnly, PeopleSkeleton } from "./people-directory";

/**
 * 07.21-16 (D-25, D-28, D-42, PD-12, PD-14): People › Import from Excel. Upload → Match columns → People → Preview,
 * then one Confirm. The file goes into the manager's own DM with the HR agent (so the agent can explain the preview
 * there); when that DM is refused (Bots off) it is sent directly and its bytes stay in this component's memory only,
 * re-sent for each preview and dropped when the page is left. The API reads, matches and computes; the browser never
 * matches a name nor adds an amount.
 */

export { ALREADY_IMPORTED_LINE, OWN_RECORD_LINE, PREVIEW_CHANGED_LINE };

export const DIRECT_LINE = "The HR agent's chat isn't available, so the file is read directly and not kept.";
export const DISCARD_QUESTION = "Discard this import?";
export const DISCARDED_LINE = "Import discarded. Nothing was imported.";

/** Managers only: the People page's link to the wizard. */
export function ImportFromExcelLinkView({ manager, children }: { manager: boolean; children: ReactNode }) {
  if (!manager) return null;
  return (
    <div className="flex justify-end max-sm:[&>*]:w-full">
      <Button variant="outline" className={TOUCH} render={<Link href="/hr/people/import" />}>
        <FileSpreadsheet aria-hidden />
        {children}
      </Button>
    </div>
  );
}

export function ImportFromExcelLink({ children }: { children: ReactNode }) {
  const access = useHrAccess();
  return (
    <ImportFromExcelLinkView manager={access.data?.manager ?? false}>{children}</ImportFromExcelLinkView>
  );
}

/** Where the workbook goes first: the manager's DM with the HR agent, or straight to the API (D-42). */
export type UploadRoute = { kind: "dm"; agentId: string } | { kind: "direct" };

export function uploadRoute(input: { bots: ModuleStatus; agentId: string | null }): UploadRoute {
  if (input.bots === "off" || input.agentId === null) return { kind: "direct" };
  return { kind: "dm", agentId: input.agentId };
}

/** `POST /dms` refused (Bots off for the caller, or the agent not reachable): use the direct path instead. */
export function isDmRefusal(err: unknown): boolean {
  return isApiError(err, 403);
}

/** The preview request: the mapping, explicit choices keyed by the API's name keys, and the file for a direct import. */
export function previewBody(
  draft: MappingDraft,
  resolutions: Readonly<Record<string, HrImportResolution>>,
  fileBase64: string | null,
): HrImportPreviewRequest | null {
  const mapping = draftToMapping(draft);
  if (!mapping) return null;
  return {
    mapping,
    resolutions: Object.fromEntries(Object.entries(resolutions)),
    ...(fileBase64 === null ? {} : { fileBase64 }),
  };
}

/** Only the choices for names the API listed (by its key): a stale choice is never sent, nothing is guessed. */
export function resolutionsFor(
  names: readonly Pick<HrImportUnresolved, "key">[],
  choices: Readonly<Record<string, HrImportResolution>>,
): Record<string, HrImportResolution> {
  const out: [string, HrImportResolution][] = [];
  for (const { key } of names) {
    const choice = Object.hasOwn(choices, key) ? choices[key] : undefined;
    if (choice) out.push([key, choice]);
  }
  return Object.fromEntries(out);
}

/** Confirm applies exactly the preview shown: its import and its hash. */
export function applyVars(result: Pick<HrImportPreviewResult, "importId" | "previewHash">): ApplyVars {
  return { importId: result.importId, previewHash: result.previewHash };
}

/** A refused Confirm in words; only a changed preview offers a new one (the rest needs another person or file). */
export function applyOutcome(err: unknown): ApplyOutcome {
  if (isApiError(err) && err.code === "preview_changed") {
    return { kind: "refused", line: PREVIEW_CHANGED_LINE, canRepreview: true };
  }
  return { kind: "refused", line: importErrorText(err), canRepreview: false };
}

/** The saved mapping the API suggests for this file (`suggestedTemplateId`), when it is still in the list. */
export function suggestedTemplate(
  parsed: Pick<HrImportParsed, "suggestedTemplateId">,
  templates: readonly HrImportTemplate[],
): HrImportTemplate | null {
  if (parsed.suggestedTemplateId === null) return null;
  return templates.find((t) => t.id === parsed.suggestedTemplateId) ?? null;
}

interface CheckResult {
  key: string;
  concepts: HrImportPreviewResult["preview"]["concepts"];
  errors: readonly HrImportError[];
}

const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

export function ImportWizard() {
  const access = useHrAccess();
  const manager = access.data?.manager ?? false;
  const agentId = access.data?.agentId ?? null;
  const bots = useModule("bots");
  const qc = useQueryClient();
  const createImport = useCreateImport();
  const createDirect = useCreateDirectImport();
  const preview = usePreviewImport();
  const apply = useApplyImport();
  const discard = useDiscardImport();
  const templates = useImportTemplates(manager);
  const saveTemplate = useSaveImportTemplate();
  const deleteTemplate = useDeleteImportTemplate();

  const [step, setStep] = useState<ImportStepIndex>(0);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [parsed, setParsed] = useState<HrImportParsed | null>(null);
  // D-42: the direct path's bytes, in memory only (never local storage or IndexedDB); gone when the page is left.
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [draft, setDraft] = useState<MappingDraft>(emptyDraft);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [names, setNames] = useState<readonly HrImportUnresolved[]>([]);
  const [choices, setChoices] = useState<Record<string, HrImportResolution>>({});
  const [result, setResult] = useState<HrImportPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ApplyOutcome | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState("");
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [templateSaved, setTemplateSaved] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [suggestionDismissed, setSuggestionDismissed] = useState(false);
  const uploadRef = useRef<UploadHandle | null>(null);

  useEffect(() => () => uploadRef.current?.abort(), []);

  if (access.isPending) return <PeopleSkeleton />;
  if (!manager) return <ManagersOnly what="Only HR managers import history into HR." />;

  const reset = () => {
    setStep(0);
    setParsed(null);
    setFileBase64(null);
    setDraft(emptyDraft());
    setCheck(null);
    setCheckError(null);
    setNames([]);
    setChoices({});
    setResult(null);
    setPreviewError(null);
    setOutcome(null);
    setTemplateId(null);
    setTemplateError(null);
    setTemplateSaved(null);
    setConfirmDeleteId(null);
    setSuggestionDismissed(false);
  };

  const upload = async () => {
    if (!file || checkImportFile(file) !== null) return;
    setUploading(true);
    setUploadError(null);
    setNotice(null);
    setProgress(null);
    // A new file replaces an unfinished import: the old one is discarded (best effort; the API deletes its file).
    if (parsed) {
      if (outcome?.kind !== "applied") discard.mutate(parsed.importId);
      reset();
    }
    try {
      const route = uploadRoute({ bots, agentId });
      let dmId: string | null = null;
      if (route.kind === "dm") {
        try {
          dmId = (await createDm(qc, [{ kind: "agent", id: route.agentId }])).id;
        } catch (err) {
          if (!isDmRefusal(err)) throw err;
        }
      }
      let next: HrImportParsed;
      let bytes: string | null = null;
      if (dmId) {
        const handle = uploadAttachment(dmId, file, setProgress);
        uploadRef.current = handle;
        const attachment = await handle.promise;
        uploadRef.current = null;
        setProgress(null);
        next = await createImport.mutateAsync(attachment.id);
      } else {
        setNotice(DIRECT_LINE);
        bytes = await fileToBase64(file);
        next = await createDirect.mutateAsync(bytes);
      }
      reset();
      setParsed(next);
      setFileBase64(bytes);
      setStep(1);
    } catch (err) {
      if (!isAbort(err)) setUploadError(importErrorText(err));
    } finally {
      uploadRef.current = null;
      setUploading(false);
      setProgress(null);
    }
  };

  /** Check columns: a preview without choices, read for its concepts, its names and its file-level problems. */
  const runCheck = () => {
    const body = previewBody(draft, {}, fileBase64);
    if (!parsed || !body) return;
    const key = columnsKey(draft);
    setCheckError(null);
    preview.mutate(
      { importId: parsed.importId, body },
      {
        onSuccess: (r) => {
          setCheck({
            key,
            concepts: r.preview.concepts,
            errors: r.preview.errors.filter((e) => e.row === null),
          });
          setNames(r.preview.people.unresolved);
        },
        onError: (err) => setCheckError(importErrorText(err)),
      },
    );
  };

  const runPreview = () => {
    const body = previewBody(draft, resolutionsFor(names, choices), fileBase64);
    if (!parsed || !body) return;
    setPreviewError(null);
    preview.mutate(
      { importId: parsed.importId, body },
      {
        onSuccess: (r) => {
          // A chosen person who left HR meanwhile is unresolved again: their choice is dropped, the name asked again.
          const again = r.preview.people.unresolved;
          if (again.length > 0) {
            const keys = new Set(again.map((n) => n.key));
            setNames((prev) => [...prev.filter((n) => !keys.has(n.key)), ...again]);
            setChoices((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !keys.has(k))));
          }
          setResult(r);
          setOutcome(null);
          setStep(3);
        },
        onError: (err) => {
          const line = importErrorText(err);
          if (step === 3) setOutcome({ kind: "refused", line, canRepreview: false });
          else setPreviewError(line);
        },
      },
    );
  };

  const confirm = () => {
    if (!result) return;
    apply.mutate(applyVars(result), {
      onSuccess: (applied) => {
        const months = result.preview.periods.filter((p) => p.status === "import");
        setOutcome({ kind: "applied", applied, period: months.at(-1)?.period ?? null });
        setConfirming(false);
      },
      onError: (err) => {
        setOutcome(applyOutcome(err));
        setConfirming(false);
      },
    });
  };

  const doDiscard = () => {
    if (!parsed) return;
    setDiscardError(null);
    discard.mutate(parsed.importId, {
      onSuccess: () => {
        reset();
        setFile(null);
        setDiscarding(false);
        setNotice(DISCARDED_LINE);
      },
      onError: (err) => setDiscardError(importErrorText(err)),
    });
  };

  const discardButton = (
    <Button
      type="button"
      variant="ghost"
      className={`${TOUCH} text-destructive hover:text-destructive`}
      onClick={() => {
        setDiscardError(null);
        setDiscarding(true);
      }}
    >
      Discard import
    </Button>
  );

  const checkState: CheckState | null =
    check || checkError || (preview.isPending && step === 1)
      ? {
          busy: preview.isPending && step === 1,
          fresh: check !== null && check.key === columnsKey(draft),
          concepts: check?.concepts ?? [],
          errors: check?.errors ?? [],
          error: checkError,
        }
      : null;

  let body: ReactNode = null;
  if (step === 0 || !parsed) {
    body = (
      <UploadStepView
        file={file}
        busy={uploading}
        progress={progress}
        error={uploadError}
        notice={notice}
        onFile={(f) => {
          setFile(f);
          setUploadError(null);
        }}
        onUpload={() => void upload()}
      />
    );
  } else if (step === 1) {
    body = (
      <MapColumnsView
        sheets={parsed.sheets}
        draft={draft}
        check={checkState}
        onChange={setDraft}
        onCheck={runCheck}
        onNext={() => {
          setChoices((prev) => resolutionsFor(names, prev));
          setPreviewError(null);
          setStep(2);
        }}
        onBack={() => setStep(0)}
        discard={discardButton}
        templates={
          <TemplatesView
            templates={templates.data ?? []}
            suggested={suggestionDismissed ? null : suggestedTemplate(parsed, templates.data ?? [])}
            selectedId={templateId}
            name={templateName}
            canSave={draftToMapping(draft) !== null}
            saving={saveTemplate.isPending}
            error={templateError}
            savedLine={templateSaved}
            confirmDeleteId={confirmDeleteId}
            onSelect={setTemplateId}
            onApply={(t) => {
              setDraft(mappingToDraft(t.mapping));
              setSuggestionDismissed(true);
            }}
            onDismiss={() => setSuggestionDismissed(true)}
            onName={(n) => {
              setTemplateName(n);
              setTemplateSaved(null);
            }}
            onSave={() => {
              const mapping = draftToMapping(draft);
              if (!mapping) return;
              setTemplateError(null);
              saveTemplate.mutate(
                { name: templateName.trim(), mapping },
                {
                  onSuccess: (t) => {
                    setTemplateSaved(`Saved as “${t.name}”.`);
                    setTemplateName("");
                  },
                  onError: (err) => setTemplateError(importErrorText(err)),
                },
              );
            }}
            onAskDelete={setConfirmDeleteId}
            onCancelDelete={() => setConfirmDeleteId(null)}
            onDelete={(id) => {
              setTemplateError(null);
              deleteTemplate.mutate(id, {
                onSuccess: () => {
                  setConfirmDeleteId(null);
                  if (templateId === id) setTemplateId(null);
                },
                onError: (err) => setTemplateError(importErrorText(err)),
              });
            }}
          />
        }
      />
    );
  } else if (step === 2) {
    body = (
      <ResolveNamesView
        names={names}
        choices={choices}
        busy={preview.isPending}
        error={previewError}
        onChoose={(key, choice) => setChoices((prev) => ({ ...prev, [key]: choice }))}
        onNext={runPreview}
        onBack={() => setStep(1)}
        discard={discardButton}
      />
    );
  } else if (result) {
    body = (
      <PreviewView
        result={result}
        applying={apply.isPending}
        outcome={outcome}
        onConfirm={() => setConfirming(true)}
        onBack={() => setStep(2)}
        onRepreview={runPreview}
        repreviewing={preview.isPending}
        discard={discardButton}
      />
    );
  }

  return (
    <div className="grid min-w-0 gap-3">
      <Link
        href="/hr/people"
        className="inline-flex min-h-11 w-fit items-center gap-1 rounded-sm text-muted-foreground text-sm outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:min-h-0"
      >
        <ChevronLeft aria-hidden className="size-4" />
        People
      </Link>
      <h1 className="font-semibold text-lg tracking-tight">Import from Excel</h1>
      {step > 0 && notice === DIRECT_LINE ? <Notice tone="info">{DIRECT_LINE}</Notice> : null}
      {body}

      <Dialog open={confirming} onOpenChange={(o) => !apply.isPending && setConfirming(o)}>
        <DialogContent data-testid="hr-import-confirm-dialog">
          <DialogHeader>
            <DialogTitle>Import this file?</DialogTitle>
            <DialogDescription>{result ? confirmQuestion(result.preview) : ""}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={TOUCH}
              onClick={() => setConfirming(false)}
              disabled={apply.isPending}
            >
              Cancel
            </Button>
            <Button type="button" className={TOUCH} onClick={confirm} disabled={apply.isPending}>
              {apply.isPending ? <Spinner /> : null}
              Import
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={discarding} onOpenChange={(o) => !discard.isPending && setDiscarding(o)}>
        <DialogContent data-testid="hr-import-discard-dialog">
          <DialogHeader>
            <DialogTitle>{DISCARD_QUESTION}</DialogTitle>
            <DialogDescription>The uploaded file is deleted and nothing is imported.</DialogDescription>
          </DialogHeader>
          {discardError ? (
            <p role="alert" className="text-[13px] text-destructive">
              {discardError}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={TOUCH}
              onClick={() => setDiscarding(false)}
              disabled={discard.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              className={TOUCH}
              onClick={doDiscard}
              disabled={discard.isPending}
            >
              {discard.isPending ? <Spinner /> : null}
              Discard
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
