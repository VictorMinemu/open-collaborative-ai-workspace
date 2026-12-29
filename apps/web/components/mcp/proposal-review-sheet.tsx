"use client";

import type { McpServerAudience } from "@ocw/contracts";
import {
  CONNECTOR_PROPOSAL_LIMITS,
  type ConnectorAuthMode,
  type ConnectorProposalAdminView,
  isAllowedInjectionHeader,
  isRemoteMcp,
  McpHeaderName,
  McpMemberHeaderPrefix,
  type McpServerList,
  PROPOSAL_SENTENCES,
  ProposalRefusalCode,
  type ProposalRejectRequest,
  rendersInCell,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Lock, Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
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
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { useMcpServers } from "@/lib/mcp-queries";
import {
  forgetProposalTest,
  useApproveProposal,
  useConnectorProposal,
  useProposalTestRecord,
  useRejectProposal,
  useTestProposal,
} from "@/lib/proposal-queries";
import { cn, relativeTime } from "@/lib/utils";
import { AudiencePicker, AudienceWords } from "./audience-picker";
import {
  AuthModeCards,
  ClientCredentialsFields,
  MemberHeaderFields,
  OAuthClientFields,
  ScopesField,
} from "./auth-mode-cards";
import { TRANSPORTS, trustedTokenUrl } from "./mcp-server-dialog";
import { decisionLine, discoverySentence, ProposalSourceBadge } from "./proposal-row";
import {
  approveGate,
  defaultProposalName,
  initialProposalForm,
  type ProposalForm,
  ProposalTestPanel,
  proposalSettings,
  proposalTestRequest,
  scopeList,
  settingsKeyOf,
  typedClient,
} from "./proposal-test-panel";
import { serverHref } from "./proposals-tab";

/**
 * The admin's review of one connector proposal (07.26 D-28, D-47; UI-SPEC § 7.4): who proposed it and why, the
 * address (pinned: read-only here and never sent, the server uses the proposal's), where it came from, what OCW saw
 * when it was proposed, and the settings the server is added with. Approve needs a passing test of exactly these
 * settings (U-15); Reject asks for an optional reason. A decided proposal opens read-only with its decision.
 */

export type ProposalOutcome = "approved" | "rejected";

const OFFLINE_TEXT = "You're offline. Try again when you're back online.";

/** 44 px touch targets below 1024 (UI-SPEC "Touch"). */
const TOUCH = "max-lg:h-11";

/** No OAuth URLs (an older API, or the server list not loaded yet): sign-in unavailable, nothing to copy. */
const NO_OAUTH: NonNullable<McpServerList["oauth"]> = {
  redirectUri: "",
  clientMetadataUrl: null,
  oauthAvailable: false,
};

/** A remote URL is never the stdio sandbox: only Streamable HTTP and SSE. */
const REMOTE_TRANSPORTS = TRANSPORTS.filter(
  (t): t is (typeof TRANSPORTS)[number] & { value: "streamable-http" | "sse" } => isRemoteMcp(t.value),
);

// ---------------------------------------------------------------- the form

type FieldErrors = Partial<
  Record<
    | "name"
    | "memberHeader"
    | "memberPrefix"
    | "issuer"
    | "clientId"
    | "scopes"
    | "ccClientId"
    | "ccSecret"
    | "ccTokenUrl"
    | "form",
    string
  >
> & { headers?: Record<number, string> };

/** The MCP server dialog's checks for the chosen mode (its sentences); the API checks everything again. */
export function validateProposalForm(form: ProposalForm, url: string, requireName: boolean): FieldErrors {
  const next: FieldErrors = {};
  if (requireName && !form.name.trim()) next.name = "Give the server a name.";
  if (form.authMode === "per_member_secret") {
    const h = form.memberHeader.trim();
    if (!h) next.memberHeader = "Enter a header name";
    else if (!McpHeaderName.safeParse(h).success) next.memberHeader = "Letters, digits and dashes only";
    else if (!isAllowedInjectionHeader(h)) next.memberHeader = `${h} can't carry a member's key`;
    if (!McpMemberHeaderPrefix.safeParse(form.memberPrefix).success) {
      next.memberPrefix = "The prefix can't contain line breaks";
    }
  }
  if (usesOAuthSignIn(form.authMode)) {
    const c = typedClient(form);
    if (c) {
      if (!/^https?:\/\/\S+$/.test(c.issuer)) next.issuer = "Enter the issuer's URL";
      if (!c.clientId) next.clientId = "Enter the client ID";
    }
  }
  const takesScopes = usesOAuthSignIn(form.authMode) || form.authMode === "org_client_credentials";
  if (takesScopes && scopeList(form).some((s) => s.length > 200)) {
    next.scopes = "Each scope is at most 200 characters";
  }
  if (form.authMode === "org_client_credentials") {
    if (!form.ccClientId.trim()) next.ccClientId = "Enter the client ID";
    if (!form.ccSecret) next.ccSecret = "Enter the client secret";
    const tokenUrl = form.ccTokenUrl.trim();
    if (tokenUrl && !trustedTokenUrl(tokenUrl, url)) {
      next.ccTokenUrl = "Use an https address (or this server's own address)";
    }
  }
  if (rendersInCell(form.authMode)) {
    const headerErrors: Record<number, string> = {};
    const seen = new Set<string>();
    for (const h of form.headers) {
      const n = h.name.trim();
      if (!McpHeaderName.safeParse(n).success) headerErrors[h.key] = "Letters, digits and dashes only";
      else if (seen.has(n.toLowerCase())) headerErrors[h.key] = "This header is listed twice";
      else if (!h.value) headerErrors[h.key] = "Enter a value";
      seen.add(n.toLowerCase());
    }
    if (Object.keys(headerErrors).length > 0) next.headers = headerErrors;
  }
  return next;
}

/** A refusal's fixed sentence (closed codes), the offline sentence, or our API's own message. */
export function proposalErrorText(err: unknown): string {
  if (isApiError(err) && err.isNetwork) return OFFLINE_TEXT;
  if (isApiError(err)) {
    const code = ProposalRefusalCode.safeParse(err.code);
    if (code.success) return PROPOSAL_SENTENCES[code.data];
  }
  return errorMessage(err);
}

/** The proposer line: "Ana García proposed it 2 hours ago · from a chat with Nova" (no pronouns, N4). */
function proposerLine(p: ConnectorProposalAdminView): string {
  const from = p.agentName
    ? ` · from a chat with ${p.agentName}`
    : p.conversationId === null
      ? " · from Settings"
      : "";
  return `${p.proposer.name} proposed it ${relativeTime(p.createdAt)}${from}`;
}

let nextHeaderKey = 1;

// ---------------------------------------------------------------- the sheet

export function ProposalReviewSheet({
  proposalId,
  onOpenChange,
  onDecided,
}: {
  /** The proposal to review; null = closed. */
  proposalId: string | null;
  onOpenChange: (open: boolean) => void;
  /** After an approval or a rejection here: the host moves focus and drops the row. */
  onDecided: (outcome: ProposalOutcome) => void;
}) {
  const q = useConnectorProposal(proposalId);
  const data = q.data && q.data.id === proposalId ? q.data : null;
  return (
    <Sheet open={proposalId !== null} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        // The Reject dialog opened from inside the sheet is nested (no backdrop of its own): dim the sheet too.
        className="w-full max-w-full after:pointer-events-none after:absolute after:inset-0 after:bg-black/40 after:opacity-0 after:transition-opacity after:duration-200 data-nested-dialog-open:after:opacity-100 sm:w-[34rem]"
        data-testid="proposal-sheet"
        data-proposal={proposalId ?? undefined}
      >
        {data ? (
          <Review
            key={data.id}
            proposal={data}
            refetch={() => void q.refetch()}
            onClose={() => onOpenChange(false)}
            onDecided={onDecided}
          />
        ) : q.isError ? (
          <div className="grid justify-items-start gap-3 px-5 py-6 pr-14">
            <SheetTitle>Review proposal</SheetTitle>
            <p className="text-muted-foreground text-sm" role="alert">
              Couldn't load this proposal.
            </p>
            <Button variant="outline" className={TOUCH} onClick={() => void q.refetch()}>
              <RefreshCw /> Try again
            </Button>
          </div>
        ) : (
          <div className="grid gap-4 px-5 py-6 pr-14" aria-busy>
            <SheetTitle className="sr-only">Loading the proposal</SheetTitle>
            <Skeleton className="h-7 w-48" />
            <Skeleton className="h-16 rounded-xl" />
            <Skeleton className="h-40 rounded-xl" />
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function SectionLabel({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h3 id={id} className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide">
      {children}
    </h3>
  );
}

function Review({
  proposal: p,
  refetch,
  onClose,
  onDecided,
}: {
  proposal: ConnectorProposalAdminView;
  refetch: () => void;
  onClose: () => void;
  onDecided: (outcome: ProposalOutcome) => void;
}) {
  const servers = useMcpServers();
  const oauth = servers.data?.oauth ?? NO_OAUTH;
  const [form, setForm] = useState<ProposalForm>(() => initialProposalForm(p));
  const [audience, setAudience] = useState<McpServerAudience>({ kind: "user", userId: p.proposer.id });
  const emptyTeams = audience.kind === "units" && !audience.unitIds.length;
  const [errors, setErrors] = useState<FieldErrors>({});
  const [clientOpen, setClientOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  /** A 409 met while acting: decided or expired meanwhile (the proposal is read again). */
  const [conflict, setConflict] = useState<"already_decided" | "proposal_expired" | null>(null);
  const qc = useQueryClient();
  const test = useTestProposal(p.id);
  const approval = useApproveProposal(p.id);
  const record = useProposalTestRecord(p.id).data ?? null;
  const readOnly = p.status !== "pending";
  const serverLabel = form.name.trim() || "this server";
  const gate = approveGate(record, settingsKeyOf(form), Date.now());

  // The gate closes by itself when the passing test expires: render again at its expiry.
  const [, setTick] = useState(0);
  const expiresAt = record?.answer.expiresAt ?? null;
  useEffect(() => {
    if (!expiresAt) return;
    const ms = Date.parse(expiresAt) - Date.now();
    if (ms <= 0) return;
    const timer = setTimeout(() => setTick((t) => t + 1), ms + 50);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  /** Changes some fields and clears their errors (and the form's). */
  function patch(next: Partial<ProposalForm>, ...clear: Array<keyof FieldErrors>) {
    setForm((f) => ({ ...f, ...next }));
    setErrors((e) => {
      const out: FieldErrors = { ...e, form: undefined };
      for (const k of clear) delete out[k];
      return out;
    });
  }

  function disabledReason(mode: ConnectorAuthMode): string | null {
    return usesOAuthSignIn(mode) && !oauth.oauthAvailable ? "Needs HTTPS" : null;
  }

  /** Checks the fields; false (with the errors shown) when something must be fixed first. */
  function checked(requireName: boolean): boolean {
    const next = validateProposalForm(form, p.url, requireName);
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  /** A refused test or approval: the closed sentence inline, the offline toast, or the proposal read again. */
  function refused(err: unknown) {
    if (isApiError(err) && err.isNetwork) {
      toast.error(OFFLINE_TEXT);
      return;
    }
    const code = isApiError(err) ? err.code : "";
    const message = errorMessage(err);
    switch (code) {
      case "test_stale":
      case "test_required":
        forgetProposalTest(qc, p.id);
        setErrors({ form: PROPOSAL_SENTENCES[code] });
        return;
      case "already_decided":
      case "proposal_expired":
        forgetProposalTest(qc, p.id);
        setConflict(code);
        refetch();
        return;
      case "member_header_forbidden":
      case "member_header_required":
        setErrors({ memberHeader: message });
        return;
      case "invalid_scope":
        setErrors({ scopes: message });
        return;
      default:
        setErrors({ form: proposalErrorText(err) });
    }
  }

  async function runTest() {
    if (test.isPending || !checked(false)) return;
    setConflict(null);
    try {
      await test.mutateAsync({ body: proposalTestRequest(form), key: settingsKeyOf(form) });
    } catch (err) {
      refused(err);
    }
  }

  /** Approve: only behind a fresh passing test of these settings; no confirmation (the test is the check, U-15). */
  async function approve() {
    const testId = record?.answer.testId;
    if (emptyTeams || !gate.enabled || !testId || approval.isPending || !checked(true)) return;
    const name = form.name.trim();
    try {
      await approval.mutateAsync({
        testId,
        audience,
        name,
        transport: form.transport,
        authMode: form.authMode,
        settings: proposalSettings(form),
      });
      forgetProposalTest(qc, p.id);
      toast.success(`${name} added. ${p.proposer.name} was told.`);
      onDecided("approved");
      onClose();
    } catch (err) {
      refused(err);
    }
  }

  function rejected() {
    setRejectOpen(false);
    onDecided("rejected");
    onClose();
  }

  const scopesField = (
    <ScopesField
      value={form.scopes}
      onChange={(scopes) => patch({ scopes }, "scopes")}
      error={errors.scopes}
    />
  );

  return (
    <>
      {/* ---- header */}
      <div className="border-b px-5 py-4 pr-14">
        <SheetTitle className="text-lg leading-snug tracking-tight">Review proposal</SheetTitle>
        <SheetDescription className="truncate font-mono text-xs" title={p.host}>
          {p.host}
        </SheetDescription>
      </div>

      {/* ---- body */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-5 px-5 py-5">
          <div className="grid gap-2">
            <p className="flex min-w-0 items-center gap-2 text-[13px]" data-testid="proposal-proposer">
              <PrincipalAvatar
                kind="user"
                name={p.proposer.name}
                seed={p.proposer.id}
                compact
                className="size-5"
              />
              <span className="min-w-0">{proposerLine(p)}</span>
            </p>
            {p.note ? (
              <div className="rounded-lg bg-muted/50 px-3 py-2 text-[13px]" data-testid="proposal-note">
                <UntrustedText text={p.note} />
              </div>
            ) : null}
          </div>

          <section className="grid gap-4" aria-labelledby="proposal-server-heading">
            <SectionLabel id="proposal-server-heading">Server</SectionLabel>
            <div className="grid gap-2">
              <Label htmlFor="proposal-url">Address</Label>
              <div className="relative">
                <Lock
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  id="proposal-url"
                  value={p.url}
                  readOnly
                  aria-readonly="true"
                  aria-describedby="proposal-url-pinned"
                  spellCheck={false}
                  onFocus={(e) => e.currentTarget.select()}
                  className={cn("bg-muted/40 pl-8 font-mono text-[13px] dark:bg-input/20", TOUCH)}
                  data-testid="proposal-url"
                />
              </div>
              <p id="proposal-url-pinned" className="text-muted-foreground text-xs">
                Pinned. To use another address, add the server yourself.
              </p>
            </div>
            <div className="grid gap-1.5">
              <span className="font-medium text-[13px]">Source</span>
              <div
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px]"
                data-testid="proposal-source-detail"
              >
                <ProposalSourceBadge source={p.source} />
                {p.source === "directory" && p.directoryId ? <span>{defaultProposalName(p)}</span> : null}
                {p.source === "registry" && p.registryName ? (
                  <>
                    <UntrustedText text={p.registryName} mono className="text-[13px]" />
                    {p.registryVersion ? (
                      <span className="text-muted-foreground text-xs">{p.registryVersion}</span>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
            <div className="grid gap-1">
              <p className="text-muted-foreground text-xs">
                What Tandem saw when it was proposed (from the server, not verified)
              </p>
              <p className="text-[13px]" data-testid="proposal-hint">
                {discoverySentence(p)}
              </p>
            </div>
          </section>

          <fieldset disabled={readOnly} className="grid min-w-0 gap-5" data-testid="proposal-settings">
            <FormField id="proposal-name" label="Name" error={errors.name}>
              <Input
                id="proposal-name"
                value={form.name}
                maxLength={80}
                onChange={(e) => patch({ name: e.target.value }, "name")}
                aria-invalid={!!errors.name}
                aria-describedby={describedBy("proposal-name", errors.name)}
                className={TOUCH}
                data-testid="proposal-name"
              />
            </FormField>

            <fieldset className="grid gap-2">
              <legend className="mb-2 font-medium text-sm">Transport</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {REMOTE_TRANSPORTS.map((t) => {
                  const selected = form.transport === t.value;
                  return (
                    <label
                      key={t.value}
                      className={cn(
                        "flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1",
                        selected && "border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30",
                      )}
                      data-testid={`proposal-transport-${t.value}`}
                    >
                      <input
                        type="radio"
                        name="proposal-transport"
                        value={t.value}
                        checked={selected}
                        onChange={() => patch({ transport: t.value })}
                        className="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium text-[13px]">{t.label}</span>
                        <span className="block text-[11.5px] text-muted-foreground leading-snug">
                          {t.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <AudiencePicker
              value={audience}
              onChange={setAudience}
              name={serverLabel}
              proposer={p.proposer}
            />

            <AuthModeCards
              restricted={audience.kind !== "everyone"}
              value={form.authMode}
              onChange={(authMode) =>
                patch(
                  { authMode },
                  "memberHeader",
                  "memberPrefix",
                  "issuer",
                  "clientId",
                  "scopes",
                  "ccClientId",
                  "ccSecret",
                  "ccTokenUrl",
                )
              }
              disabledReason={disabledReason}
              server={serverLabel}
              oauthAvailable={oauth.oauthAvailable}
            />
            {usesOAuthSignIn(form.authMode) ? (
              <OAuthClientFields
                server={serverLabel}
                oauth={oauth}
                useCimd={form.useCimd}
                onUseCimdChange={(useCimd) => patch({ useCimd })}
                clientOpen={clientOpen}
                onClientOpenChange={setClientOpen}
                storedClient={null}
                clientState="edit"
                onClientStateChange={() => {}}
                issuer={form.issuer}
                clientId={form.clientId}
                clientSecret={form.clientSecret}
                onIssuerChange={(issuer) => patch({ issuer }, "issuer")}
                onClientIdChange={(clientId) => patch({ clientId }, "clientId")}
                onClientSecretChange={(clientSecret) => patch({ clientSecret })}
                errors={{ issuer: errors.issuer, clientId: errors.clientId }}
                scopes={scopesField}
              />
            ) : null}

            {form.authMode === "org_client_credentials" ? (
              <ClientCredentialsFields
                clientId={form.ccClientId}
                onClientIdChange={(ccClientId) => patch({ ccClientId }, "ccClientId")}
                secret={form.ccSecret}
                onSecretChange={(ccSecret) => patch({ ccSecret }, "ccSecret")}
                keepsStoredSecret={false}
                onReplaceSecret={() => {}}
                canKeepSecret={false}
                onKeepSecret={() => {}}
                tokenUrl={form.ccTokenUrl}
                onTokenUrlChange={(ccTokenUrl) => patch({ ccTokenUrl }, "ccTokenUrl")}
                errors={{ clientId: errors.ccClientId, secret: errors.ccSecret, tokenUrl: errors.ccTokenUrl }}
                scopes={scopesField}
              />
            ) : null}

            {form.authMode === "per_member_secret" ? (
              <MemberHeaderFields
                header={form.memberHeader}
                prefix={form.memberPrefix}
                onHeaderChange={(memberHeader) => patch({ memberHeader }, "memberHeader")}
                onPrefixChange={(memberPrefix) => patch({ memberPrefix }, "memberPrefix")}
                errors={{ header: errors.memberHeader, prefix: errors.memberPrefix }}
              />
            ) : null}

            {rendersInCell(form.authMode) ? (
              <HeaderRows
                rows={form.headers}
                errors={errors.headers}
                onChange={(headers) => patch({ headers }, "headers")}
              />
            ) : null}
          </fieldset>

          {readOnly ? null : (
            <section className="grid gap-3" aria-labelledby="proposal-test-heading">
              <SectionLabel id="proposal-test-heading">Test</SectionLabel>
              <ProposalTestPanel
                proposalId={p.id}
                form={form}
                test={record}
                onTest={() => void runTest()}
                pending={test.isPending}
              />
            </section>
          )}
        </div>
      </div>

      {conflict ? (
        <p
          role="alert"
          className="border-t bg-warning/8 px-5 py-2.5 font-medium text-[13px]"
          data-testid="proposal-conflict"
        >
          {conflict === "proposal_expired"
            ? PROPOSAL_SENTENCES.proposal_expired
            : p.decidedBy
              ? `Already decided by ${p.decidedBy.name}.`
              : PROPOSAL_SENTENCES.already_decided}
        </p>
      ) : null}

      {/* ---- footer */}
      {readOnly ? (
        <DecisionFooter proposal={p} />
      ) : (
        <div className="grid gap-2 border-t bg-muted/30 px-5 py-3" data-testid="proposal-footer">
          <p className="text-muted-foreground text-xs">
            Adds {serverLabel} for <AudienceWords value={audience} proposer={p.proposer.name} />.
          </p>
          {errors.form ? (
            <p
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-[13px] text-destructive"
              data-testid="proposal-error"
            >
              {errors.form}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
            <Button
              variant="outline"
              className={cn(TOUCH, "max-sm:w-full")}
              onClick={() => setRejectOpen(true)}
              data-testid="proposal-reject"
            >
              <X /> Reject
            </Button>
            <Button
              aria-disabled={emptyTeams || !gate.enabled}
              aria-describedby={gate.reason ? "proposal-approve-reason" : undefined}
              className={cn(TOUCH, "max-sm:w-full aria-disabled:cursor-not-allowed aria-disabled:opacity-50")}
              onClick={() => void approve()}
              data-testid="proposal-approve"
            >
              {approval.isPending ? <Spinner /> : <Check />}
              {approval.isPending ? "Adding…" : "Approve"}
            </Button>
          </div>
          {gate.reason ? (
            <p id="proposal-approve-reason" className="text-muted-foreground text-xs sm:text-right">
              {gate.reason}
            </p>
          ) : null}
        </div>
      )}

      {readOnly ? null : (
        <RejectProposalDialog
          open={rejectOpen}
          proposal={p}
          onOpenChange={setRejectOpen}
          onRejected={rejected}
          onConflict={refetch}
        />
      )}
    </>
  );
}

/** Organization headers typed for this approval: name and write-only value, at most 8 rows. */
function HeaderRows({
  rows,
  errors,
  onChange,
}: {
  rows: ProposalForm["headers"];
  errors: Record<number, string> | undefined;
  onChange: (rows: ProposalForm["headers"]) => void;
}) {
  const set = (key: number, change: Partial<{ name: string; value: string }>) =>
    onChange(rows.map((r) => (r.key === key ? { ...r, ...change } : r)));
  return (
    <div className="grid gap-2" data-testid="proposal-headers">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-sm">Headers</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={rows.length >= 8}
          className={TOUCH}
          onClick={() =>
            onChange([
              ...rows,
              { key: nextHeaderKey++, name: rows.length === 0 ? "Authorization" : "", value: "" },
            ])
          }
          data-testid="proposal-add-header"
        >
          <Plus /> Add header
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed px-3 py-3 text-muted-foreground text-xs">
          No headers. Add one for an API key or a bearer token.
        </p>
      ) : (
        <ul className="grid gap-2">
          {rows.map((r, i) => {
            const error = errors?.[r.key];
            return (
              <li key={r.key} className="grid gap-1" data-testid="proposal-header-row">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto]">
                  <Input
                    value={r.name}
                    onChange={(e) => set(r.key, { name: e.target.value })}
                    placeholder="Header"
                    aria-label={`Header ${i + 1} name`}
                    aria-invalid={!!error}
                    spellCheck={false}
                    className={cn("font-mono text-[13px]", TOUCH)}
                    data-testid="proposal-header-name"
                  />
                  <div className="col-span-2 row-start-2 sm:col-span-1 sm:row-start-auto">
                    <Input
                      type="password"
                      value={r.value}
                      onChange={(e) => set(r.key, { value: e.target.value })}
                      placeholder="Value"
                      autoComplete="new-password"
                      spellCheck={false}
                      aria-label={`${r.name || `Header ${i + 1}`} value`}
                      aria-invalid={!!error}
                      className={cn("font-mono text-[13px]", TOUCH)}
                      data-testid="proposal-header-value"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="col-start-2 row-start-1 max-lg:size-11 sm:col-start-auto sm:row-start-auto"
                    aria-label={`Remove header ${r.name || i + 1}`}
                    onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
                  >
                    <X />
                  </Button>
                </div>
                {error ? (
                  <p role="alert" className="text-[13px] text-destructive">
                    {error}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <p className="flex items-start gap-1.5 text-muted-foreground text-xs">
        <ShieldCheck className="mt-px size-3.5 shrink-0" aria-hidden />
        Values are encrypted and only sent to your bots' runtime. They are never shown again.
      </p>
    </div>
  );
}

/** A decided proposal's footer: who decided and when, Open server for an approval, the reason of a rejection. */
function DecisionFooter({ proposal: p }: { proposal: ConnectorProposalAdminView }) {
  return (
    <div
      className="flex flex-col gap-2 border-t bg-muted/30 px-5 py-3 sm:flex-row sm:items-center sm:justify-between"
      data-testid="proposal-decision"
      data-status={p.status}
    >
      <div className="grid min-w-0 gap-1.5">
        <p className="font-medium text-sm">{decisionLine(p)}</p>
        {p.status === "rejected" && p.reason ? (
          <UntrustedText text={p.reason} className="text-[13px] text-muted-foreground" />
        ) : null}
      </div>
      {p.status === "approved" && p.serverId ? (
        <Link
          href={serverHref(p.serverId)}
          className={cn(buttonVariants({ variant: "outline", size: "sm" }), TOUCH, "max-sm:w-full")}
          data-testid="proposal-open-server"
        >
          Open server
        </Link>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- reject

/** The reject body: the trimmed reason, or nothing when it is empty. */
export function rejectBody(reason: string): ProposalRejectRequest {
  const r = reason.trim();
  return r ? { reason: r } : {};
}

/**
 * "Reject this proposal?" (UI-SPEC § 7.4): an optional reason the proposer reads as plain text (≤ 280), Cancel with
 * the first focus, Reject proposal. A proposal decided meanwhile closes the dialog with the refusal's sentence.
 */
export function RejectProposalDialog({
  open,
  proposal,
  onOpenChange,
  onRejected,
  onConflict,
}: {
  open: boolean;
  proposal: ConnectorProposalAdminView;
  onOpenChange: (open: boolean) => void;
  onRejected: () => void;
  /** Decided or expired meanwhile (409): the host reads the proposal again. */
  onConflict?: () => void;
}) {
  const reject = useRejectProposal(proposal.id);
  const [reason, setReason] = useState("");
  const cancelRef = useRef<HTMLButtonElement>(null);
  const max = CONNECTOR_PROPOSAL_LIMITS.notes;

  async function confirm() {
    try {
      await reject.mutateAsync(rejectBody(reason));
      toast.success(`Proposal rejected. ${proposal.proposer.name} was told.`);
      setReason("");
      onRejected();
    } catch (err) {
      toast.error(proposalErrorText(err));
      if (isApiError(err, 409)) {
        onOpenChange(false);
        onConflict?.();
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !reject.isPending && onOpenChange(o)}>
      <DialogContent data-testid="proposal-reject-dialog" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>Reject this proposal?</DialogTitle>
          <DialogDescription>{proposal.proposer.name} is told it wasn't approved.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="proposal-reject-reason">Reason (optional)</Label>
          <Textarea
            id="proposal-reject-reason"
            value={reason}
            maxLength={max}
            rows={3}
            className="min-h-20 max-lg:text-base"
            aria-describedby="proposal-reject-reason-count"
            disabled={reject.isPending}
            onChange={(e) => setReason(e.target.value)}
            data-testid="proposal-reject-reason"
          />
          <p
            id="proposal-reject-reason-count"
            className="justify-self-end text-muted-foreground text-xs tabular-nums"
          >
            {reason.length}/{max}
          </p>
        </div>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className={TOUCH}
            disabled={reject.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            className={TOUCH}
            disabled={reject.isPending}
            onClick={() => void confirm()}
            data-testid="proposal-reject-confirm"
          >
            {reject.isPending ? <Spinner /> : null}
            Reject proposal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
