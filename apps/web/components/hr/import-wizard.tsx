"use client";

import type {
  HrImportError,
  HrImportParsed,
  HrImportPreviewRequest,
  HrImportPreviewResult,
  HrImportResolution,
  HrImportUnresolved,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, FileSpreadsheet } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { createDm } from "@/lib/chat-queries";
import {
  fileToBase64,
  importErrorText,
  useCreateDirectImport,
  useCreateImport,
  usePreviewImport,
} from "@/lib/hr-import-queries";
import { useHrAccess } from "@/lib/hr-queries";
import type { ModuleStatus } from "@/lib/modules";
import { type UploadHandle, uploadAttachment } from "@/lib/upload";
import { cn } from "@/lib/utils";
import { TOUCH } from "./hr-section";
import {
  type ApplyOutcome,
  type CheckState,
  checkImportFile,
  columnsKey,
  draftToMapping,
  emptyDraft,
  type ImportStepIndex,
  MapColumnsView,
  type MappingDraft,
  PreviewView,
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

export const DIRECT_LINE = "The HR agent's chat isn't available, so the file is read directly and not kept.";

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

interface CheckResult {
  key: string;
  concepts: HrImportPreviewResult["preview"]["concepts"];
  names: readonly HrImportUnresolved[];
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

  const [step, setStep] = useState<ImportStepIndex>(0);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [parsed, setParsed] = useState<HrImportParsed | null>(null);
  // D-42: the direct path's bytes, in memory only (never local storage or IndexedDB).
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [draft, setDraft] = useState<MappingDraft>(emptyDraft);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [result, setResult] = useState<HrImportPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ApplyOutcome | null>(null);
  const uploadRef = useRef<UploadHandle | null>(null);

  useEffect(() => () => uploadRef.current?.abort(), []);

  if (access.isPending) return <PeopleSkeleton />;
  if (!manager) return <ManagersOnly what="Only HR managers import history into HR." />;

  const resolutions: Record<string, HrImportResolution> = {};

  const upload = async () => {
    if (!file || checkImportFile(file) !== null) return;
    setUploading(true);
    setUploadError(null);
    setNotice(null);
    setProgress(null);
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
      setParsed(next);
      setFileBase64(bytes);
      setDraft(emptyDraft());
      setCheck(null);
      setResult(null);
      setOutcome(null);
      setStep(1);
    } catch (err) {
      if (!isAbort(err)) setUploadError(importErrorText(err));
    } finally {
      uploadRef.current = null;
      setUploading(false);
      setProgress(null);
    }
  };

  const runCheck = () => {
    const body = previewBody(draft, {}, fileBase64);
    if (!parsed || !body) return;
    const key = columnsKey(draft);
    setCheckError(null);
    preview.mutate(
      { importId: parsed.importId, body },
      {
        onSuccess: (r) =>
          setCheck({
            key,
            concepts: r.preview.concepts,
            names: r.preview.people.unresolved,
            errors: r.preview.errors.filter((e) => e.row === null),
          }),
        onError: (err) => setCheckError(importErrorText(err)),
      },
    );
  };

  const runPreview = () => {
    const body = previewBody(draft, resolutions, fileBase64);
    if (!parsed || !body) return;
    setPreviewError(null);
    preview.mutate(
      { importId: parsed.importId, body },
      {
        onSuccess: (r) => {
          setResult(r);
          setOutcome(null);
          setStep(3);
        },
        onError: (err) => setPreviewError(importErrorText(err)),
      },
    );
  };

  const checkState: CheckState | null =
    check || preview.isPending || checkError
      ? {
          busy: preview.isPending && step === 1,
          fresh: check !== null && check.key === columnsKey(draft),
          concepts: check?.concepts ?? [],
          errors: check?.errors ?? [],
          error: checkError,
        }
      : null;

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
      {step === 0 || !parsed ? (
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
      ) : step === 1 || step === 2 ? (
        <>
          {notice ? <p className="sr-only">{notice}</p> : null}
          <MapColumnsView
            sheets={parsed.sheets}
            draft={draft}
            check={checkState}
            onChange={setDraft}
            onCheck={runCheck}
            onNext={runPreview}
            onBack={() => setStep(0)}
          />
          {previewError ? (
            <p role="alert" className={cn("text-[13px] text-destructive")}>
              {previewError}
            </p>
          ) : null}
        </>
      ) : result ? (
        <PreviewView
          result={result}
          applying={false}
          outcome={outcome}
          onConfirm={() => {}}
          onBack={() => setStep(1)}
          onRepreview={runPreview}
          repreviewing={preview.isPending}
        />
      ) : null}
    </div>
  );
}
