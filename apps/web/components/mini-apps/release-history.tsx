"use client";

import type {
  MiniAppDraft,
  MiniAppImpactRequest,
  MiniAppRelease,
  MiniAppReview,
  MiniAppScope,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { dateTimeText } from "@/lib/clock";
import {
  previewChanges,
  requestRelease,
  reviewError,
  unpublishRelease,
  useReleaseHistory,
} from "@/lib/mini-app-review-queries";
import { type FieldChoices, FieldMappings, selectedMappings } from "./field-mappings";
import { ReleaseImpact, ReviewSubmit } from "./release-impact";

export { ReleaseImpact, ReviewSubmit };

type Target = { draft: MiniAppDraft; release?: never } | { draft?: never; release: MiniAppRelease };

function ChangeDialog({
  target,
  cancel,
  onBusy,
}: {
  target: Target;
  cancel: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const { draft, release } = target;
  const appId = draft ? draft.appId : release.scope.appId;
  const [choices, setChoices] = useState<FieldChoices>({});
  const [view, setView] = useState<MiniAppReview>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [attempt, setAttempt] = useState<{ choices: FieldChoices }>({ choices: {} });
  const cache = useQueryClient();
  const saving = useRef(false);
  const schema = useRef<{ before: MiniAppReview["before"]; after: MiniAppReview["after"] } | undefined>(
    draft ? { before: draft.previous ?? null, after: draft.manifest } : undefined,
  );
  const version = draft ? draft.versionId : release.scope.releaseId;
  useEffect(() => {
    const controller = new AbortController();
    const inspect = async () => {
      setChecking(true);
      setView(undefined);
      setProblem(undefined);
      try {
        const pair = schema.current;
        const transforms = pair ? selectedMappings(pair.before, pair.after, attempt.choices, !!release) : [];
        const body: MiniAppImpactRequest = release
          ? { kind: "recovery", releaseId: version, transforms }
          : { kind: "release", versionId: version, transforms };
        const result = await previewChanges(appId, body, controller.signal);
        if (controller.signal.aborted) return;
        if (release && (result.versionId !== release.versionId || result.digest !== release.scope.digest))
          throw new Error("Review changed");
        schema.current = { before: result.before, after: result.after };
        setView(result);
      } catch (error) {
        if (!controller.signal.aborted) setProblem(reviewError(error));
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    };
    void inspect();
    return () => controller.abort();
  }, [appId, attempt, release, version]);
  async function request() {
    if (
      saving.current ||
      !view ||
      checking ||
      view.status !== "preview" ||
      view.impact.rejected ||
      !view.impact.reversible
    )
      return;
    saving.current = true;
    onBusy(true);
    setBusy(true);
    setProblem(undefined);
    try {
      const pending = await requestRelease(view);
      setView(pending);
      void cache.invalidateQueries({ queryKey: ["approvals"] });
    } catch (error) {
      setView(undefined);
      setProblem(reviewError(error));
    } finally {
      saving.current = false;
      onBusy(false);
      setBusy(false);
    }
  }
  const pair = schema.current;
  return (
    <DialogContent className="max-h-[92dvh] min-w-0 overflow-y-auto sm:max-w-2xl">
      <DialogTitle>{release ? "Review recovery" : "Review changes"}</DialogTitle>
      <DialogDescription>
        {release
          ? "Restore release " + release.number + " with the current permissions."
          : "Check the proposed version and who can use it."}{" "}
        An eligible administrator must approve this change.
      </DialogDescription>
      {checking && (
        <p role="status" className="text-sm">
          Checking changes…
        </p>
      )}
      {view && <ReleaseImpact review={view} />}
      {pair && !checking && !view?.approvalId && !busy && (
        <FieldMappings
          before={pair.before}
          after={pair.after}
          values={choices}
          recovery={!!release}
          onChange={(next) => {
            setView(undefined);
            setProblem(undefined);
            setChoices(next);
          }}
        />
      )}
      {problem && (
        <p role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" className="min-h-11" disabled={busy} onClick={cancel}>
          {view?.approvalId ? "Close" : "Cancel"}
        </Button>
        {view?.approvalId ? (
          <Link href={"/approvals/" + view.approvalId} className={buttonVariants()}>
            Review request
          </Link>
        ) : view ? (
          <ReviewSubmit review={view} busy={busy || checking} onRequest={() => void request()} />
        ) : (
          !checking && (
            <Button className="min-h-11" onClick={() => setAttempt({ choices })}>
              Review again
            </Button>
          )
        )}
      </DialogFooter>
    </DialogContent>
  );
}

function RequestDialog({ target, open, close }: { target: Target; open: boolean; close: () => void }) {
  const saving = useRef(false);
  const cache = useQueryClient();
  const cancel = () => {
    if (saving.current) return;
    close();
    void cache.invalidateQueries({ queryKey: ["mini-apps"] });
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) cancel();
      }}
    >
      {open && (
        <ChangeDialog
          target={target}
          cancel={cancel}
          onBusy={(v) => {
            saving.current = v;
          }}
        />
      )}
    </Dialog>
  );
}

export function ReviewChanges({ draft }: { draft: MiniAppDraft }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!draft.canRequest && !open) return null;
  return (
    <>
      <Button ref={trigger} className="min-h-11" onClick={() => setOpen(true)}>
        Review changes
      </Button>
      <RequestDialog
        open={open}
        close={() => {
          setOpen(false);
          trigger.current?.focus();
        }}
        target={{ draft }}
      />
    </>
  );
}

export function ReleaseRows({
  releases,
  onRecover,
}: {
  releases: MiniAppRelease[];
  onRecover: (r: MiniAppRelease) => void;
}) {
  return (
    <ul className="divide-y text-sm">
      {releases.map((r) => (
        <li key={r.scope.releaseId} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="grid min-w-0 gap-1">
            <span className="font-medium">
              Release {r.number} · {r.active ? "Current" : r.recoverable ? "Recoverable" : "Withdrawn"}
            </span>
            <time className="text-muted-foreground" dateTime={r.publishedAt}>
              {dateTimeText(new Date(r.publishedAt))}
            </time>
            <details className="min-w-0 break-all font-mono text-xs">
              <summary className="cursor-pointer">{r.scope.digest.slice(0, 12)}…</summary>
              {r.scope.digest}
            </details>
          </div>
          {r.recoverable && (
            <Button className="min-h-11" variant="outline" onClick={() => onRecover(r)}>
              Review recovery
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ReleaseHistory({ appId }: { appId: string }) {
  const history = useReleaseHistory(appId, true);
  const [target, setTarget] = useState<MiniAppRelease>();
  if (history.isError) return <p role="alert">This app is unavailable.</p>;
  if (!history.data) return <p role="status">Checking release history…</p>;
  return (
    <section aria-label="Release history">
      <h2 className="font-medium">Release history</h2>
      <ReleaseRows releases={history.data.releases} onRecover={setTarget} />
      {target && <RequestDialog open close={() => setTarget(undefined)} target={{ release: target }} />}
    </section>
  );
}

export function Unpublish({ scope, onChange }: { scope: MiniAppScope; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  async function withdraw() {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setProblem(undefined);
    try {
      await unpublishRelease(scope);
      setOpen(false);
      onChange();
    } catch (error) {
      setProblem(reviewError(error));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!saving.current) {
          setProblem(undefined);
          setOpen(v);
        }
      }}
    >
      <DialogTrigger render={<Button variant="ghost" className="min-h-11" />}>Unpublish</DialogTrigger>
      <DialogContent>
        <DialogTitle>Unpublish release {scope.generation}?</DialogTitle>
        <DialogDescription>
          Everyone will lose access to this version. Live sessions will close and public links will stop
          working. Files already downloaded will remain available to their recipients.
        </DialogDescription>
        {problem && <p role="alert">{problem}</p>}
        <DialogFooter>
          <Button className="min-h-11" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            className="min-h-11"
            variant="destructive"
            disabled={busy || !!problem}
            onClick={() => void withdraw()}
          >
            Unpublish
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
