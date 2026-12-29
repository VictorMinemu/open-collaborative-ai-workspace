"use client";

import { HealthResponse, miniAppSample, workspaceViewerKey } from "@ocw/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppsPage } from "@/components/apps/apps-page";
import { Button } from "@/components/ui/button";
import { useRuntimeConfig } from "@/lib/config";
import { useAppDrafts, useAppIndex } from "@/lib/mini-app-queries";
import { useCan } from "@/lib/permissions";

export function useVerifiedViewer(viewer: string | null) {
  const { apiUrl, workspace } = useRuntimeConfig();
  const owner = workspace?.viewer && workspaceViewerKey(workspace.viewer);
  const [verified, setVerified] = useState<{ apiUrl: string; owner?: string; viewer: string | null }>();
  useEffect(() => {
    const abort = new AbortController();
    setVerified(undefined);
    if (!viewer && !workspace) return;
    const check = workspace
      ? installedViewer(workspace)
      : fetch(`${apiUrl}/health`, {
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
          signal: abort.signal,
        })
          .then(async (r) => (r.ok ? HealthResponse.parse(await r.json()) : null))
          .then((data) => (data?.status === "ok" && data.appViewerOrigin === viewer ? viewer : null))
          .catch(() => null);
    void check.then((value) => {
      if (!abort.signal.aborted) setVerified({ apiUrl, owner, viewer: value });
    });
    return () => abort.abort();
  }, [apiUrl, viewer, workspace, owner]);
  if (!viewer && !workspace) return null;
  if (verified?.apiUrl !== apiUrl || verified.owner !== owner) return undefined;
  return workspace || verified.viewer === viewer || verified.viewer === null ? verified.viewer : undefined;
}

import { installedViewer, MiniAppFrame } from "./mini-app-frame";
import { MiniAppList } from "./mini-app-list";

export function ViewerCheck({
  origin,
  onDisplay,
}: {
  origin: string | null | undefined;
  onDisplay?: (active: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [example, setExample] = useState<0 | 1>(0);
  const sample = useMemo(() => miniAppSample(example), [example]);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (failed = false) => {
    setOpen(false);
    onDisplay?.(false);
    setUnavailable(failed);
    trigger.current?.focus();
  };
  return (
    <section
      aria-label="Viewer setup"
      className={
        open
          ? "flex min-h-0 flex-1 flex-col gap-3"
          : "flex shrink-0 flex-wrap items-center gap-2 border-t pt-3 text-sm"
      }
    >
      {origin === undefined ? (
        <p role="status">Checking viewer…</p>
      ) : origin === null ? (
        <p role="status">Mini apps need a separate viewer.</p>
      ) : (
        <>
          <Button
            ref={trigger}
            className="min-h-11 self-start"
            variant="outline"
            aria-expanded={open}
            onClick={() => {
              setOpen(true);
              onDisplay?.(true);
              setUnavailable(false);
              setExample(0);
            }}
          >
            Check viewer
          </Button>
          {unavailable && <p role="alert">This app is unavailable.</p>}
          {open && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 border-y py-1.5">
                <h2 className="font-semibold text-sm">Sample data</h2>
                <div className="order-last flex w-full items-center gap-1 sm:order-none sm:w-auto">
                  <Button
                    className="min-h-11"
                    aria-pressed={example === 0}
                    variant={example === 0 ? "secondary" : "ghost"}
                    onClick={() => setExample(0)}
                  >
                    Inspections
                  </Button>
                  <Button
                    className="min-h-11"
                    aria-pressed={example === 1}
                    variant={example === 1 ? "secondary" : "ghost"}
                    onClick={() => setExample(1)}
                  >
                    Contact form
                  </Button>
                </div>
                <Button variant="ghost" className="min-h-11" onClick={() => close()}>
                  Close viewer
                </Button>
              </div>
              <MiniAppFrame
                mode="sample"
                title="Mini app viewer check"
                origin={origin}
                snapshot={sample}
                onClose={(status) => close(status === "failed")}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** The apps made before ADR-0173. Nothing shows when there are none; only an administrator reads how to set them up. */
function OlderApps({ viewer }: { viewer: string | null }) {
  const origin = useVerifiedViewer(viewer);
  const [checking, setChecking] = useState(false);
  const admin = useCan("rule.manage");
  const index = useAppIndex(true);
  const drafts = useAppDrafts(!!index.data?.canDraft);
  const any = !!index.data?.apps.length || !!drafts.data?.drafts.length;
  if (!any && !(admin && origin)) return null;
  return (
    <section aria-label="Older mini apps" className="flex min-h-72 flex-1 flex-col gap-3 border-t pt-4">
      <h2 className="font-semibold text-sm">Older mini apps</h2>
      {any && !checking ? <MiniAppList /> : null}
      {any && origin === null ? (
        <p className="text-muted-foreground text-sm">
          {admin
            ? "These need an address of their own to open. Set OCW_APP_VIEWER_ORIGIN on the server."
            : "These cannot be opened right now. Ask an administrator."}
        </p>
      ) : null}
      {admin && origin ? <ViewerCheck key={origin} origin={origin} onDisplay={setChecking} /> : null}
    </section>
  );
}

export function MiniApps({ viewer }: { viewer: string | null }) {
  return <AppsPage older={<OlderApps viewer={viewer} />} />;
}
