"use client";

import type {
  MiniAppChange,
  MiniAppProjection,
  MiniAppRow,
  MiniAppSummary,
  MiniAppValue,
} from "@ocw/contracts";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import type { ReviewChange } from "@/lib/mini-app-dispatch";
import { audienceLabel } from "./mini-app-list";

interface Proposal {
  kind: MiniAppSummary["kind"];
  title: string;
  audience: string;
  projection: MiniAppProjection;
  change: MiniAppChange;
  previous?: MiniAppRow | undefined;
}
function operationName(kind: Proposal["kind"], change: MiniAppChange) {
  if (change.op === "ocw.db.delete") return "Delete entry";
  return change.op === "ocw.db.create" && kind === "form" ? "Submit form" : "Save changes";
}
function visible(value: MiniAppValue) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}
export function ProposedChange({ title, audience, projection, kind, change, previous }: Proposal) {
  const remove = change.op === "ocw.db.delete",
    isForm = change.op === "ocw.db.create" && kind === "form";
  const values = remove ? previous?.values : change.values;
  const cleared = change.op === "ocw.db.update" ? change.unset : [];
  return (
    <div className="grid min-w-0 gap-3 text-sm">
      <div className="grid gap-1 wrap-anywhere">
        <p className="font-medium">
          {operationName(kind, change)} · {title}
        </p>
        <p>
          {projection.label}
          {change.op !== "ocw.db.create" && <> · Version {change.version}</>}
        </p>
        <p className="text-muted-foreground">{audience}</p>
        <p>
          {isForm
            ? "Only designated recipients can read this answer."
            : projection.mode === "personal"
              ? "Only you"
              : projection.mode === "edit_own"
                ? "Your entry · People with access can read it."
                : "Visible to people with access to this collection."}
        </p>
      </div>
      {remove && <p>This entry will be removed. Recovery of an older release will not bring it back.</p>}
      <dl className="min-w-0 divide-y rounded-lg border px-3">
        {projection.fields.map((field) => {
          const value = values?.[field.id],
            unset = cleared.includes(field.id);
          if (value === undefined && !unset) return null;
          const old = previous?.values[field.id];
          return (
            <div key={field.id} className="grid min-w-0 gap-1 py-2">
              <dt className="wrap-anywhere font-medium">{field.label}</dt>
              {old !== undefined && !remove && (
                <dd className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                  Current · {visible(old)}
                </dd>
              )}
              <dd className="whitespace-pre-wrap wrap-anywhere">
                {unset || value === undefined ? "Clear value" : visible(value)}
              </dd>
            </div>
          );
        })}
      </dl>
      {change.op !== "ocw.db.create" && (
        <details className="min-w-0 break-all text-muted-foreground text-xs">
          <summary className="cursor-pointer">Entry ID</summary>
          {change.id}
        </details>
      )}
    </div>
  );
}

type Pending = { proposal: Proposal; retry: boolean; resolve: (choice: boolean) => void };
export function ConfirmChange({ pending }: { pending: Pending | undefined }) {
  const cancel = useRef<HTMLButtonElement>(null);
  if (!pending) return null;
  const { proposal: change, resolve, retry } = pending;
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) resolve(false);
      }}
    >
      <DialogContent
        initialFocus={cancel}
        className="max-h-[92dvh] min-w-0 overflow-y-auto"
        showClose={false}
      >
        <DialogTitle>{retry ? "Check delivery" : "Confirm change"}</DialogTitle>
        <DialogDescription>
          {retry
            ? "The server did not confirm delivery. Retry only this exact request. A saved change will keep its original receipt."
            : "Check the destination and values before continuing."}
        </DialogDescription>
        <ProposedChange {...change} />
        <DialogFooter>
          <Button ref={cancel} className="min-h-11" variant="outline" onClick={() => resolve(false)}>
            Cancel
          </Button>
          <Button
            className="min-h-11"
            variant={change.change.op === "ocw.db.delete" ? "destructive" : "default"}
            onClick={() => resolve(true)}
          >
            {retry ? "Retry request" : operationName(change.kind, change.change)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function useConfirmChange(
  summary: MiniAppSummary,
  known: (alias: string, id: string) => MiniAppRow | undefined,
) {
  const [pending, setPending] = useState<Pending>();
  const active = useRef<Pending | undefined>(undefined);
  function prompt(retry: boolean): ReviewChange {
    return (change, projection, signal) =>
      new Promise((resolve) => {
        if (signal.aborted || active.current) return resolve(false);
        const previous = change.op === "ocw.db.create" ? undefined : known(projection.alias, change.id);
        const proposal: Proposal = {
          kind: summary.kind,
          title: summary.title,
          audience: audienceLabel[summary.audience],
          change,
          projection,
          previous:
            previous && change.op !== "ocw.db.create" && previous.version === change.version
              ? previous
              : undefined,
        };
        const cancel = () => answer(false);
        const answer = (choice: boolean) => {
          if (active.current?.proposal !== proposal) return;
          signal.removeEventListener("abort", cancel);
          active.current = undefined;
          setPending(undefined);
          resolve(choice && !signal.aborted);
        };
        const item = { proposal, retry, resolve: answer };
        signal.addEventListener("abort", cancel, { once: true });
        active.current = item;
        setPending(item);
      });
  }
  return { pending, confirm: prompt(false), retry: prompt(true) };
}
