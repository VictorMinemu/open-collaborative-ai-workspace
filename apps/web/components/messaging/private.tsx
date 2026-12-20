"use client";
import { type MessagingAccess, MessagingAccessSchema } from "@ocw/contracts";
import { AlertCircle, LoaderCircle, LockKeyhole, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, isApiError, type Schema } from "@/lib/api";
import { usePermissions } from "@/lib/permissions";
import { useMe } from "@/lib/queries";

export const root = "/api/v1/messaging";
export const accountPath = (id: string) => `${root}/accounts/${id}`;
export const selectClass =
  "block min-h-11 min-w-0 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring";
export const bodyClass = "grid min-w-0 gap-4 text-sm leading-5";
export const fieldClass = "grid min-w-0 gap-1.5 font-medium text-sm";
export const note = "font-normal text-muted-foreground text-sm";
export const actionClass =
  "min-h-11 h-auto w-fit max-w-full whitespace-normal disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 data-disabled:bg-muted data-disabled:text-muted-foreground data-disabled:opacity-100";
export const rowClass = "flex flex-wrap items-center gap-2";
export const sectionClass = "grid min-w-0 gap-4 border-t py-6";
type Area = "inbox" | "settings";
export const viewerKey = (org: string, user: string, session: string) => JSON.stringify([org, user, session]);
export const canOpen = (a: MessagingAccess, where: Area) =>
  where === "settings" ? a.manage : a.read || a.assign;
export type Issue = "denied" | "missing" | "changed" | "invalid" | "offline" | "expired" | "busy";
export function reasonFor(e: unknown): Issue {
  if (!isApiError(e)) return "offline";
  if (e.status === 401 || e.status === 403) return "denied";
  if (e.status === 404) return "missing";
  if (e.status === 400) return "invalid";
  if (e.status === 409) return e.code === "writer_busy" ? "busy" : "changed";
  return "offline";
}
const reasons: Record<Issue, string> = {
  denied: "You no longer have access.",
  missing: "This conversation or account is no longer available.",
  changed: "Another operator changed this account.",
  invalid: "Check the highlighted fields and your current permissions.",
  offline: "Could not reach messaging. Try again.",
  expired: "This code is no longer available.",
  busy: "A connection is already active. Wait for it to finish.",
};
export function Failure({ issue, retry, conflict }: { issue: Issue; retry?: () => void; conflict?: string }) {
  const Icon = issue === "denied" ? LockKeyhole : AlertCircle;
  return (
    <div className={rowClass} role="alert">
      <span className="flex min-w-0 items-start gap-2 text-sm">
        <Icon size={16} className="mt-0.5 shrink-0" aria-hidden />
        <span>{issue === "changed" && conflict ? conflict : reasons[issue]}</span>
      </span>
      {retry && issue !== "denied" && (
        <Button variant="outline" className={actionClass} onClick={retry}>
          <RefreshCw />
          {issue === "changed" ? "Review changes" : "Try again"}
        </Button>
      )}
    </div>
  );
}
export function Loading({ label = "Checking access…" }: { label?: string }) {
  return (
    <div role="status" className="flex items-center gap-2 py-4 text-muted-foreground text-sm">
      <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
      {label}
    </div>
  );
}

// Keep private payloads outside shared query state. Each revision gets a distinct request owner.
type Result<T> = { key: string; data?: T; issue?: Issue };
export function usePrivateQuery<T>(path: string | null, schema: Schema<T>, interval = 0, revision = 0) {
  const [result, setResult] = useState<Result<T>>();
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const reload = useCallback(() => {
    void refresh.current?.();
  }, []);
  const key = JSON.stringify([path, revision]);
  useEffect(() => {
    if (!path) {
      setResult(undefined);
      return;
    }
    let controller: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(timer);
      controller?.abort();
    };
    const read = async () => {
      clear();
      if (document.hidden) {
        setResult(undefined);
        return;
      }
      const next = new AbortController();
      controller = next;
      try {
        const data = await api.get(path, { schema, signal: next.signal });
        if (!next.signal.aborted) setResult({ key, data });
      } catch (e) {
        if (!next.signal.aborted) setResult({ key, issue: reasonFor(e) });
      } finally {
        if (interval && !next.signal.aborted) timer = setTimeout(read, interval);
      }
    };
    refresh.current = read;
    const hide = () => {
      clear();
      setResult(undefined);
    };
    void read();
    document.addEventListener("visibilitychange", read);
    window.addEventListener("focus", read);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", read);
    return () => {
      clear();
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("focus", read);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", read);
      refresh.current = null;
    };
  }, [key, path, interval, schema]);
  return { ...(result?.key === key ? result : {}), reload };
}
export function useAction() {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false),
    [issue, setIssue] = useState<Issue>();
  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setBusy(false);
  }, []);
  useEffect(() => {
    const close = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener("visibilitychange", close);
    window.addEventListener("pagehide", cancel);
    return () => {
      active.current?.abort();
      document.removeEventListener("visibilitychange", close);
      window.removeEventListener("pagehide", cancel);
    };
  }, [cancel]);
  async function run<T>(
    request: (signal: AbortSignal) => Promise<T>,
    accept: (response: T) => void,
    onFailure?: (err: unknown) => void,
  ) {
    if (active.current || document.hidden) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setIssue(undefined);
    try {
      const response = await request(controller.signal);
      if (!controller.signal.aborted) accept(response);
    } catch (e) {
      if (!controller.signal.aborted) {
        setIssue(reasonFor(e));
        onFailure?.(e);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  return { busy, issue, run, cancel };
}

function Authorized({
  area,
  name,
  children,
}: {
  area?: Area;
  name: string;
  children: (organization: string, access: MessagingAccess) => ReactNode;
}) {
  const q = usePrivateQuery(`${root}/access`, MessagingAccessSchema, 10000);
  if (q.issue) return <Failure issue={q.issue} retry={q.reload} />;
  if (!q.data) return <Loading />;
  if (area && !canOpen(q.data, area)) return <Failure issue="denied" />;
  return children(name, q.data);
}
export function MessagingGate({
  area,
  children,
}: {
  area?: Area;
  children: (organization: string, access: MessagingAccess) => ReactNode;
}) {
  const me = useMe({ enabled: false });
  const p = usePermissions();
  if (me.isError || p.isError)
    return (
      <Failure
        issue={reasonFor(me.error ?? p.error)}
        retry={() => {
          void me.refetch();
          void p.refetch();
        }}
      />
    );
  if (!me.data || !p.data) return <Loading />;
  const { organization, user, sessionId } = me.data;
  const can = (name: "messaging.manage" | "messaging.read" | "messaging.assign") =>
    p.data.permissions.includes(name);
  if (
    (area === "settings" && !can("messaging.manage")) ||
    (area === "inbox" && !can("messaging.assign") && !can("messaging.read"))
  )
    return <Failure issue="denied" />;
  return (
    <Authorized key={viewerKey(organization.id, user.id, sessionId)} area={area} name={organization.name}>
      {children}
    </Authorized>
  );
}
