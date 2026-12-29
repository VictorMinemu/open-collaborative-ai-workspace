"use client";

import { type DeviceGrantReview, normalizeUserCode, type PairingRequestView } from "@ocw/contracts";
import { CheckCircle2, CircleAlert, ShieldAlert, X } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useDevices, usePairingLookup } from "@/lib/workzone-queries";

/** The signed-in owner must check the machine, code, organization, intent and key before deciding. */
export const PLATFORM_LABEL: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

const NOT_FOUND =
  "This code is not valid or has expired. Check the code on the server, or run the command again.";

/** The words for every refusal the three pairing routes send (and the network failure). */
export function pairErrorText(err: unknown): string {
  if (isApiError(err) && !err.isNetwork) {
    if (err.status === 404) return NOT_FOUND;
    if (err.status === 409) return "This request was already approved or denied.";
    if (err.status === 403) return "You can't pair devices in this organization.";
    if (err.status === 429) return "Too many attempts. Wait a minute and try again.";
  }
  if (isApiError(err, 0)) return "Can't reach the server. Check that the API is running.";
  return "Couldn’t verify the pairing request. Check the device and try again.";
}

/** "just now", "2 min ago", "2 h ago": how long ago the server asked (a request lives 10 minutes). */
export function requestAge(iso: string, now: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

const TAP = "max-lg:h-11";

/** A pairing-code field and its Continue (the Server tab, and "try another code" after an error). */
export function PairCodeField({
  value,
  onChange,
  onSubmit,
  label = "Pairing code",
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (canonical: string) => void;
  label?: string;
}) {
  const canonical = normalizeUserCode(value);
  return (
    <form
      className="flex gap-2"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (canonical) onSubmit(canonical);
      }}
    >
      <Input
        aria-label={label}
        data-testid="pair-code-input"
        value={value}
        onChange={(e) => onChange(e.target.value.toUpperCase())}
        placeholder="XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        inputMode="text"
        maxLength={32}
        className={cn("min-w-0 flex-1 font-mono tracking-[0.12em] placeholder:tracking-[0.12em]", TAP)}
      />
      <Button type="submit" disabled={!canonical} data-testid="pair-code-continue" className={TAP}>
        Continue
      </Button>
    </form>
  );
}

function KeyReview({ review, organization }: { review: DeviceGrantReview; organization: string }) {
  return (
    <section className="grid min-w-0 gap-2 rounded-xl border p-3 text-sm" data-testid="pair-key-review">
      <h3 className="font-medium">
        {review.intent === "new"
          ? "Pair a new device"
          : review.intent === "upgrade"
            ? "Upgrade an existing device"
            : "Replace a lost key"}
      </h3>
      <dl className="grid min-w-0 gap-1 break-words">
        <dt className="text-muted-foreground">Organization</dt>
        <dd className="break-all" data-testid="pair-organization">
          {organization} <span className="text-muted-foreground text-xs">({review.organizationId})</span>
        </dd>
        <dt className="text-muted-foreground">Requesting machine</dt>
        <dd className="break-all" data-testid="pair-machine">
          <bdi>{review.machine.name}</bdi> · {review.clientId}
        </dd>
        {review.intent !== "new" ? (
          <>
            <dt className="text-muted-foreground">Current device</dt>
            <dd className="break-all" data-testid="pair-target">
              <bdi>{review.targetName}</bdi> ({review.deviceId})
            </dd>
            <dt className="text-muted-foreground">Key generation</dt>
            <dd data-testid="pair-generation">
              {review.generation} → {review.nextGeneration}
            </dd>
          </>
        ) : null}
      </dl>
      <details className="min-w-0 text-sm" data-testid="pair-key-details">
        <summary className="cursor-pointer text-muted-foreground">Key details (optional)</summary>
        <dl className="mt-2 grid min-w-0 gap-1 break-words">
          {review.intent === "replace_lost_key" ? (
            <>
              <dt className="text-muted-foreground">Previous key checksum</dt>
              <dd className="break-all font-mono text-xs" data-testid="pair-previous-key">
                {review.oldFingerprint}
              </dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">New key checksum</dt>
          <dd className="break-all font-mono text-xs" data-testid="pair-candidate-key">
            {review.fingerprint}
          </dd>
        </dl>
        <p className="mt-2 text-muted-foreground">
          Optional: the machine prints the same checksum if you want an extra check.
        </p>
      </details>
      {review.intent === "replace_lost_key" ? (
        <p className="font-medium" data-testid="pair-replacement-warning">
          Replacing the key immediately disconnects the previous client and invalidates its access. Your
          device keeps its ID and history.
        </p>
      ) : review.intent === "upgrade" ? (
        <p>The existing device keeps its ID. Its old sign-in stops working after upgrade.</p>
      ) : null}
    </section>
  );
}

/** The original machine stays visible separately from the display name the owner may choose. */
export function PairRequestDetails({
  request,
  now,
  name,
  onNameChange,
  organization = "",
}: {
  request: PairingRequestView;
  now: number;
  name: string;
  onNameChange: (name: string) => void;
  organization?: string;
}) {
  const nameId = useId();
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid justify-items-center gap-1.5 rounded-xl border bg-muted/40 px-4 py-5 text-center">
        <p
          data-testid="pair-request-code"
          className="break-all font-mono font-semibold text-3xl tracking-[0.18em]"
        >
          {request.userCode}
        </p>
        <p className="text-muted-foreground text-xs">Check that the server shows the same code</p>
      </div>

      {request.review ? <KeyReview review={request.review} organization={organization} /> : null}
      <div className="grid gap-2">
        <Label htmlFor={nameId}>Device name</Label>
        <Input
          id={nameId}
          data-testid="pair-request-name"
          value={name}
          maxLength={80}
          autoComplete="off"
          onChange={(e) => onNameChange(e.target.value)}
          aria-invalid={name.trim() === "" || undefined}
          className={TAP}
        />
      </div>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">Platform</dt>
        <dd data-testid="pair-request-platform">{PLATFORM_LABEL[request.platform] ?? request.platform}</dd>
        {request.requestIp ? (
          <>
            <dt className="text-muted-foreground">Request from</dt>
            <dd data-testid="pair-request-ip" className="break-all font-mono text-[13px]">
              {request.requestIp}
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Requested</dt>
        <dd data-testid="pair-request-age">{requestAge(request.requestedAt, now)}</dd>
        {request.runtimeVersion ? (
          <>
            <dt className="text-muted-foreground">Runtime</dt>
            <dd data-testid="pair-request-runtime" className="break-all">
              ocw-runtime {request.runtimeVersion}
            </dd>
          </>
        ) : null}
      </dl>

      <p className="flex gap-2.5 text-muted-foreground text-sm" data-testid="pair-request-warning">
        <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <span>
          Only approve a code you started yourself, on a computer you control.{" "}
          {request.review
            ? "Confirm the code and machine above."
            : "This older device does not provide a key checksum."}
        </span>
      </p>
    </div>
  );
}

type View = "loading" | "error" | "request" | "waiting" | "connected";
type PairDialogProps = {
  code: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  allowed: boolean;
  organization: string;
  onRetry: (code: string) => void;
  onConsumed: () => void;
};

export function PairApproveDialog(props: PairDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="pair-approve-dialog">
        {props.open ? <PairApproveContent {...props} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function PairApproveContent({
  code,
  allowed,
  organization,
  onOpenChange,
  onConsumed,
  onRetry,
}: PairDialogProps) {
  const onClose = () => onOpenChange(false);
  const [retry, setRetry] = useState("");
  const [name, setName] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [approved, setApproved] = useState<{ name: string; signed: boolean } | null>(null);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const baseline = useRef(new Set<string>());
  const submitted = useRef(false);
  const active = useRef(true);
  const devices = useDevices();
  const canonical = code ? normalizeUserCode(code) : null;
  const lookup = usePairingLookup(allowed && !approved && !failure ? canonical : null);
  const decision = lookup?.data;
  const request = decision?.request;

  useEffect(() => {
    active.current = true;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      active.current = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (request) setName(request.name);
  }, [request]);

  // A legacy enrollment has no binding receipt. Never identify a signed key by a matching display name.
  const connected =
    approved && !approved.signed
      ? devices.data?.find((d) => !d.revokedAt && !baseline.current.has(d.id) && d.name === approved.name)
      : undefined;
  const { refetch } = devices;
  useEffect(() => {
    if (!approved || connected) return;
    const timer = setInterval(() => void refetch(), 3000);
    return () => clearInterval(timer);
  }, [approved, connected, refetch]);
  const blocked = !!failure || !canonical || !!lookup?.error || devices.isError;
  const view: View = !allowed
    ? "error"
    : connected
      ? "connected"
      : approved
        ? "waiting"
        : blocked
          ? "error"
          : !decision || devices.isPending
            ? "loading"
            : decision.available(now)
              ? "request"
              : "error";
  const errorText = !allowed
    ? "You can't pair devices in this organization."
    : (failure ?? (lookup?.error ? pairErrorText(lookup.error) : NOT_FOUND));
  async function submit(action: "approve" | "deny") {
    const chosen = name.trim();
    if (
      !allowed ||
      submitted.current ||
      !decision ||
      !request ||
      view !== "request" ||
      (action === "approve" && !chosen)
    )
      return;
    submitted.current = true;
    setBusy(action);
    baseline.current = new Set(devices.data?.map((d) => d.id));
    try {
      await decision.decide(action, chosen);
      if (!active.current) return;
      if (action === "deny") {
        toast.success("Pairing denied");
        onClose();
      } else {
        setApproved({ name: chosen, signed: !!request.review });
        onConsumed();
      }
    } catch (err) {
      if (active.current) {
        setFailure(pairErrorText(err));
        onConsumed();
      }
    } finally {
      if (active.current) setBusy(null);
    }
  }
  const title =
    view === "connected"
      ? "Device connected"
      : request?.review || approved?.signed
        ? "Review device pairing"
        : "Pair a server";
  const description =
    view === "connected"
      ? "It is ready for Work Zone sessions."
      : view === "waiting"
        ? "The device finishes pairing on its next check. Confirm the result there."
        : view === "error"
          ? "Pair a computer that asked to join from its terminal."
          : "A computer asked to join your Work Zone devices.";

  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogBody className="grid min-w-0 grid-cols-1 gap-5">
        {view === "loading" ? (
          <div className="grid gap-5" aria-busy="true">
            <span className="sr-only">Loading the request</span>
            <Skeleton className="h-24 rounded-xl" />
            <Skeleton className="h-9" />
            <Skeleton className="h-20" />
          </div>
        ) : view === "error" ? (
          <div className="grid gap-4">
            <p
              role="alert"
              data-testid="pair-error"
              className="flex gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm"
            >
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
              <span>{errorText}</span>
            </p>
            {allowed && !isApiError(lookup?.error, 403) ? (
              <div className="grid gap-2">
                <p className="font-medium text-[13px]">Try another code</p>
                <PairCodeField value={retry} onChange={setRetry} onSubmit={onRetry} />
              </div>
            ) : null}
          </div>
        ) : view === "request" && request ? (
          <PairRequestDetails
            request={request}
            organization={organization}
            now={now}
            name={name}
            onNameChange={setName}
          />
        ) : view === "waiting" ? (
          <div
            className="flex flex-col items-center gap-3 py-6 text-center"
            data-testid="pair-approved"
            aria-live="polite"
          >
            {approved?.signed ? (
              <CheckCircle2 aria-hidden className="size-6 text-success" />
            ) : (
              <Spinner className="size-6 text-muted-foreground" />
            )}
            <p className="font-medium">
              {approved?.signed ? "Approved · finish on the device" : "Approved · waiting for the server"}
            </p>
            <p className="max-w-sm break-words text-muted-foreground text-sm">{approved?.name}</p>
          </div>
        ) : connected ? (
          <div
            className="flex flex-col items-center gap-3 py-6 text-center"
            data-testid="pair-connected"
            aria-live="polite"
          >
            <CheckCircle2 className="size-10 text-success" aria-hidden />
            <p className="max-w-full break-words font-medium" data-testid="pair-connected-name">
              {connected.name}
            </p>
            <p className="max-w-sm text-muted-foreground text-sm">
              Share it with members and teams from its card.
            </p>
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        {view === "request" ? (
          <>
            <Button
              variant="outline"
              onClick={() => void submit("deny")}
              disabled={!!busy}
              data-testid="pair-deny"
              className={cn("w-full sm:w-auto", TAP)}
            >
              {busy === "deny" ? <Spinner /> : <X />} Deny
            </Button>
            <Button
              onClick={() => void submit("approve")}
              disabled={!!busy || !name.trim()}
              data-testid="pair-approve"
              className={cn("w-full sm:w-auto", TAP)}
            >
              {busy === "approve" ? <Spinner /> : <CheckCircle2 />}{" "}
              {request?.review?.intent === "replace_lost_key"
                ? "Approve replacement"
                : request?.review?.intent === "upgrade"
                  ? "Approve upgrade"
                  : "Approve"}
            </Button>
          </>
        ) : view === "connected" ? (
          <Button onClick={onClose} data-testid="pair-done" className={cn("w-full sm:w-auto", TAP)}>
            Done
          </Button>
        ) : (
          <Button variant="outline" onClick={onClose} className={cn("w-full sm:w-auto", TAP)}>
            Close
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
