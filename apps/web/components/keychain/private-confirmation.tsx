"use client";
import type { PrivateAction } from "@ocw/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isApiError } from "@/lib/api";
import { verifyPrivateAction } from "@/lib/private-actions";
import { useMe } from "@/lib/queries";

export function PrivatePasswordField({ disabled }: { disabled: boolean }) {
  const id = useId();
  return (
    <label htmlFor={id} className="grid gap-1.5 text-sm font-medium">
      Current password
      <Input
        id={id}
        type="password"
        name="verification"
        required
        disabled={disabled}
        autoComplete="current-password"
        maxLength={1024}
        data-testid="private-password"
      />
    </label>
  );
}

export type PrivateChange = {
  action: PrivateAction;
  summary: string;
  onError?: (status: number) => void;
  apply: (proof: string, signal: AbortSignal) => Promise<void>;
};

/** Mount for one immutable selection. A tab change or identity switch cancels the pending operation. */
export function PrivateConfirmation({ change, onClose }: { change: PrivateChange; onClose: () => void }) {
  const me = useMe({ enabled: false });
  const currentSession = me.data
    ? `${me.data.sessionId}:${me.data.organization.id}:${me.data.user.id}`
    : undefined;
  const [session] = useState(currentSession);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const current = useRef<AbortController | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const reset = () => {
      current.current?.abort();
      form.current?.reset();
    };
    const cancel = () => {
      reset();
      close.current();
    };
    const visibility = () => {
      if (document.hidden) cancel();
    };
    if (!session || currentSession !== session) {
      cancel();
      return;
    }
    const timer = window.setTimeout(cancel, 120_000);
    window.addEventListener("pagehide", cancel);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      reset();
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", cancel);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [session, currentSession]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (current.current || !session || currentSession !== session) return;
    const field = event.currentTarget.elements.namedItem("verification");
    if (!(field instanceof HTMLInputElement) || !field.value) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setError("");
    try {
      const verification = verifyPrivateAction(change.action, field.value, controller.signal);
      field.value = "";
      const proof = await verification;
      controller.signal.throwIfAborted();
      await change.apply(proof, controller.signal);
      if (!controller.signal.aborted) onClose();
    } catch (err) {
      if (!controller.signal.aborted) {
        if (change.onError) {
          change.onError(isApiError(err) ? err.status : 0);
          onClose();
          return;
        }
        if (isApiError(err) && err.status === 409) {
          onClose();
          return;
        }
        setError("Unable to confirm this change. Check your password and try again.");
      }
    } finally {
      current.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          current.current?.abort();
          form.current?.reset();
          onClose();
        }
      }}
    >
      <DialogContent data-testid="private-confirmation">
        <DialogHeader>
          <DialogTitle>Confirm this change</DialogTitle>
          <DialogDescription className="break-words">{change.summary}</DialogDescription>
        </DialogHeader>
        <form ref={form} onSubmit={submit} className="grid gap-4">
          <PrivatePasswordField disabled={busy} />
          {error ? (
            <p className="text-destructive text-sm" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter className="max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-background max-sm:py-1 max-sm:[&>button]:min-h-11">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                current.current?.abort();
                form.current?.reset();
                onClose();
              }}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Confirming…" : "Confirm"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
