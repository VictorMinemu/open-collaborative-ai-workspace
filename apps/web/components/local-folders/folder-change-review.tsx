"use client";

import type { FolderSessionStatus } from "@ocw/contracts";
import {
  type FolderAppliedSelection,
  type FolderComparison,
  type FolderComparisonFile,
  FolderDevice,
  type FolderSelectionChoice,
} from "@ocw/contracts/folder-native";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { dateTimeText } from "@/lib/clock";
import { useDesktop } from "@/lib/desktop";
import { folderIdentityMatches } from "./api";
import { ApplyControls, DiscardWarning, FolderApplyStatus } from "./folder-apply-status";
import { ComparisonRows, ReviewPanes } from "./folder-comparison";
import { changeName, FolderConflict } from "./folder-conflict";
import { FolderRecovery } from "./folder-recovery-dialog";
import { useFolderStatus } from "./folder-status-provider";
import {
  confirmSelection,
  discardReturned,
  interruptSelection,
  loadComparison,
  loadDetail,
  pendingReview,
  pendingReviews,
  type ReviewBridge,
  type ReviewContext,
  ReviewError,
  reviewProblem,
} from "./review-api";
import { snapshotKey, sourceHeld } from "./snapshot-api";

export { ComparisonRows, ReviewPanes };
export function FolderReviewEntry({
  origin,
  remaining,
  canReview,
  open,
}: {
  origin: string;
  remaining?: number;
  canReview: boolean;
  open: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {canReview ? (
        <Button className="min-h-11" onClick={open}>
          Review changes
        </Button>
      ) : (
        <p className="wrap-anywhere">Review on {origin}</p>
      )}
      {remaining ? <p className="text-[13px] text-muted-foreground">{remaining} unresolved</p> : null}
    </div>
  );
}

function DiscardDialog({
  status,
  origin,
  close,
  refresh,
}: {
  status: FolderSessionStatus;
  origin: string;
  close: () => void;
  refresh: () => Promise<unknown>;
}) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState(false);
  const active = useRef(false);
  async function discard() {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setProblem(false);
    try {
      await discardReturned(status);
      await refresh();
      close();
    } catch {
      setProblem(true);
    } finally {
      active.current = false;
      setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !pending) close();
      }}
    >
      <DialogContent showClose={false} className="inset-x-4 gap-4 sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Discard returned changes?</DialogTitle>
          <DialogDescription>This permanently closes the remaining server review.</DialogDescription>
        </DialogHeader>
        {problem ? (
          <p role="alert">
            Discard could not be confirmed. Check the current server status before trying again.
          </p>
        ) : null}
        <DiscardWarning origin={origin} status={status} confirm={discard} cancel={close} pending={pending} />
      </DialogContent>
    </Dialog>
  );
}

type ReviewProps = {
  context: ReviewContext;
  bridge: ReviewBridge;
  revision: number;
  close: () => void;
  refresh: () => Promise<unknown>;
  synced: boolean;
};
type State = {
  preview: FolderComparison;
  current: string;
  file?: FolderComparisonFile;
  choices: Map<string, FolderSelectionChoice>;
  viewed: Set<string>;
};
const inspectable = (status: string) => status === "ready" || status === "conflict";
export function FolderChangeReview({ context, bridge, revision, close, refresh, synced }: ReviewProps) {
  const [state, setState] = useState<State>();
  const [result, setResult] = useState<FolderAppliedSelection>();
  const [applying, setApplying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");

  const [now, setNow] = useState(context.now);
  const [request, setRequest] = useState({ preferred: "" });
  const running = useRef(false);
  const epoch = useRef(0);
  const { scope, status } = context;
  const preview = state?.preview;
  const selected = state?.current;
  const item = preview?.items.find((i) => i.itemId === selected);
  const active = !!state && !result && !applying;
  // Only one current file lives in this component. Neither previews nor file
  // bytes enter the query cache, URL or persisted session state.
  const reset = useCallback((message: string) => {
    epoch.current++;
    setState(undefined);
    setProblem(message);
    setNotice("");
    setResult(undefined);
  }, []);
  const again = () => {
    if (running.current) return;
    setRequest({ preferred: selected ?? "" });
    reset("");
  };
  useEffect(() => {
    const id = ++epoch.current;
    async function load() {
      if (epoch.current !== id) return;
      const comparison = await loadComparison(context, bridge);
      if (epoch.current !== id) return;
      const preferred =
        comparison.items.find((i) => i.itemId === request.preferred && inspectable(i.status)) ??
        comparison.items.find((i) => inspectable(i.status)) ??
        comparison.items[0]!;
      setState({ preview: comparison, current: preferred.itemId, choices: new Map(), viewed: new Set() });
      setNow(context.now());
    }
    void Promise.resolve()
      .then(load)
      .catch((error) => {
        if (epoch.current === id) {
          reset(reviewProblem(error));
          void refresh();
        }
      });
    return () => {
      epoch.current++;
    };
  }, [context, bridge, request, reset, refresh]);
  useEffect(() => {
    if (!preview || !selected || !item || !inspectable(item.status) || !active) return;
    const seq = epoch.current;
    let cancelled = false;
    void loadDetail(context, bridge, preview, selected)
      .then((file) => {
        if (cancelled || seq !== epoch.current) return;
        setState((prev) =>
          prev && prev.preview === preview && prev.current === selected
            ? { ...prev, file, viewed: new Set(prev.viewed).add(selected) }
            : prev,
        );
      })
      .catch((error) => {
        if (!cancelled && seq === epoch.current) reset(reviewProblem(error));
      });
    return () => {
      cancelled = true;
    };
  }, [context, bridge, preview, selected, item, active, reset]);
  useEffect(() => {
    if (!preview || !active) return;
    const tick = () => {
      const time = context.now();
      setNow(time);
      if (time >= preview.validUntil && !running.current) reset(reviewProblem(new ReviewError("expired")));
    };
    const timer = setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [preview, active, context, reset]);
  function select(current: string) {
    if (running.current) return;
    setNotice("");
    setState((prev) => (prev && prev.current !== current ? { ...prev, current, file: undefined } : prev));
  }
  function choose(choice: FolderSelectionChoice | null) {
    if (running.current) return;
    setState((prev) => {
      if (!prev?.file || prev.file.itemId !== prev.current) return prev;
      const choices = new Map(prev.choices);
      if (choice) choices.set(prev.current, choice);
      else choices.delete(prev.current);
      return { ...prev, choices };
    });
  }
  async function apply() {
    if (!state || running.current || result) return;
    const seq = epoch.current;
    running.current = true;
    setApplying(true);
    setNotice("");
    setProblem("");
    try {
      const applied = await confirmSelection(
        context,
        bridge,
        state.preview,
        state.choices,
        state.viewed,
        () => seq === epoch.current,
      );
      if (seq !== epoch.current) return;
      setResult(applied);
      setState({ ...state, file: undefined });
      setNotice("");
    } catch (error) {
      if (seq !== epoch.current) return;
      if (error instanceof ReviewError && error.code === "cancelled") setNotice(reviewProblem(error));
      else
        reset(
          error instanceof ReviewError
            ? reviewProblem(error)
            : "Checking applied files. Reconnect and compare again before making any further changes.",
        );
    } finally {
      running.current = false;
      setApplying(false);
      setCancelling(false);
      void refresh();
    }
  }
  async function stop() {
    if (!preview || !running.current || cancelling) return;
    setCancelling(true);
    try {
      await interruptSelection(bridge, preview);
    } catch {
      if (running.current) {
        setCancelling(false);
        setNotice("Cancellation could not be confirmed. Wait for the result or check the saved files.");
      }
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) close();
      }}
    >
      <DialogContent
        className="inset-x-4 max-h-[calc(100dvh-2rem)] min-w-0 gap-3 overflow-hidden p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:w-[calc(100vw-2rem)] sm:max-w-[1120px]"
        data-testid="folder-change-review"
      >
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {result ? "Application results" : "Review changes"}
            {preview ? " · " + preview.alias : ""}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            Baseline <code>{status.baseline.slice(0, 12)}</code> · generation {status.generation}
            {preview ? (
              <>
                {" "}
                · Returned{" "}
                <time dateTime={preview.createdAt}>{dateTimeText(new Date(preview.createdAt))}</time>
              </>
            ) : null}
            {status.expiresAt ? (
              <>
                {" "}
                · Server expiry{" "}
                <time dateTime={status.expiresAt}>{dateTimeText(new Date(status.expiresAt))}</time>
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="text-sm">
          {notice ? (
            <p role="status" className="mb-2">
              {notice}
            </p>
          ) : null}
          {problem ? (
            <div className="grid justify-items-start gap-3">
              <p role="alert">{problem}</p>
              <Button className="min-h-11" variant="outline" onClick={again}>
                Compare again
              </Button>
            </div>
          ) : !preview || !state || !item ? (
            <p role="status">Checking the baseline and saved files…</p>
          ) : result ? (
            <FolderApplyStatus
              preview={preview}
              result={result}
              synced={synced}
              compare={again}
              recovery={
                <FolderRecovery
                  scope={scope}
                  folderId={status.folderId}
                  revision={revision}
                  alias={preview.alias}
                />
              }
            />
          ) : applying ? (
            <p>
              Files are checked before each change. Closing this window leaves the confirmed operation
              running.
            </p>
          ) : (
            <div className="grid min-w-0 items-start gap-3 md:grid-cols-[minmax(180px,24%)_minmax(0,1fr)]">
              <ComparisonRows
                preview={preview}
                current={state.current}
                choices={state.choices}
                onSelect={select}
              />
              <div className="grid min-w-0 gap-3">
                <h3 className="wrap-anywhere font-medium" aria-live="polite">
                  {changeName(item.change)}
                </h3>
                {inspectable(item.status) ? (
                  state.file ? (
                    <ReviewPanes key={state.current} item={item} file={state.file} />
                  ) : (
                    <p role="status">Checking the complete file…</p>
                  )
                ) : null}
                <FolderConflict
                  key={item.itemId}
                  item={item}
                  choice={state.choices.get(item.itemId)}
                  enabled={!!state.file}
                  choose={choose}
                  compare={again}
                />
              </div>
            </div>
          )}
        </DialogBody>
        {state && !result ? (
          <ApplyControls
            preview={state.preview}
            choices={state.choices}
            viewed={state.viewed}
            now={now}
            apply={apply}
            pending={applying}
            cancelling={cancelling}
            cancel={stop}
            blocked={!!item && inspectable(item.status) && !state.file}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

type OpenReview = { context: ReviewContext; revision: number };
export function FolderReviewActions({
  status,
  origin,
  now,
}: {
  status: FolderSessionStatus;
  origin: string;
  now: number;
}) {
  const { ownerId, organizationId, ready, refresh, sessions } = useFolderStatus();
  const bridge = useDesktop();
  const trigger = useRef<HTMLElement | null>(null);
  const [review, setReview] = useState<OpenReview>();
  const [discard, setDiscard] = useState<string>();
  const deviceId = status.originDeviceId;
  const pending =
    status.phase === "released" &&
    !!status.releasedAt &&
    status.disposition === "pending" &&
    !!status.resultId &&
    !!status.expiresAt &&
    Date.parse(status.expiresAt) > now;
  const scope = useMemo(
    () => (ownerId && organizationId ? { ownerId, organizationId, deviceId } : null),
    [ownerId, organizationId, deviceId],
  );
  const key = [...snapshotKey(organizationId ?? "", ownerId ?? ""), "pending", deviceId];
  const results = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => pendingReviews(deviceId, signal),
    enabled: ready && !!scope && pending,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: "always",
    refetchInterval: pending ? 60000 : false,
  });
  const device = useQuery({
    queryKey: [...key, "source"],
    enabled: !!(ready && scope && bridge?.localFolderDevice && (pending || review)),
    queryFn: async () => {
      const data = FolderDevice.safeParse(await bridge?.localFolderDevice?.());
      return scope && data.success && folderIdentityMatches(scope, data.data) && data.data.connected
        ? data.data.local
        : null;
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: "always",
    refetchInterval: review ? 10000 : pending ? 30000 : false,
  });
  const local = ((!device.isError && device.data) || []).find(
    (f) => f.folderId === status.folderId && f.ready && !f.pendingSync,
  );
  const row = ready && !results.isError ? pendingReview(status, results.data) : null;
  const capable = !!(
    bridge?.compareFolderResult &&
    bridge.compareFolderFile &&
    bridge.applyFolderSelection &&
    bridge.stopFolderSelection
  );
  const owned = !!(ready && scope && local && capable);
  const busy = sessions.some(
    (r) => r.folderId === status.folderId && r.originDeviceId === deviceId && sourceHeld(r),
  );
  const canReview = !!row && owned && !busy;
  const synced = status.disposition === "applied";
  const valid =
    !!review &&
    owned &&
    !!scope &&
    folderIdentityMatches(review.context.scope, scope) &&
    local?.revision === review.revision &&
    status.preparationId === review.context.status.preparationId &&
    status.baseline === review.context.status.baseline &&
    status.generation === review.context.status.generation &&
    ((pending && status.resultId === review.context.status.resultId) || synced);
  const canDiscard = !!row && pending && discard === status.resultId;
  const update = results.refetch;
  const refreshBoth = useCallback(async () => {
    await refresh();
    await update();
  }, [refresh, update]);
  const close = useCallback(() => {
    setReview(undefined);
    setDiscard(undefined);
    const el = trigger.current;
    requestAnimationFrame(() => {
      if (el?.isConnected) el.focus();
    });
  }, []);
  useEffect(() => {
    if ((review && !valid) || (discard && !canDiscard)) close();
  }, [review, valid, discard, canDiscard, close]);
  if (!pending && !valid) return null;
  const remember = () => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  return (
    <>
      {pending ? (
        <div className="flex flex-wrap items-center gap-2">
          <FolderReviewEntry
            origin={origin}
            remaining={row?.remaining}
            canReview={canReview}
            open={() => {
              if (!scope || !local || !canReview) return;
              remember();
              setReview({ context: { scope, status, now: Date.now }, revision: local.revision });
            }}
          />
          {row ? (
            <Button
              variant="ghost"
              className="min-h-11 text-destructive"
              onClick={() => {
                remember();
                setDiscard(row.resultId);
              }}
            >
              Discard returned changes
            </Button>
          ) : null}
          {results.isError || device.isError ? (
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => {
                void refreshBoth();
                if (bridge) void device.refetch();
              }}
            >
              Retry status
            </Button>
          ) : null}
        </div>
      ) : null}
      {review && valid && bridge ? (
        <FolderChangeReview {...review} bridge={bridge} close={close} refresh={refreshBoth} synced={synced} />
      ) : null}
      {canDiscard ? (
        <DiscardDialog status={status} origin={origin} close={close} refresh={refreshBoth} />
      ) : null}
    </>
  );
}
