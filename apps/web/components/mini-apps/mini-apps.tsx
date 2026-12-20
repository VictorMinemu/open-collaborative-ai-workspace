"use client";

import { HealthResponse, miniAppSample, workspaceViewerKey } from "@ocw/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { useRuntimeConfig } from "@/lib/config";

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

export function MiniApps({ viewer }: { viewer: string | null }) {
  const origin = useVerifiedViewer(viewer);
  const [checking, setChecking] = useState(false);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="Mini apps" description="Published apps and private drafts" />
      <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 sm:p-6">
        {origin && !checking && <MiniAppList />}
        <ViewerCheck key={origin ?? "checking"} origin={origin} onDisplay={setChecking} />
      </div>
    </div>
  );
}
