"use client";

import {
  type ApplyImportResponse,
  Id,
  IMPORT_LIMITS,
  IMPORT_REFUSAL_CODES,
  type ImportListItem,
  type ImportRefusalCode,
  type ImportSource,
  type ImportView,
} from "@ocw/contracts";
import { Hourglass, Import, RotateCcw, Undo2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsDesktop } from "@/hooks/use-media-query";
import { isApiError } from "@/lib/api";
import { checkImportFile, IMPORT_SENTENCES, importStepOf, SOURCE_LABEL } from "@/lib/import-model";
import {
  uploadImportFile,
  useAttachPaste,
  useCreateImport,
  useDiscardImport,
  useImport,
  useImportLive,
  useImports,
  useMarkUploaded,
} from "@/lib/import-queries";
import { AgentPagePane } from "../agent-page-pane";
import { importPath } from "../model";
import { ExportPrompt } from "./export-prompt";
import {
  ImportDropzone,
  ImportProgress,
  ImportRefused,
  PasteAnswer,
  type Refusal,
  type UploadState,
} from "./import-dropzone";
import { ImportInstructions, ImportNote } from "./import-instructions";
import { ImportPreview } from "./import-preview";
import { ImportResult, type ServiceOfferRenderer } from "./import-result";
import { ImportSources, sourceOf } from "./import-sources";
import { ImportUndoDialog } from "./import-undo-dialog";
import { PastImports } from "./past-imports";

/** What a chosen file leads to (D-15, T-0726-19-D): refused before any request, read as a paste, or uploaded. */
export type FileAction = { kind: "refuse"; refusal: Refusal } | { kind: "text" } | { kind: "upload" };

/**
 * The page's decision for a chosen file, before anything is sent: offline, over the server's limit, a type it can't
 * read, or an archive on the paste source are refused with their sentence; Markdown and text are read as a pasted
 * answer; ZIP and JSON are uploaded. `maxBytes` undefined (not loaded yet) checks against the default limit; the server
 * checks again either way.
 */
export function fileActionFor(
  file: { name: string; size: number },
  opts: { source: ImportSource; maxBytes: number | null | undefined; online: boolean },
): FileAction {
  const ctx = { source: opts.source, size: file.size };
  if (!opts.online) return { kind: "refuse", refusal: { code: "offline", ctx } };
  const limit = opts.maxBytes === undefined ? IMPORT_LIMITS.defaultMaxBytes : opts.maxBytes;
  const check = checkImportFile(file, limit);
  if (!check.ok) {
    return {
      kind: "refuse",
      refusal: {
        code: check.code,
        ctx: { ...ctx, limit: limit ?? undefined, paste: check.code === "paste_too_long" },
      },
    };
  }
  if (check.kind === "text") return { kind: "text" };
  if (opts.source === "paste") return { kind: "refuse", refusal: { code: "unknown_archive", ctx } };
  return { kind: "upload" };
}

/** An act's failure as a refusal: the API's code when it is one § 4.7 explains, offline, else "failed". */
export function refusalOf(err: unknown, ctx: Refusal["ctx"]): Refusal {
  if (isApiError(err)) {
    if (err.isNetwork) return { code: "offline", ctx };
    if ((IMPORT_REFUSAL_CODES as readonly string[]).includes(err.code)) {
      return { code: err.code as ImportRefusalCode, ctx };
    }
  }
  return { code: "failed", ctx };
}

/** The two requests of an upload after the import exists, and the discard that ends it. */
export interface UploadSteps {
  put: (signal: AbortSignal) => Promise<unknown>;
  markUploaded: () => Promise<unknown>;
  discard: () => void;
}

/**
 * Sends the export to storage and tells the server it is there. Anything but the person's own Cancel (which already
 * discarded it) ends the import and answers the refusal to show: a refused or broken PUT, or a refused
 * `POST /imports/:id/uploaded` (a 429 included), never leaves the page on "Uploading your export".
 */
export async function sendUpload(
  steps: UploadSteps,
  signal: AbortSignal,
  ctx: Refusal["ctx"],
): Promise<Refusal | null> {
  try {
    await steps.put(signal);
    await steps.markUploaded();
    return null;
  } catch (err) {
    if (signal.aborted) return null;
    steps.discard();
    return refusalOf(err, ctx);
  }
}

const isOnline = () => globalThis.navigator?.onLine !== false;

/** ChatGPT and Claude exports carry a pasted answer too (§ 4.3): a paste joins the import while it is still open. */
const takesPaste = (v: ImportView | undefined): v is ImportView =>
  !!v &&
  (v.source === "chatgpt" || v.source === "claude") &&
  (v.status === "uploading" || v.status === "parsing" || v.status === "ready");

/** A running upload in this tab. */
type LocalUpload = UploadState & { importId: string; controller: AbortController };

/**
 * `/agent/<botId>/import` (07.26 D-14 … D-19, D-61; AGS4-02; UI-SPEC § 4): bring what another assistant knows, reviewed
 * first. URL state (CD-1): `?source=` is the chosen source (step 2), `?id=` one import shown by its status (reading,
 * refused, preview, result, undone, expired), both untrusted and validated. Desktop reveals step 2 under the source
 * cards; phones show one step per screen with the band's back link to the previous step (CD-3). The import stays
 * current from the person's `user:` stream, polled every 3 s while it uploads or is read (CD-2). Nothing is saved
 * without the person's own Bring over; every act waits for the server (no optimistic UI).
 *
 * `renderServiceOffer` (plan 33) renders a found connector's offer under a service row of the result; without it the
 * row shows the plain-text outcome of the search.
 */
export function ImportPage({
  agent,
  backHref,
  renderServiceOffer,
}: {
  agent: { id: string; name: string };
  /** The agent's list (phones); null on a wide screen. */
  backHref: string | null;
  renderServiceOffer?: ServiceOfferRenderer | undefined;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const source = sourceOf(params.get("source"));
  const rawId = params.get("id");
  const importId = rawId !== null && Id.safeParse(rawId).success ? rawId : null;
  const isDesktop = useIsDesktop();
  const memory = useModule("memory");
  useImportLive();

  const list = useImports(agent.id);
  const view = useImport(importId);
  const create = useCreateImport(agent.id);
  const markUploaded = useMarkUploaded(agent.id);
  const attachPaste = useAttachPaste(agent.id);
  const discard = useDiscardImport(agent.id);

  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [pasteText, setPasteText] = useState("");
  const [claudePaste, setClaudePaste] = useState(false);
  const [upload, setUpload] = useState<LocalUpload | null>(null);
  const [status, setStatus] = useState("");
  // The apply's answer for the import this tab brought over (counts, routines, services, the chat).
  const [applied, setApplied] = useState<{ id: string; answer: ApplyImportResponse } | null>(null);
  const [undoing, setUndoing] = useState<{ id: string; source: ImportSource } | null>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const pasteRef = useRef<HTMLTextAreaElement>(null);
  const focusStep = useRef(false);

  const maxBytes = list.data?.maxUploadBytes;
  const loaded = view.data && view.data.agentId === agent.id ? view.data : undefined;
  // Brought over in this tab: the result shows at once from the apply's answer, before the import is read again.
  const answer = loaded && applied?.id === loaded.id ? applied.answer : null;
  const current: ImportView | undefined =
    loaded && answer && loaded.status === "ready"
      ? { ...loaded, status: "applied", chatId: answer.chatId, appliedAt: new Date().toISOString() }
      : loaded;
  const step = current ? importStepOf(current.status) : null;

  // A keyboard choice of the source moves focus to step 2's heading (Interaction contract); a pointer leaves it.
  useEffect(() => {
    if (source && focusStep.current) {
      focusStep.current = false;
      stepHeading.current?.focus();
    }
  }, [source]);

  // Reading finished: announce it and move focus to the preview's heading (§ 4.6, the one live focus move).
  const lastStep = useRef(step);
  useEffect(() => {
    const was = lastStep.current;
    lastStep.current = step;
    if (step === "preview" && (was === "uploading" || was === "reading")) {
      setStatus(IMPORT_SENTENCES.readingFinished);
      previewHeading.current?.focus();
    }
  }, [step]);

  const go = (q: { source?: ImportSource | undefined; id?: string | undefined }) =>
    router.replace(importPath(agent.id, { source: q.source, id: q.id }), { scroll: false });

  const choose = (next: ImportSource, viaKeyboard: boolean) => {
    focusStep.current = viaKeyboard;
    setRefusal(null);
    go({ source: next });
  };

  const submitPaste = async (text: string) => {
    const from = source ?? current?.source ?? "paste";
    const ctx = { source: from, paste: true };
    if (!isOnline()) {
      setRefusal({ code: "offline", ctx });
      return;
    }
    setRefusal(null);
    try {
      if (takesPaste(current)) {
        await attachPaste.mutateAsync({ importId: current.id, text });
      } else {
        const res = await create.mutateAsync({ source: "paste", text });
        go({ source: from, id: res.importId });
      }
      setPasteText("");
    } catch (err) {
      setRefusal(refusalOf(err, ctx));
    }
  };

  const startUpload = async (file: File, from: Exclude<ImportSource, "paste">) => {
    const ctx = { source: from, size: file.size, limit: maxBytes ?? undefined };
    let created: { importId: string; url: string };
    try {
      const res = await create.mutateAsync({
        source: from,
        filename: file.name.slice(0, 255),
        bytes: file.size,
      });
      if (!res.upload) {
        discard.mutate(res.importId);
        setRefusal({ code: "no_storage", ctx });
        return;
      }
      created = { importId: res.importId, url: res.upload.url };
    } catch (err) {
      setRefusal(refusalOf(err, ctx));
      return;
    }
    const controller = new AbortController();
    setUpload({ importId: created.importId, name: file.name, size: file.size, fraction: 0, controller });
    go({ source: from, id: created.importId });
    const refused = await sendUpload(
      {
        put: (signal) =>
          uploadImportFile(created.url, file, signal, (fraction) =>
            setUpload((u) => (u && u.importId === created.importId ? { ...u, fraction } : u)),
          ),
        markUploaded: () => markUploaded.mutateAsync(created.importId),
        discard: () => discard.mutate(created.importId),
      },
      controller.signal,
      ctx,
    );
    setUpload((u) => (u && u.importId === created.importId ? null : u));
    // Back to the source's step with the refusal: the dropzone is there to choose the file again.
    if (refused) {
      setRefusal(refused);
      go({ source: from });
    }
  };

  const onFile = (file: File) => {
    const from = source ?? current?.source ?? null;
    if (!from) return;
    const action = fileActionFor(file, { source: from, maxBytes, online: isOnline() });
    if (action.kind === "refuse") {
      setRefusal(action.refusal);
      return;
    }
    setRefusal(null);
    if (action.kind === "text") {
      file.text().then(
        (text) => void submitPaste(text),
        () => setRefusal({ code: "failed", ctx: { source: from, paste: true } }),
      );
      return;
    }
    if (from !== "paste") void startUpload(file, from);
  };

  const cancelUpload = (id: string) => {
    const local = upload && upload.importId === id ? upload : null;
    local?.controller.abort();
    setUpload(null);
    // The row becomes failed silently (§ 4.6); the page goes back to the source's step.
    discard.mutate(id, { onSettled: () => go({ source: source ?? current?.source }) });
  };

  // ---------------------------------------------------------------- the band's back link (phones, CD-3)

  let back = backHref;
  let backLabel = "All chats";
  if (!isDesktop && (importId || source)) {
    if (importId && source) {
      back = importPath(agent.id, { source });
      backLabel = `Back to ${SOURCE_LABEL[source]}`;
    } else {
      back = importPath(agent.id);
      backLabel = IMPORT_SENTENCES.backToSources;
    }
  }

  // ---------------------------------------------------------------- the body

  const pasteBlock = (from: ImportSource): ReactNode => {
    if (from === "idem") return null;
    if (from === "claude" && !claudePaste) {
      return (
        <div>
          <Button
            type="button"
            variant="link"
            className="h-auto px-0 text-[13px] max-lg:min-h-11"
            onClick={() => setClaudePaste(true)}
          >
            {IMPORT_SENTENCES.claudeAlsoPaste}
          </Button>
        </div>
      );
    }
    return (
      <>
        <ExportPrompt />
        <PasteAnswer
          value={pasteText}
          onChange={setPasteText}
          onPreview={() => void submitPaste(pasteText)}
          onFile={onFile}
          pending={create.isPending || attachPaste.isPending}
          textareaRef={pasteRef}
        />
      </>
    );
  };

  const refusalAction = () => {
    const paste = refusal?.ctx.paste || refusal?.ctx.source === "paste";
    setRefusal(null);
    if (paste) pasteRef.current?.focus();
  };

  const stepTwo = (from: ImportSource) => (
    <ImportInstructions source={from} headingRef={stepHeading}>
      <div className="grid gap-4">
        {refusal ? <ImportRefused refusal={refusal} onAction={refusalAction} /> : null}
        {from === "chatgpt" ? <ImportNote>{IMPORT_SENTENCES.chatgptNote}</ImportNote> : null}
        {from !== "paste" ? (
          <ImportDropzone maxBytes={maxBytes} disabled={create.isPending} onFile={onFile} />
        ) : null}
        {from === "idem" ? <ImportNote>{IMPORT_SENTENCES.idemNote}</ImportNote> : null}
        {pasteBlock(from)}
      </div>
    </ImportInstructions>
  );

  let body: ReactNode;
  if (memory === "off") {
    body = (
      <EmptyState
        icon={Import}
        title={IMPORT_SENTENCES.memoryOffTitle}
        description={IMPORT_SENTENCES.memoryOffBody}
      />
    );
  } else if (
    rawId !== null &&
    (!importId || (view.isError && isApiError(view.error, 404)) || (view.data && !current))
  ) {
    body = (
      <div data-testid="import-unavailable">
        <EmptyState
          icon={Import}
          title={IMPORT_SENTENCES.unavailableTitle}
          description={IMPORT_SENTENCES.unavailableBody}
        >
          <Button variant="outline" className="max-lg:h-11" onClick={() => go({})}>
            {IMPORT_SENTENCES.backToImport}
          </Button>
        </EmptyState>
      </div>
    );
  } else if (importId) {
    if (view.isError) {
      body = (
        <div
          data-testid="import-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3"
        >
          <span className="text-[13px] text-muted-foreground">{IMPORT_SENTENCES.loadFailed}</span>
          <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void view.refetch()}>
            <RotateCcw />
            {IMPORT_SENTENCES.tryAgain}
          </Button>
        </div>
      );
    } else if (!current || !step) {
      body = <Skeleton data-testid="import-loading" aria-busy className="h-40 rounded-xl" />;
    } else {
      body = importStep(current, step);
    }
  } else {
    body = (
      <>
        {isDesktop || !source ? (
          <>
            <p className="max-w-xl text-[13px] text-muted-foreground">{IMPORT_SENTENCES.intro(agent.name)}</p>
            <ImportSources value={source} onChoose={choose} />
          </>
        ) : null}
        {source ? stepTwo(source) : null}
        {source ? null : (
          <PastImports
            agentId={agent.id}
            items={list.data?.imports ?? []}
            now={new Date()}
            onUndo={(item: ImportListItem) => setUndoing({ id: item.id, source: item.source })}
          />
        )}
      </>
    );
  }

  function importStep(v: ImportView, s: NonNullable<typeof step>): ReactNode {
    switch (s) {
      case "uploading":
      case "reading":
        return (
          <>
            <ImportProgress
              phase={s}
              source={v.source}
              upload={upload && upload.importId === v.id ? upload : null}
              onCancel={s === "uploading" ? () => cancelUpload(v.id) : undefined}
              cancelling={discard.isPending}
            />
            {v.source === "chatgpt" || v.source === "claude" ? (
              <div className="grid gap-4">
                {refusal ? <ImportRefused refusal={refusal} onAction={refusalAction} /> : null}
                {pasteBlock(v.source)}
              </div>
            ) : null}
          </>
        );
      case "refused":
        return (
          <ImportRefused
            refusal={{
              code: v.refusalCode ?? "failed",
              ctx: { source: v.source, paste: v.source === "paste", limit: maxBytes ?? undefined },
            }}
            onAction={() => go({ source: source ?? v.source })}
          />
        );
      case "expired":
        return (
          <StepBox
            testId="import-expired"
            icon={<Hourglass aria-hidden className="size-4 text-muted-foreground" />}
          >
            <p className="text-sm">{IMPORT_SENTENCES.expired}</p>
            <div>
              <Button className="max-lg:h-11" onClick={() => go({ source: source ?? v.source })}>
                {IMPORT_SENTENCES.startAgain}
              </Button>
            </div>
          </StepBox>
        );
      case "undone":
        return (
          <StepBox
            testId="import-undone"
            icon={<Undo2 aria-hidden className="size-4 text-muted-foreground" />}
          >
            <p className="text-sm">{IMPORT_SENTENCES.undoneStep}</p>
            <div>
              <Button className="max-lg:h-11" onClick={() => go({})}>
                {IMPORT_SENTENCES.startAgain}
              </Button>
            </div>
          </StepBox>
        );
      case "preview":
        return (
          <ImportPreview
            key={v.id}
            view={v}
            agent={agent}
            headingRef={previewHeading}
            onApplied={(res) => setApplied({ id: v.id, answer: res })}
            onDiscarded={() => go({})}
          />
        );
      case "result":
        return (
          <ImportResult
            view={v}
            apply={applied?.id === v.id ? applied.answer : null}
            agent={agent}
            renderServiceOffer={renderServiceOffer}
            now={new Date()}
            onUndo={() => setUndoing({ id: v.id, source: v.source })}
          />
        );
    }
  }

  return (
    <AgentPagePane
      page="import"
      icon={Import}
      title={IMPORT_SENTENCES.title}
      backHref={back}
      backLabel={backLabel}
      status={status}
    >
      <div className="grid gap-6">{body}</div>
      {undoing ? (
        <ImportUndoDialog
          open
          importId={undoing.id}
          source={undoing.source}
          agentId={agent.id}
          onOpenChange={(o) => {
            if (!o) setUndoing(null);
          }}
          onUndone={() => setStatus(IMPORT_SENTENCES.importUndone)}
        />
      ) : null}
    </AgentPagePane>
  );
}

/** A quiet box in place of step 2 (expired, undone). */
function StepBox({ testId, icon, children }: { testId: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div data-testid={testId} className="grid gap-3 rounded-xl border bg-card p-5">
      <div className="flex items-start gap-2">
        <span className="mt-0.5">{icon}</span>
        <div className="grid min-w-0 flex-1 gap-3">{children}</div>
      </div>
    </div>
  );
}
