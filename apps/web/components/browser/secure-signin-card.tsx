"use client";

import {
  type PrivateMailboxChoice,
  type PrivateMailIntent,
  type PrivateSignInCommand,
  type PrivateSignInLink,
  type PrivateSignInOutcome,
  privateSignInAction,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { type PrivateChange, PrivateConfirmation } from "@/components/keychain/private-confirmation";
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
import { refreshCard } from "@/lib/card-queries";
import { dateTimeText } from "@/lib/clock";
import { useMe } from "@/lib/queries";
import { type PrivateService, secureSignIn, serviceChoices } from "@/lib/secure-signin";
import type { LiveBot } from "./live-store";

type Profile = PrivateService["profiles"][number];
type Stage = "private" | "factor" | "mail" | "waiting_mail" | "ready";
type Held = { operation: PrivateSignInCommand; profile: Profile; expiresAt: string };
const recovery = "Private sign-in ended. Ask for a new request.";
const permission = { recipient: "Shared with you", shared: "You share this sign-in", personal: "Only you" };
const expires = (at: string) => dateTimeText(new Date(at));

export function PrivateServiceChoices({
  service,
  busy,
  onChoose,
  onManual,
}: {
  service: PrivateService | null;
  busy: boolean;
  onChoose: (profile: Profile) => void;
  onManual: () => void;
}) {
  return (
    <div className="grid min-w-0 gap-3 text-sm">
      {service ? <p className="break-all font-medium">Verified service · {service.origin}</p> : null}
      {service?.profiles.length ? (
        service.profiles.map((profile) => (
          <Button
            type="button"
            key={profile.id}
            variant="outline"
            className="grid h-auto min-h-11 justify-start gap-1 whitespace-normal py-2 text-start"
            disabled={busy}
            onClick={() => onChoose(profile)}
          >
            <span className="break-words">{profile.alias}</span>
            <span className="text-muted-foreground text-xs">
              {permission[profile.access]} · Expires {expires(profile.expiresAt)}
            </span>
          </Button>
        ))
      ) : (
        <p>No saved sign-in is available here. You can sign in manually.</p>
      )}
      <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={onManual}>
        Take control manually
      </Button>
    </div>
  );
}

type Gesture = { mailbox?: PrivateMailboxChoice; answer?: string };
export function PrivateStep({
  stage,
  busy,
  mailboxes,
  onAction,
}: {
  stage: Stage;
  busy: boolean;
  mailboxes: PrivateMailboxChoice[];
  onAction: (input: Gesture) => void;
}) {
  const responseId = useId();
  if (stage === "factor") {
    function submit(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      event.stopPropagation();
      const field = event.currentTarget.elements.namedItem("response");
      if (busy || !(field instanceof HTMLInputElement) || !/^\d{8}$/.test(field.value)) return;
      const answer = field.value;
      field.value = "";
      onAction({ answer });
    }
    return (
      <form onSubmit={submit} className="grid gap-3">
        <label htmlFor={responseId} className="grid gap-2 text-sm">
          Second factor for this service
          <Input
            id={responseId}
            name="response"
            type="password"
            inputMode="numeric"
            pattern="[0-9]{8}"
            autoComplete="off"
            required
            disabled={busy}
            minLength={8}
            maxLength={8}
          />
        </label>
        <Button type="submit" className="min-h-11" disabled={busy}>
          Confirm the second factor
        </Button>
      </form>
    );
  }
  if (stage === "mail")
    return (
      <div className="grid gap-3 text-sm">
        <p>
          Choose your own mailbox to check one signed delivery for this sign-in. Sharing a sign-in never
          grants access to email.
        </p>
        {mailboxes.length ? (
          mailboxes.map((mailbox) => (
            <div className="grid gap-2" key={mailbox.id}>
              <p className="break-words font-medium">{mailbox.alias}</p>
              <Button
                type="button"
                className="min-h-11"
                disabled={busy}
                onClick={() => onAction({ mailbox })}
              >
                Approve this email check
              </Button>
            </div>
          ))
        ) : (
          <p>Your mailbox is unavailable. Cancel and open a new request for manual control.</p>
        )}
      </div>
    );
  return (
    <div className="grid gap-3 text-sm">
      {stage === "waiting_mail" ? (
        <p>Check only when the delivery has arrived. This check can run once.</p>
      ) : stage === "ready" ? (
        <p>Sign-in complete. The agent will resume in a clean window.</p>
      ) : null}
      <Button
        type="button"
        className="min-h-11 whitespace-normal"
        disabled={busy}
        onClick={() => onAction({})}
      >
        {stage === "private"
          ? "Continue with this sign-in"
          : stage === "waiting_mail"
            ? "Check delivery"
            : "Return control"}
      </Button>
    </div>
  );
}

/** This component replaces the live surface. Its local state belongs to exactly one tab and lease. */
export function SecureSignInCard({
  bot,
  host,
  link,
  close,
  manual,
}: {
  bot: LiveBot;
  host: string;
  link: PrivateSignInLink;
  close: () => void;
  manual: () => void;
}) {
  const { contextId, leaseId, messageId } = link;
  const qc = useQueryClient();
  const me = useMe({ enabled: false }).data;
  const identity = me ? `${me.sessionId}:${me.organization.id}:${me.user.id}` : undefined;
  const [session] = useState(identity);
  const [options, setOptions] = useState<PrivateService | null>();
  const [held, setHeld] = useState<Held | null>(null);
  const [stage, setStage] = useState<Stage>("private");
  const [mailboxes, setMailboxes] = useState<PrivateMailboxChoice[]>([]);
  const [change, setChange] = useState<PrivateChange | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const selection = useRef<PrivateMailIntent | null>(null);
  const active = useRef<PrivateSignInCommand | null>(null);
  const lifetime = useRef<AbortController | null>(null);

  function stop(error = false) {
    const controller = lifetime.current;
    if (!controller || controller.signal.aborted) return;
    controller.abort();
    if (active.current) void secureSignIn.cancel(active.current).catch(() => {});
    active.current = null;
    selection.current = null;
    close();
    if (error) toast(recovery);
  }
  const end = useRef(stop);
  end.current = stop;
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    lifetime.current = controller;
    function leave() {
      end.current(true);
    }
    function hide() {
      if (document.hidden) leave();
    }
    if (!session || identity !== session || document.hidden) {
      leave();
      return;
    }
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hide);
    void secureSignIn
      .options({ contextId, messageId, leaseId }, signal)
      .then((response) => {
        if (!signal.aborted) setOptions(serviceChoices(response, bot.id, host));
      })
      .catch(() => {
        if (!signal.aborted) leave();
      });
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hide);
      controller.abort();
      if (active.current) void secureSignIn.cancel(active.current).catch(() => {});
      active.current = null;
      selection.current = null;
    };
  }, [bot.id, host, contextId, messageId, leaseId, identity, session]);
  const deadline = held?.expiresAt;
  useEffect(() => {
    if (!deadline) return;
    const id = window.setTimeout(() => end.current(true), Math.max(0, Date.parse(deadline) - Date.now()));
    return () => window.clearTimeout(id);
  }, [deadline]);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || pending.current || change || !session || identity !== session) return;
    pending.current = true;
    setBusy(true);
    try {
      await action(signal);
    } catch {
      if (!signal.aborted) stop(true);
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  function choose(profile: Profile) {
    void run(async (signal) => {
      const input = { ...link, profileId: profile.id, expectedRevision: profile.revision };
      const result = await secureSignIn.hold(input, signal);
      signal.throwIfAborted();
      const operation = { ...input, generation: result.generation };
      active.current = operation;
      setHeld({ operation, profile, expiresAt: result.expiresAt });
      setOptions(null);
    });
  }
  function renew() {
    if (!held) return;
    void run(async (signal) => {
      const result = await secureSignIn.keep(held.operation, signal);
      signal.throwIfAborted();
      if (result.generation !== held.operation.generation) throw Error();
      setHeld({ ...held, expiresAt: result.expiresAt });
      if (stage === "mail") {
        const list = await secureSignIn.mailboxes(held.operation, signal);
        signal.throwIfAborted();
        setMailboxes(list.items);
      }
    });
  }
  async function advance(operation: PrivateSignInCommand, result: PrivateSignInOutcome, signal: AbortSignal) {
    signal.throwIfAborted();
    if (active.current !== operation) return;
    if (result.status === "complete") {
      active.current = null;
      stop();
      void refreshCard(qc, messageId);
      toast("Sign-in complete. Control returned.");
      return;
    }
    if (result.status === "cancelled" || result.status === "manual") {
      stop(true);
      return;
    }
    if (result.status === "mail") {
      const list = await secureSignIn.mailboxes(operation, signal);
      signal.throwIfAborted();
      setMailboxes(list.items);
    } else setMailboxes([]);
    setStage(result.status);
  }

  function act({ mailbox, answer }: Gesture) {
    if (!held) return;
    const { operation, profile } = held;
    void run(async (signal) => {
      if (stage === "ready") return advance(operation, await secureSignIn.finish(operation, signal), signal);
      if (stage === "waiting_mail") {
        if (!selection.current) throw Error();
        return advance(operation, await secureSignIn.verifyMail(selection.current, signal), signal);
      }
      const intent = stage === "private" ? "use" : stage;
      const action = await privateSignInAction(operation, intent, mailbox?.id, mailbox?.binding);
      signal.throwIfAborted();
      const summary = mailbox
        ? `Check one signed delivery in ${mailbox.alias} for https://${host} with ${profile.alias}.`
        : `${answer ? "Confirm the second factor for" : "Use"} ${profile.alias} at https://${host} for ${bot.name}.`;
      setChange({
        action,
        summary,
        onError: () => stop(true),
        apply: async (proof: string, verified: AbortSignal) => {
          if (signal.aborted || active.current !== operation || Date.parse(held.expiresAt) <= Date.now())
            throw Error();
          if (mailbox) {
            const selectionInput = { operation, mailboxId: mailbox.id, binding: mailbox.binding };
            selection.current = selectionInput;
            return advance(operation, await secureSignIn.mail(selectionInput, proof, verified), verified);
          }
          const result = answer
            ? await secureSignIn.factor(operation, answer, proof, verified)
            : await secureSignIn.use(operation, proof, verified);
          return advance(operation, result, verified);
        },
      });
    });
  }
  if (!session || identity !== session) return null;
  if (change) return <PrivateConfirmation change={change} onClose={() => setChange(null)} />;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) stop();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto" data-testid="secure-signin">
        <DialogHeader>
          <DialogTitle>Sign in privately</DialogTitle>
          <DialogDescription className="break-words">
            {bot.name} is waiting for your sign-in at {host}. Only you can see these choices.
          </DialogDescription>
        </DialogHeader>
        {held ? (
          <div className="grid min-w-0 gap-3 text-sm">
            <div className="grid gap-1 break-words">
              <p className="font-medium">
                {held.profile.alias} · {permission[held.profile.access]}
              </p>
              <p className="break-all">Verified service · https://{host}</p>
              <p>Sign-in expires {expires(held.profile.expiresAt)}</p>
              <p role="status">Private control until {expires(held.expiresAt)}</p>
            </div>
            <PrivateStep key={stage} stage={stage} busy={busy} mailboxes={mailboxes} onAction={act} />
          </div>
        ) : busy || options === undefined ? (
          <p role="status">{busy ? "Securing the browser" : "Checking available sign-ins…"}</p>
        ) : (
          <PrivateServiceChoices service={options} busy={busy} onChoose={choose} onManual={manual} />
        )}
        <DialogFooter>
          {held && stage !== "waiting_mail" ? (
            <Button className="min-h-11" type="button" variant="outline" disabled={busy} onClick={renew}>
              Keep control
            </Button>
          ) : null}
          <Button type="button" className="min-h-11" variant="outline" onClick={() => stop()}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
