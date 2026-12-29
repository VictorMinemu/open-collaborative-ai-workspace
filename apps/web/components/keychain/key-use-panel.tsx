"use client";
import {
  type ApprovalScope,
  type KeyUseGrant,
  type KeyUseRequest,
  type KeyUses,
  keyUseAction,
} from "@ocw/contracts";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { dateTimeText } from "@/lib/clock";
import { submitUse, useKeyUses } from "@/lib/key-use-queries";
import { type PrivateChange, PrivateConfirmation } from "./private-confirmation";

const labels = { once: "Once", task: "This task", hour: "One hour", always: "Until revoked" } as const;
const results = {
  pending: "Requested",
  granted: "Allowed",
  declined: "Declined",
  revoked: "Revoked",
  expired: "Expired",
  claimed: "Started",
  consumed: "Used",
  unknown: "Outcome unknown",
  failed: "Failed",
} as const;
const date = (value: string) => dateTimeText(new Date(value));
export function UseSummary({ row }: { row: KeyUseRequest | KeyUseGrant }) {
  return (
    <div className="min-w-0 space-y-1 break-words text-sm">
      <p>
        <strong>{row.item.name}</strong> · {row.agent.name}
        {row.helper ? ` with ${row.helper.name}` : ""}
      </p>
      <p className="[overflow-wrap:anywhere]">
        <span className="font-mono text-xs">{row.destination.operation}</span> {row.destination.origin}
      </p>
      {row.tainted ? (
        <p className="text-amber-800 dark:text-amber-300">
          This request follows outside content. Check the destination.
        </p>
      ) : null}
      {row.task ? (
        <p>
          Task {row.task.id.slice(0, 8)} · ends {date(row.task.expiresAt)}
        </p>
      ) : null}
      <p className="text-muted-foreground text-xs">
        {row.status === "granted" ? labels[row.scope] : "Pending"}
        {row.expiresAt ? ` · Expires ${date(row.expiresAt)}` : ""}
      </p>
    </div>
  );
}
export function UseChoices({
  row,
  scope,
  onSelect,
}: {
  row: KeyUseRequest;
  scope: ApprovalScope;
  onSelect: (s: ApprovalScope) => void;
}) {
  const name = useId();
  const choices: ApprovalScope[] = [
    "once",
    ...row.reusableScopes.filter(
      (s) => s !== "task" || (row.task !== null && Date.parse(row.task.expiresAt) > Date.now()),
    ),
  ];
  return (
    <fieldset className="grid gap-1">
      <legend className="mb-2 font-medium text-sm">Allow use of this key?</legend>
      {choices.map((value) => (
        <label key={value} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm md:min-h-8">
          <input type="radio" name={name} checked={scope === value} onChange={() => onSelect(value)} />
          {labels[value]}
        </label>
      ))}
      <p className="text-muted-foreground text-xs">
        Allowing key use does not approve the action. The usual action review still applies.
      </p>
    </fieldset>
  );
}
function Review({ row, refresh }: { row: KeyUseRequest | KeyUseGrant; refresh: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [scope, select] = useState<ApprovalScope>("once");
  const [change, confirm] = useState<PrivateChange | null>(null);
  const [busy, setBusy] = useState(false),
    [error, showError] = useState("");
  const granted = row.status === "granted";
  const expired = !!row.expiresAt && Date.parse(row.expiresAt) <= Date.now();
  const close = () => {
    setOpen(false);
    select("once");
    showError("");
  };
  async function end() {
    setBusy(true);
    try {
      if (granted) await submitUse(row.grantId, "revoke", refresh);
      else await submitUse(row.id, { decision: "decline", actionHash: row.actionHash }, refresh);
      close();
    } catch {
      showError("This changed. Check the updated request.");
    } finally {
      setBusy(false);
    }
  }
  async function allow() {
    if (granted || expired || busy || (scope !== "once" && !row.reusableScopes.includes(scope))) return;
    setBusy(true);
    try {
      const decision = { decision: "allow" as const, actionHash: row.actionHash, scope };
      const action = await keyUseAction(row.id, row.item.revision, row.actionHash, scope);
      close();
      confirm({
        action,
        summary: `${row.agent.name} may use ${row.item.name} for ${row.destination.operation} at ${row.destination.origin}. ${labels[scope]}.${row.helper ? ` Helper: ${row.helper.name}.` : ""}`,
        apply: (proof: string, signal: AbortSignal) => submitUse(row.id, decision, refresh, proof, signal),
      });
    } catch {
      showError("Unable to start verification.");
    } finally {
      setBusy(false);
    }
  }
  const label = granted ? "Revoke access" : "Review";
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <UseSummary row={row} />
      <Button variant="outline" className="min-h-11 md:min-h-8" onClick={() => setOpen(true)}>
        {label}
      </Button>
      <Dialog open={open} onOpenChange={(value) => (value ? setOpen(true) : close())}>
        <DialogContent className="max-h-[90dvh] overflow-auto">
          <DialogHeader>
            <DialogTitle>{granted ? "Revoke access?" : "Review key use"}</DialogTitle>
            <DialogDescription>
              {granted
                ? "Future uses will stop. An action already started may finish."
                : "Check who is asking and where the key will be sent."}
            </DialogDescription>
          </DialogHeader>
          <UseSummary row={row} />
          {granted ? null : <UseChoices row={row} scope={scope} onSelect={select} />}
          {error ? <p role="alert">{error}</p> : null}
          <DialogFooter className="max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-background max-sm:py-1 max-sm:[&>button]:min-h-11">
            <Button variant="outline" disabled={busy} onClick={close}>
              Cancel
            </Button>
            {expired ? (
              <Button onClick={() => void refresh()}>Refresh</Button>
            ) : (
              <>
                <Button
                  disabled={busy}
                  variant={granted ? "destructive" : "outline"}
                  onClick={() => void end()}
                >
                  {granted ? "Revoke access" : "Decline"}
                </Button>
                {granted ? null : (
                  <Button disabled={busy} onClick={() => void allow()}>
                    Allow use
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {change ? <PrivateConfirmation change={change} onClose={() => confirm(null)} /> : null}
    </li>
  );
}
function History({ rows }: { rows: KeyUses["history"] }) {
  return (
    <ol className="divide-y text-sm">
      {rows.map((row) => (
        <li className="grid gap-1 py-3" key={row.id}>
          <p>
            <strong>{results[row.result]}</strong> · {row.item?.name ?? "Removed key"}
            {row.agent ? ` · ${row.agent.name}` : ""}
            {row.scope ? ` · ${labels[row.scope]}` : ""}
          </p>
          <time className="text-muted-foreground text-xs" dateTime={row.at}>
            {date(row.at)}
          </time>
          {row.result === "unknown" ? (
            <p role="status">
              Check the destination’s activity before taking further action. This request will not retry.
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}
export function KeyUsePanel() {
  const { query, refresh, identity } = useKeyUses();
  const page = query.data?.pages[0];
  const expiry = page
    ? [...page.pending, ...page.allowed].reduce(
        (n, r) => Math.min(n, r.expiresAt ? Date.parse(r.expiresAt) : Infinity),
        Infinity,
      )
    : Infinity;
  useEffect(() => {
    if (Number.isFinite(expiry)) {
      const timer = setTimeout(
        () => void refresh(),
        Math.min(2147483647, Math.max(500, expiry - Date.now() + 50)),
      );
      return () => clearTimeout(timer);
    }
  }, [expiry, refresh]);
  if (query.isError)
    return (
      <div role="alert">
        Key use is unavailable.{" "}
        <Button variant="outline" onClick={() => void refresh()}>
          Retry
        </Button>
      </div>
    );
  if (!page) return null;
  const history = query.data?.pages.flatMap((p) => p.history) ?? [];
  return (
    <section className="grid min-w-0 gap-3" aria-labelledby="key-use-title" key={identity}>
      <h2 className="font-semibold text-[15px]" id="key-use-title">
        Key use
      </h2>
      <Tabs defaultValue="pending" variant="underline">
        <TabsList aria-label="Key use">
          <TabsTrigger value="pending">Pending ({page.pending.length})</TabsTrigger>
          <TabsTrigger value="allowed">Allowed ({page.allowed.length})</TabsTrigger>
          <TabsTrigger value="history">History ({page.total})</TabsTrigger>
        </TabsList>
        {(["pending", "allowed"] as const).map((tab) => (
          <TabsContent value={tab} key={tab}>
            {page[tab].length ? (
              <ul className="divide-y">
                {page[tab].map((row) => (
                  <Review key={row.id} row={row} refresh={refresh} />
                ))}
              </ul>
            ) : (
              <p className="py-4 text-muted-foreground text-sm">
                {tab === "pending" ? "No requests are waiting" : "No active permissions"}
              </p>
            )}
          </TabsContent>
        ))}
        <TabsContent value="history">
          {history.length ? (
            <History rows={history} />
          ) : (
            <p className="py-4 text-muted-foreground text-sm">No key activity yet</p>
          )}
          {query.hasNextPage ? (
            <Button
              variant="outline"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              Show older activity
            </Button>
          ) : null}
        </TabsContent>
      </Tabs>
    </section>
  );
}
