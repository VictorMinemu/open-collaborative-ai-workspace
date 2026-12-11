"use client";

import {
  CONNECTOR_PROPOSAL_LIMITS,
  type ConnectorFindCandidate,
  type ConnectorOfferCandidate,
  type ConnectorProposal,
  type CreateConnectorProposalRequest,
  normalizeConnectorUrl,
  PROPOSAL_REFUSAL_CODES,
  type ProposalRefusalCode,
} from "@ocw/contracts";
import { Globe, Send } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { AUTH_WORDS, SourceBadge } from "@/components/chat/connector-offer-body";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { isApiError } from "@/lib/api";
import { useConnectorOfferAction, useCreateConnectorProposal } from "@/lib/bot-connector-queries";
import { cn } from "@/lib/utils";

/**
 * Propose a connector to the admins (07.26 D-27, C4 "one flow, many doors"; UI-SPEC § 6.4, § 7.1). From a card the
 * dialog shows a read-only summary of the chosen candidate and sends only the card's id, the candidate's index and the
 * note (the server reads the URL from the card it stored); from Settings › Connections the person types the address,
 * which is checked here (https, a real URL) before any request and again by the server (the member URL rule and
 * egress); from the person's own search (07.26-33, the import result) it shows the card's summary and sends the found
 * candidate's address and source. The note and every registry text are plain text. Nothing is optimistic: Send waits for the server.
 */

/** 44 px touch targets below 1024 (UI-SPEC § Touch). */
const TOUCH = "max-lg:h-11";

/** The note counter shows from this many characters (UI-SPEC § 6.4). */
const COUNTER_FROM = 240;

const OFFLINE = "You're offline. Try again when you're back online.";
const FAILED = "Couldn't send the proposal. Try again.";
const NOT_HTTPS = "Enter an https address, like https://mcp.example.com/mcp.";

export type ProposeDialogMode =
  | {
      kind: "card";
      messageId: string;
      candidate: number;
      summary: Pick<ConnectorOfferCandidate, "name" | "source" | "host" | "auth"> & { serviceName: string };
    }
  | { kind: "url" }
  /**
   * 07.26-33: a candidate of the person's own search (the import result's Find a connector, R10). The summary is the
   * card's; Send posts the candidate's address and source to the proposals route as the person, for the agent, and the
   * server decides it like any proposal (the member URL rule, egress, the caps).
   */
  | { kind: "find"; agentId: string; serviceName: string; candidate: ConnectorFindCandidate };

/** The read-only summary a card or a find shows (C4: the same words wherever the dialog opens). */
function summaryOf(mode: ProposeDialogMode): Extract<ProposeDialogMode, { kind: "card" }>["summary"] | null {
  if (mode.kind === "card") return mode.summary;
  if (mode.kind === "find") {
    const c = mode.candidate;
    return { serviceName: mode.serviceName, name: c.name, source: c.source, host: c.host, auth: c.auth };
  }
  return null;
}

/** The proposals route's body for a found candidate, or null when it has no address to propose. */
export function findProposalBody(
  mode: Extract<ProposeDialogMode, { kind: "find" }>,
  note: string | undefined,
): CreateConnectorProposalRequest | null {
  const c = mode.candidate;
  if (!c.url) return null;
  const source = c.source === "registry" ? "registry" : c.source === "directory" ? "directory" : "url";
  return {
    url: c.url,
    source,
    ...(source === "registry" && c.registryName ? { registryName: c.registryName } : {}),
    ...(source === "registry" && c.registryVersion ? { registryVersion: c.registryVersion } : {}),
    ...(source === "directory" && c.directoryId ? { directoryId: c.directoryId } : {}),
    agentId: mode.agentId,
    ...(note ? { note } : {}),
  };
}

/** A card-mode refusal the card shows itself, after the dialog closed (UI-SPEC § 6.4). */
export type ProposeCardOutcome = "already_proposed" | "already_available";

/** The URL field's sentence (UI-SPEC § 7.1), or null when the address may be sent. */
export function checkProposalUrl(raw: string): string | null {
  const value = raw.trim();
  if (value === "") return "Enter the server's address.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return NOT_HTTPS;
  }
  if (url.protocol !== "https:") return NOT_HTTPS;
  if (normalizeConnectorUrl(value) === null) return proposalSentence("url_not_allowed");
  return null;
}

/** "{n}/280" from 240 characters, else nothing (UI-SPEC § 6.4). */
export function noteCounter(length: number): string | null {
  return length >= COUNTER_FROM ? `${length}/${CONNECTOR_PROPOSAL_LIMITS.notes}` : null;
}

function proposalSentence(code: "url_not_allowed" | "member_pending_cap" | "org_pending_cap"): string {
  switch (code) {
    case "url_not_allowed":
      return "This address can't be used. Private, local and addresses with a password aren't allowed.";
    case "member_pending_cap":
      return `You have ${CONNECTOR_PROPOSAL_LIMITS.perMember} proposals waiting. Wait for a decision or withdraw one in Settings › Connections.`;
    case "org_pending_cap":
      return `Your organization has ${CONNECTOR_PROPOSAL_LIMITS.perOrg} proposals waiting. Try again later.`;
  }
}

const isRefusal = (code: string): code is ProposalRefusalCode =>
  (PROPOSAL_REFUSAL_CODES as readonly string[]).includes(code);

/** A refused send, as the dialog shows it: a sentence, and for an already available server its Connect link. */
interface Refusal {
  code: ProposalRefusalCode | "offline" | "error";
  text: string;
  connectHref?: string;
}

/** The one place a refusal becomes words (UI-SPEC § 6.4, § 7.1); the caps' numbers come from the contract. */
function refusalOf(err: unknown): Refusal {
  if (!isApiError(err)) return { code: "error", text: FAILED };
  if (err.isNetwork) return { code: "offline", text: OFFLINE };
  if (!isRefusal(err.code)) return { code: "error", text: FAILED };
  switch (err.code) {
    case "already_available": {
      const d = (err.details ?? {}) as { name?: unknown; serverId?: unknown };
      const name = typeof d.name === "string" && d.name.trim() !== "" ? d.name : "This server";
      const serverId = typeof d.serverId === "string" ? d.serverId : null;
      return {
        code: err.code,
        text: `${name} is already available.`,
        connectHref: serverId
          ? `/settings/connections?connector=${encodeURIComponent(serverId)}`
          : "/settings/connections",
      };
    }
    case "already_proposed":
      return { code: err.code, text: "Someone already proposed this. An admin will review it." };
    case "url_not_allowed":
    case "member_pending_cap":
    case "org_pending_cap":
      return { code: err.code, text: proposalSentence(err.code) };
    default:
      return { code: err.code, text: FAILED };
  }
}

export function ProposeConnectorDialog({
  open,
  onOpenChange,
  mode,
  onSent,
  onRefused,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: ProposeDialogMode;
  /** The proposal the server created (URL mode and card mode alike). */
  onSent?: ((proposal: ConnectorProposal) => void) | undefined;
  /** Card mode: an already proposed or already available service closes the dialog and the card says so. */
  onRefused?: ((outcome: ProposeCardOutcome) => void) | undefined;
}) {
  const formKey =
    mode.kind === "card"
      ? `card:${mode.messageId}:${mode.candidate}`
      : mode.kind === "find"
        ? `find:${mode.serviceName}:${mode.candidate.url ?? mode.candidate.name}`
        : "url";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="propose-dialog"
        className="sm:max-w-lg max-sm:inset-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:rounded-none max-sm:border-0"
      >
        {open ? (
          <ProposeForm
            key={formKey}
            mode={mode}
            onSent={onSent}
            onRefused={onRefused}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ProposeForm({
  mode,
  onSent,
  onRefused,
  onDone,
}: {
  mode: ProposeDialogMode;
  onSent?: ((proposal: ConnectorProposal) => void) | undefined;
  onRefused?: ((outcome: ProposeCardOutcome) => void) | undefined;
  onDone: () => void;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const urlId = `propose-url-${uid}`;
  const noteId = `propose-note-${uid}`;
  const offer = useConnectorOfferAction(mode.kind === "card" ? mode.messageId : "");
  const create = useCreateConnectorProposal();
  // Uncontrolled fields, read on Send: nothing typed outlives the form, which unmounts when the dialog closes.
  const urlRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [noteLength, setNoteLength] = useState(0);
  const [urlError, setUrlError] = useState<string | undefined>();
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const pending = offer.isPending || create.isPending;
  const counter = noteCounter(noteLength);
  const urlHint = "The MCP server's address, from its docs.";

  async function send() {
    if (pending) return;
    setRefusal(null);
    const note = noteRef.current?.value.trim() || undefined;
    try {
      if (mode.kind === "url") {
        const url = urlRef.current?.value.trim() ?? "";
        const invalid = checkProposalUrl(url);
        if (invalid) {
          setUrlError(invalid);
          urlRef.current?.focus();
          return;
        }
        const proposal = await create.mutateAsync({ url, source: "url", ...(note ? { note } : {}) });
        toast.success("Proposal sent to your admins.");
        onSent?.(proposal);
        onDone();
        return;
      }
      if (mode.kind === "find") {
        const body = findProposalBody(mode, note);
        if (!body) {
          setRefusal({ code: "error", text: FAILED });
          return;
        }
        const proposal = await create.mutateAsync(body);
        toast.success("Proposal sent to your admins.");
        onSent?.(proposal);
        onDone();
        return;
      }
      const res = await offer.mutateAsync({
        action: "propose",
        candidate: mode.candidate,
        ...(note ? { note } : {}),
      });
      toast.success("Proposal sent to your admins.");
      if (res.kind === "proposed") onSent?.(res.proposal);
      onDone();
    } catch (err) {
      const r = refusalOf(err);
      // From a card (or a find), an already proposed or already available service is the card's to say (§ 6.4).
      if (mode.kind !== "url" && (r.code === "already_proposed" || r.code === "already_available")) {
        onRefused?.(r.code);
        onDone();
        return;
      }
      setRefusal(r);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void send();
  }

  const summary = summaryOf(mode);
  const title = summary ? `Propose ${summary.serviceName} to your admins` : "Propose a connector";

  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col gap-5">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="text-[13px]">
          An admin checks it and adds it for everyone. You'll get a notice when it's decided.
        </DialogDescription>
      </DialogHeader>
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto">
        {summary ? (
          <div
            data-testid="propose-summary"
            className="grid min-w-0 gap-1 rounded-lg border bg-muted/30 px-3 py-2.5"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span
                className={cn(
                  "min-w-0 break-words",
                  summary.source === "registry"
                    ? "font-mono font-semibold text-[13px]"
                    : "font-semibold text-sm",
                )}
              >
                {summary.name}
              </span>
              <SourceBadge checked={summary.source !== "registry"} />
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground text-xs">
              <Globe className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate font-mono">{summary.host}</span>
              <span aria-hidden>·</span>
              <span>{AUTH_WORDS[summary.auth]}</span>
            </p>
          </div>
        ) : (
          <FormField id={urlId} label="Server address" error={urlError} hint={urlHint}>
            <Input
              id={urlId}
              ref={urlRef}
              type="url"
              inputMode="url"
              autoComplete="url"
              spellCheck={false}
              placeholder="https://mcp.example.com/mcp"
              defaultValue=""
              autoFocus
              onChange={() => {
                if (urlError) setUrlError(undefined);
                if (refusal) setRefusal(null);
              }}
              onBlur={(e) => {
                if (e.currentTarget.value.trim() !== "")
                  setUrlError(checkProposalUrl(e.currentTarget.value) ?? undefined);
              }}
              aria-invalid={!!urlError}
              aria-describedby={describedBy(urlId, urlError, urlHint)}
              disabled={pending}
              className={cn("text-base lg:text-sm", TOUCH)}
              data-testid="propose-url"
            />
          </FormField>
        )}
        <FormField
          id={noteId}
          label="Why you need it (optional)"
          action={
            counter ? (
              <span className="text-muted-foreground text-xs tabular-nums" data-testid="propose-note-count">
                {counter}
              </span>
            ) : null
          }
        >
          <Textarea
            id={noteId}
            ref={noteRef}
            rows={3}
            maxLength={CONNECTOR_PROPOSAL_LIMITS.notes}
            defaultValue=""
            onChange={(e) => setNoteLength(e.currentTarget.value.length)}
            disabled={pending}
            className="min-h-0 text-base lg:text-sm"
            data-testid="propose-note"
          />
        </FormField>
        {refusal ? (
          <div
            role="alert"
            data-testid="propose-error"
            data-code={refusal.code}
            className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-destructive"
          >
            <span className="min-w-0">{refusal.text}</span>
            {refusal.connectHref ? (
              <Link
                href={refusal.connectHref}
                data-testid="propose-connect"
                className={cn(buttonVariants({ variant: "outline", size: "sm" }), TOUCH)}
              >
                Connect
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onDone}
          disabled={pending}
          className={TOUCH}
          data-testid="propose-cancel"
        >
          Cancel
        </Button>
        <Button
          type="button"
          onClick={() => void send()}
          disabled={pending}
          className={TOUCH}
          data-testid="propose-send"
        >
          {pending ? <Spinner /> : <Send aria-hidden />}
          Send proposal
        </Button>
      </DialogFooter>
    </form>
  );
}
