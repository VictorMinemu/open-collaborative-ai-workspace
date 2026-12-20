"use client";

import type { PersonalExportStatus } from "@ocw/contracts";
import { ArrowLeft, Download } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/config";
import { savePersonalCopy } from "@/lib/personal-export-download";
import {
  cancelExport,
  currentExport,
  type ExportChoices,
  exportSelection,
  initialCategories,
  prepareExport,
  requestKey,
} from "@/lib/personal-export-queries";
import { useMe } from "@/lib/queries";
import { ExportSelection } from "./export-selection";
import { CopyStatus } from "./export-status";

export { CopyStatus, ExportSelection };

const inset = "mx-auto grid w-full max-w-3xl gap-4 px-4 py-6 text-sm sm:px-6 sm:py-8";
const conflict = "The selection or copy changed. Review the latest details.";
const noAccess = (error: unknown) => isApiError(error, 401) || isApiError(error, 403);
type Operation = "prepare" | "remove" | "download";

function AccountCopy({ close }: { close: () => void }) {
  const installed = !!useRuntimeConfig().workspace;
  const heading = useRef<HTMLHeadingElement>(null);
  const [categories, setCategories] = useState(initialCategories);
  const [selected, setSelected] = useState<ExportChoices | null>(null);
  const [latest, setLatest] = useState<PersonalExportStatus | null>(null);
  const [checked, setChecked] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limited, setLimited] = useState(false);
  const [requested, setRequested] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const action = useRef<AbortController | null>(null);
  const status = useRef<AbortController | null>(null);
  const form = useRef<AbortController | null>(null);
  const denied = useCallback(() => {
    action.current?.abort();
    status.current?.abort();
    form.current?.abort();
    key.current = null;
    action.current = null;
    setError("This account is no longer available. Check your session.");
    setChecked(false);
    setBusy(false);
    setLatest(null);
    setSelected(null);
    setRequested(null);
  }, []);
  const refresh = useCallback(
    async (conflictedCopy?: string) => {
      if (action.current || document.hidden) return;
      status.current?.abort();
      const controller = new AbortController();
      status.current = controller;
      try {
        const result = await currentExport(controller.signal);
        if (controller.signal.aborted) return;
        setLatest(result.latest);
        setChecked(true);
        if (result.latest?.status !== "ready") setRequested(null);
        // A confirmed terminal state supplies the specific explanation. Keep
        // unrelated errors, including a conflict preparing a new selection.
        const ended = result.latest && result.latest.id === conflictedCopy && "reason" in result.latest;
        setError((message) => (message === unavailable || (ended && message === conflict) ? null : message));
      } catch (e) {
        if (controller.signal.aborted) return;
        if (noAccess(e)) return denied();
        setChecked(false);
        setError(unavailable);
      } finally {
        if (status.current === controller) status.current = null;
      }
    },
    [denied],
  );
  useEffect(() => {
    heading.current?.focus();
    void refresh();
    const check = () => {
      if (!document.hidden) void refresh();
    };
    window.addEventListener("online", check);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("online", check);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      status.current?.abort();
      action.current?.abort();
      form.current?.abort();
    };
  }, [refresh]);
  useEffect(() => {
    if (!latest || "reason" in latest || busy || !checked) return;
    const active =
      latest.status !== "ready" ||
      latest.transfer === "started" ||
      latest.transfer === "claimed" ||
      (requested === latest.id && !latest.transfer);
    const delay = active ? 3000 : Math.min(30000, Math.max(1000, Date.parse(latest.expiresAt) - Date.now()));
    const timer = window.setInterval(() => {
      if (!status.current) void refresh();
    }, delay);
    return () => window.clearInterval(timer);
  }, [latest, requested, busy, checked, refresh]);
  function edit() {
    key.current = null;
    setError(null);
    setLimited(false);
  }
  async function run(operation: Operation) {
    if (!checked || action.current || document.hidden) return;
    const selection = exportSelection(categories, selected);
    if (operation === "prepare" && (!selection || (latest && !("reason" in latest)))) return;
    status.current?.abort();
    const controller = new AbortController(),
      signal = controller.signal;
    action.current = controller;
    setBusy(true);
    setError(null);
    setRequested(null);
    let recheck = false;
    let conflictedCopy: string | undefined;
    try {
      if (operation === "prepare" && selection) {
        key.current ??= requestKey();
        const response = await prepareExport({ ...selection, idempotencyKey: key.current }, signal);
        if (signal.aborted) return;
        setLatest(response);
        setSelected(null);
        edit();
      } else if (operation === "remove" && latest) {
        const response = await cancelExport(latest.id, signal);
        if (signal.aborted) return;
        form.current?.abort();
        setLatest(response);
        edit();
      } else if (operation === "download" && latest?.status === "ready") {
        form.current?.abort();
        form.current = controller;
        await savePersonalCopy(latest, signal);
        if (signal.aborted) return;
        setRequested(latest.id);
        recheck = true;
      }
    } catch (e) {
      if (signal.aborted) return;
      if (operation === "download" && installed && e instanceof DOMException && e.name === "AbortError")
        return;
      if (noAccess(e)) return denied();
      if (isApiError(e, 413) && operation === "prepare") {
        setLimited(true);
        return;
      }
      if (isApiError(e, 409) && operation !== "prepare") conflictedCopy = latest?.id;
      setError(
        isApiError(e, 429)
          ? "Too many requests. Wait before trying again."
          : isApiError(e, 409)
            ? conflict
            : operation === "download"
              ? installed
                ? "The ZIP could not be saved. Check the copy and choose a new filename."
                : "The download could not start. Check your browser and try again."
              : "The request could not be confirmed. Check the current status.",
      );
      recheck = true;
    } finally {
      if (action.current === controller) {
        action.current = null;
        setBusy(false);
        if (recheck) void refresh(conflictedCopy);
      }
    }
  }
  return (
    <section className={inset} aria-labelledby="personal-export-heading" aria-busy={busy}>
      <div>
        <Button variant="ghost" onClick={close} className="-ml-2 max-lg:min-h-11">
          <ArrowLeft aria-hidden />
          Profile
        </Button>
      </div>
      <h2 tabIndex={-1} className="font-semibold text-lg outline-none" id="personal-export-heading">
        Download my data
      </h2>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      {!checked ? (
        error ? (
          <div>
            <Button variant="outline" className="max-lg:min-h-11" onClick={() => void refresh()}>
              Check status
            </Button>
          </div>
        ) : (
          <p role="status">Checking your account…</p>
        )
      ) : (
        <>
          {latest ? (
            <CopyStatus
              value={latest}
              busy={busy}
              requested={requested === latest.id}
              installed={installed}
              download={() => void run("download")}
              cancel={() => void run("remove")}
            />
          ) : null}
          {!latest || "reason" in latest ? (
            <ExportSelection
              categories={categories}
              update={(value) => {
                edit();
                setCategories(value);
              }}
              selected={selected}
              select={(value) => {
                edit();
                setSelected(value);
              }}
              limited={limited || (latest?.status === "failed" && latest.reason === "too_large")}
              busy={busy}
              onRequest={() => void run("prepare")}
              onDenied={denied}
            />
          ) : null}
        </>
      )}
    </section>
  );
}
const unavailable = "We couldn’t check your copy. Try again when you’re connected.";

function ProfileSections({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <div hidden={open}>
        {children}
        <div className={inset}>
          <h2 className="font-medium text-base">Personal data</h2>
          <p className="text-muted-foreground">
            Prepare a private copy of your eligible notes, files, tasks and skills.
          </p>
          <div>
            <Button ref={trigger} variant="outline" className="max-lg:min-h-11" onClick={() => setOpen(true)}>
              <Download aria-hidden />
              Download my data
            </Button>
          </div>
        </div>
      </div>
      {open ? (
        <AccountCopy
          close={() => {
            setOpen(false);
            requestAnimationFrame(() => trigger.current?.focus());
          }}
        />
      ) : null}
    </>
  );
}
export function PersonalExportPanel({ children }: { children: ReactNode }) {
  const me = useMe({ enabled: false });
  const current = me.isError ? null : me.data;
  if (!current) return children;
  return (
    <ProfileSections key={current.sessionId + current.organization.id + current.user.id}>
      {children}
    </ProfileSections>
  );
}
