"use client";

import {
  Id,
  miniAppLimits as limits,
  type MiniAppChange,
  type MiniAppDetails,
  type MiniAppRow,
} from "@ocw/contracts";
import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { isApiError } from "@/lib/api";
import { getRuntimeConfig, useRuntimeConfig } from "@/lib/config";
import type { LiveMiniApp, LostMount } from "@/lib/mini-app-mount";
import { openLiveApp, useAppDetails } from "@/lib/mini-app-queries";
import { useMe } from "@/lib/queries";
import { miniAppConnection, useRealtime, useRealtimeStatus } from "@/lib/realtime";
import { ConfirmChange, useConfirmChange } from "./confirm-change";
import { MiniAppExport } from "./mini-app-export";
import { MiniAppFrame } from "./mini-app-frame";
import { audienceLabel } from "./mini-app-list";
import { type AccessFeedback, MiniAppShareDialog, type SavedAccess } from "./mini-app-share-dialog";
import { useVerifiedViewer } from "./mini-apps";
import { ReviewUnavailable } from "./private-review";
import { ReleaseHistory, Unpublish } from "./release-history";

type Reason = LostMount | "quota" | "conflict" | "invalid";
const messages = {
  unavailable: "This app is unavailable.",
  offline: "Connection lost. Reconnect to open the app again.",
  changed: "A new version is available.",
  quota: "This change exceeds the app limit.",
  conflict: "Someone saved changes first.",
  invalid: "Check your entries.",
};
export function PanelStatus({ reason, retry }: { reason: Reason; retry: () => void }) {
  const label = {
    unavailable: "Try again",
    offline: "Try again",
    changed: "Review version",
    quota: "Edit entry",
    conflict: "Review latest",
    invalid: "Edit entry",
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <p role="alert">{messages[reason]}</p>
      <Button variant="outline" className="min-h-11" onClick={retry}>
        {label[reason]}
      </Button>
    </div>
  );
}
type Conflict = {
  change: Exclude<MiniAppChange, { op: "ocw.db.create" }>;
  current?: MiniAppRow;
  show: boolean;
};
function Compare({ conflict, live, close }: { conflict: Conflict; live: LiveMiniApp; close: () => void }) {
  const { change, current } = conflict;
  const projection = live.snapshot.collections.find((c) => c.alias === change.alias);
  return (
    <Dialog
      open
      onOpenChange={(active) => {
        if (!active) close();
      }}
    >
      <DialogContent className="max-h-[92dvh] min-w-0 overflow-y-auto">
        <DialogTitle>Someone saved changes first.</DialogTitle>
        <DialogDescription>
          {current
            ? "Compare the latest values with your entries. Review the latest version in the app before editing again."
            : "The latest entry is unavailable. No changes were applied."}
        </DialogDescription>
        {current && (
          <section className="grid min-w-0 gap-2 text-sm">
            <h3 className="font-medium">
              {projection?.label} · Version {current.version}
            </h3>
            <dl className="divide-y">
              {projection?.fields.map((f) => {
                const latest = current.values[f.id];
                const proposed = change.op === "ocw.db.update" ? change.values[f.id] : undefined;
                const clear = change.op === "ocw.db.update" && change.unset.includes(f.id);
                if (latest === undefined && proposed === undefined && !clear) return null;
                return (
                  <div key={f.id} className="min-w-0 space-y-1 py-2 wrap-anywhere">
                    <dt className="font-medium">{f.label}</dt>
                    <dd>Latest · {latest === undefined ? "No value" : String(latest)}</dd>
                    {(clear || proposed !== undefined) && (
                      <dd>Your entry · {clear ? "Clear value" : String(proposed)}</dd>
                    )}
                  </div>
                );
              })}
            </dl>
          </section>
        )}
        <DialogFooter>
          <Button className="min-h-11" onClick={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AppDescription({
  data,
  feedback,
  reload,
  open,
}: {
  data: MiniAppDetails;
  feedback: AccessFeedback;
  reload: () => void;
  open: () => void;
}) {
  const { summary, active, canOpen } = data;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto grid min-w-0 max-w-3xl gap-6">
        <section className="grid min-w-0 gap-3 text-sm">
          <h2 className="wrap-anywhere font-semibold text-xl">{summary.title}</h2>
          <p>
            {active ? audienceLabel[summary.audience] : "Withdrawn"} · Release {summary.number}
          </p>
          {active && data.collections.length > 0 && (
            <ul className="divide-y border-y">
              {data.collections.map((c) => (
                <li key={c.id} className="flex flex-wrap justify-between gap-2 py-3">
                  <span className="min-w-0 wrap-anywhere font-medium">{c.label}</span>
                  <span className="text-muted-foreground">
                    {c.recipient ? "Form submissions" : c.writable ? "Read and edit" : "Read only"}
                    {c.exportable && " · Export"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {active && !canOpen && <p>Managing this app does not grant access to its records.</p>}
          <div className="flex flex-wrap items-center gap-2">
            {active && canOpen && (
              <Button data-open-app className="min-h-11" onClick={open}>
                {summary.kind === "form" ? "Open form" : "Open app"}
              </Button>
            )}
            <MiniAppShareDialog data={data} {...feedback} />
            {active && summary.canPublish && <Unpublish scope={summary.scope} onChange={reload} />}
          </div>
        </section>
        {summary.canPublish && <ReleaseHistory appId={summary.scope.appId} />}
      </div>
    </div>
  );
}

type ReleaseProps = {
  data: MiniAppDetails;
  origin: string;
  reload: () => Promise<boolean>;
};

// The live mount and all its state must retire on every audience change.
// Only the previous access confirmation can survive the detail refetch.
// A change of principal, capability or release unmounts this parent too.
function ReleasePanel(props: ReleaseProps) {
  const [summary, setSummary] = useState<SavedAccess>();
  const revision = props.data.summary.audienceRevision;
  useLayoutEffect(() => {
    if (summary && revision > summary.view.audienceRevision) setSummary(undefined);
  }, [summary, revision]);
  return <Launch key={revision} {...props} feedback={{ summary, setSummary }} />;
}

function Launch({ data, origin, reload, feedback }: ReleaseProps & { feedback: AccessFeedback }) {
  const { summary } = data;
  const { scope } = summary;
  const { apiUrl } = useRuntimeConfig();
  const client = useRealtime();
  const [live, setLive] = useState<LiveMiniApp>();
  const [problem, setProblem] = useState<Reason>();
  const [conflict, setConflict] = useState<Conflict>();
  const [opening, setOpening] = useState(false);
  const [saved, setSaved] = useState<string>();
  const generation = useRef<AbortController | undefined>(undefined);
  const mounted = useRef<LiveMiniApp | undefined>(undefined);
  const rows = useRef(new Map<string, MiniAppRow[]>());
  const heading = useRef<HTMLSpanElement>(null);
  const root = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  const { pending, confirm, retry } = useConfirmChange(summary, (alias, id) =>
    rows.current.get(alias)?.find((row) => row.id === id),
  );
  function keep(alias: string, page: MiniAppRow[]) {
    rows.current.set(alias, page.slice(0, limits.pageRows));
  }
  function reset(reason?: LostMount, focus = false) {
    mounted.current?.close();
    mounted.current = undefined;
    generation.current?.abort();
    generation.current = undefined;
    rows.current.clear();
    setLive(undefined);
    setOpening(false);
    setSaved(undefined);
    setProblem(reason);
    setConflict(undefined);
    if (reason) void reload();
    // A message from the frame can arrive between commits. Restore focus only
    // after the frame has gone and the launch control is back in the tree.
    if (focus) restoreFocus.current = true;
  }
  useLayoutEffect(
    () => () => {
      mounted.current?.close();
      generation.current?.abort();
      rows.current.clear();
    },
    [],
  );
  useLayoutEffect(() => {
    if (live) {
      restoreFocus.current = false;
      heading.current?.focus();
    } else if (!opening && restoreFocus.current) {
      restoreFocus.current = false;
      const target = root.current?.querySelector<HTMLButtonElement>("[data-open-app]") ?? heading.current;
      target?.focus();
    }
  }, [live, opening]);
  async function begin() {
    if (generation.current || !data.active || !data.canOpen) return;
    if (!navigator.onLine || client?.status.getState().status !== "open") {
      setProblem("offline");
      return;
    }
    const controller = new AbortController();
    generation.current = controller;
    const { signal } = controller;
    const current = () =>
      generation.current === controller && !signal.aborted && getRuntimeConfig().apiUrl === apiUrl;
    feedback.setSummary(undefined);
    setOpening(true);
    setProblem(undefined);
    setSaved(undefined);
    const close = (reason: LostMount) => {
      if (current()) reset(reason, true);
    };
    window.addEventListener("pagehide", () => close("unavailable"), { signal });
    window.addEventListener("offline", () => close("offline"), { signal });
    try {
      const opened = await openLiveApp({
        current,
        confirm,
        retry,
        signal,
        scope,
        connect: miniAppConnection(client),
        closed: close,
        observed: keep,
        completed(change, result) {
          if (!current()) return;
          setSaved(undefined);
          setConflict(undefined);
          setProblem(undefined);
          if (result.kind === "saved")
            setSaved(summary.kind === "form" && change.op === "ocw.db.create" ? "Submitted" : "Saved");
          if (result.kind !== "error") return;
          if (result.code === "conflict" && change.op !== "ocw.db.create") {
            setConflict({ change, show: false });
            setProblem("conflict");
          } else if (result.code === "quota" || result.code === "invalid") setProblem(result.code);
        },
      });
      if (!current()) {
        opened.close();
        return;
      }
      for (const [alias, page] of Object.entries(opened.snapshot.pages)) keep(alias, page.rows);
      mounted.current = opened;
      setLive(opened);
      setOpening(false);
    } catch (error) {
      if (current())
        reset(isApiError(error, 409) ? "changed" : isApiError(error, 0) ? "offline" : "unavailable", true);
    }
  }
  async function review() {
    if (!live || !conflict) {
      setProblem(undefined);
      return;
    }
    const { alias, id } = conflict.change;
    try {
      const current = await live.latest(alias, id);
      if (!live.signal.aborted) setConflict({ ...conflict, show: true, ...(current ? { current } : {}) });
    } catch {
      if (!live.signal.aborted) reset("unavailable", true);
    }
  }
  const title = live ? summary.title : "Mini apps";
  return (
    <section ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        title={
          <span ref={heading} tabIndex={-1}>
            {title}
          </span>
        }
        description={
          live ? "Release " + summary.number + " · " + audienceLabel[summary.audience] : "App details"
        }
        actions={
          live || opening ? (
            <div className="flex flex-wrap gap-2">
              {live && (
                <MiniAppExport
                  data={data}
                  live={live}
                  reviewAccess={() => {
                    reset(undefined, true);
                    reload();
                  }}
                />
              )}
              <Button className="min-h-11" variant="outline" onClick={() => reset(undefined, true)}>
                Close
              </Button>
            </div>
          ) : (
            <Link
              className="inline-flex min-h-11 items-center text-primary-text text-sm underline"
              href="/mini-apps"
            >
              All mini apps
            </Link>
          )
        }
      />
      {opening ? (
        <p role="status" className="p-4 text-muted-foreground text-sm">
          Opening app…
        </p>
      ) : live ? (
        <div className="flex min-h-0 flex-1 flex-col p-2 sm:px-4">
          {problem && <PanelStatus reason={problem} retry={() => void review()} />}
          {saved && (
            <p role="status" className="text-sm text-success-text">
              {saved}
            </p>
          )}
          <MiniAppFrame
            title={"Mini app · " + title}
            origin={origin}
            mode="live"
            signal={live.signal}
            snapshot={live.snapshot}
            dispatch={live.dispatch}
            subscribe={live.subscribe}
            onClose={(value) => reset(value === "failed" ? "unavailable" : undefined, true)}
          />
          <ConfirmChange pending={pending} />
          {conflict?.show && (
            <Compare
              conflict={conflict}
              live={live}
              close={() => {
                setProblem(undefined);
                setConflict(undefined);
              }}
            />
          )}
        </div>
      ) : problem ? (
        <div className="p-4">
          <PanelStatus
            reason={problem}
            retry={() => {
              void reload().then((ok) => {
                if (ok) setProblem(undefined);
              });
            }}
          />
        </div>
      ) : (
        <AppDescription data={data} feedback={feedback} open={() => void begin()} reload={reload} />
      )}
    </section>
  );
}

export function MiniAppPanel({ appId, viewer }: { appId: string; viewer: string | null }) {
  const origin = useVerifiedViewer(viewer);
  const me = useMe().data;
  const { apiUrl } = useRuntimeConfig();
  const valid = Id.safeParse(appId).success;
  const q = useAppDetails(appId, valid && !!origin);
  const status = useRealtimeStatus();
  if (!valid) return <ReviewUnavailable reason="unavailable" />;
  if (origin === null) return <ReviewUnavailable reason="setup" />;
  if (q.isError || status === "closed" || status === "reconnecting") {
    return (
      <div className="p-4">
        <PanelStatus
          reason={isApiError(q.error, 0) || status !== "open" ? "offline" : "unavailable"}
          retry={() => void q.refetch()}
        />
      </div>
    );
  }
  if (!origin || !me || !q.data)
    return (
      <p role="status" className="p-4 text-sm">
        Checking access…
      </p>
    );
  const { summary } = q.data;
  const key = [
    apiUrl,
    me.sessionId,
    me.user.id,
    origin,
    summary.scope.appId,
    summary.scope.releaseId,
    summary.scope.generation,
    summary.canShare,
    !!q.data.grants,
    q.data.active,
  ].join("/");
  return (
    <ReleasePanel
      key={key}
      data={q.data}
      origin={origin}
      reload={async () => (await q.refetch()).isSuccess}
    />
  );
}
