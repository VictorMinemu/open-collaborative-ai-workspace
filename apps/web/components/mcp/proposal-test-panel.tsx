"use client";

import {
  AuthTestStep,
  type ConnectorAuthMode,
  type ConnectorProposalAdminView,
  OAuthTestMode,
  type OAuthTestResponse,
  PROPOSAL_TEST_FAILURE_SENTENCES,
  PROPOSAL_TEST_FAILURES,
  type ProposalAuthSettings,
  type ProposalTestFailure,
  type ProposalTestRequest,
  type ProposalTestResult,
  rendersInCell,
} from "@ocw/contracts";
import { CircleCheck, CircleX, Stethoscope, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { clockFormat } from "@/lib/clock";
import type { ProposalTestRecord } from "@/lib/proposal-queries";
import { AuthTestResult } from "./auth-test-panel";
import { McpToolsList } from "./mcp-tools-list";

/**
 * The review sheet's Test (07.26 D-28, U-15; UI-SPEC § 7.4): it tests the proposal's pinned address with the settings
 * on the sheet (nothing is saved), and its answer decides Approve. Approve opens only behind a passing test of exactly
 * these settings (transport, sign-in mode and every sign-in setting; never the name) within the test's 15 minutes.
 * The server checks the test id again on approval; this gate only keeps the admin from sending what it would refuse.
 */

// ---------------------------------------------------------------- the form the test runs with

export interface ProposalForm {
  name: string;
  transport: "streamable-http" | "sse";
  authMode: ConnectorAuthMode;
  /** Organization headers: typed on the sheet, write-only (sent for the test and the approval only). */
  headers: Array<{ key: number; name: string; value: string }>;
  memberHeader: string;
  memberPrefix: string;
  scopes: string;
  useCimd: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  ccClientId: string;
  ccSecret: string;
  ccTokenUrl: string;
}

const titleCase = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

/** "holded-mcp" → "Holded": the slug's words without "mcp" or "server", title-cased. */
function nameFromSlug(slug: string): string {
  const words = slug.split(/[-_.\s]+/).filter(Boolean);
  const kept = words.filter((w) => !/^(mcp|server)$/i.test(w));
  return (kept.length > 0 ? kept : words).map(titleCase).join(" ");
}

/** The Name's first value: the directory entry, the registry name's last part title-cased, else the host. */
export function defaultProposalName(
  p: Pick<ConnectorProposalAdminView, "source" | "directoryId" | "registryName" | "host">,
): string {
  const name =
    p.source === "directory" && p.directoryId
      ? nameFromSlug(p.directoryId)
      : p.source === "registry" && p.registryName
        ? nameFromSlug(p.registryName.split("/").pop() ?? p.registryName)
        : "";
  return (name || p.host).slice(0, 80);
}

/** The form's first values: an OAuth hint picks Member sign-in, anything else Organization headers with no rows. */
export function initialProposalForm(p: ConnectorProposalAdminView): ProposalForm {
  return {
    name: defaultProposalName(p),
    transport: "streamable-http",
    authMode: p.authHint?.kind === "oauth" ? "per_member_oauth" : "org_secret",
    headers: [],
    memberHeader: "Authorization",
    memberPrefix: "",
    scopes: "",
    useCimd: true,
    issuer: "",
    clientId: "",
    clientSecret: "",
    ccClientId: "",
    ccSecret: "",
    ccTokenUrl: "",
  };
}

export const scopeList = (form: ProposalForm) => form.scopes.split(/\s+/).filter(Boolean);

/** The typed pre-registered client, or undefined when all its fields are empty. */
export function typedClient(
  form: ProposalForm,
): { issuer: string; clientId: string; clientSecret?: string } | undefined {
  if (!form.issuer.trim() && !form.clientId.trim() && !form.clientSecret) return undefined;
  return {
    issuer: form.issuer.trim(),
    clientId: form.clientId.trim(),
    ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
  };
}

/** The chosen mode's settings only (values typed in a hidden block are never sent). */
export function proposalSettings(form: ProposalForm): ProposalAuthSettings {
  // The organization's headers mode, asked through the contracts predicate (ocw.raw-auth-mode, ADR-0036).
  if (rendersInCell(form.authMode)) {
    return form.headers.length > 0
      ? { headers: form.headers.map((h) => ({ name: h.name.trim(), value: h.value })) }
      : {};
  }
  switch (form.authMode) {
    case "per_member_secret":
      return {
        memberHeaderName: form.memberHeader.trim(),
        ...(form.memberPrefix ? { memberHeaderPrefix: form.memberPrefix } : {}),
      };
    case "per_member_oauth":
    case "org_oauth": {
      const scopes = scopeList(form);
      const client = typedClient(form);
      return {
        ...(scopes.length > 0 ? { oauthScopes: scopes } : {}),
        ...(client ? { oauthClient: client } : {}),
        ...(form.useCimd ? {} : { oauthUseCimd: false }),
      };
    }
    case "org_client_credentials": {
      const scopes = scopeList(form);
      const tokenEndpoint = form.ccTokenUrl.trim();
      return {
        clientCredentials: {
          clientId: form.ccClientId.trim(),
          ...(form.ccSecret ? { clientSecret: form.ccSecret } : {}),
          ...(tokenEndpoint ? { tokenEndpoint } : {}),
        },
        ...(scopes.length > 0 ? { oauthScopes: scopes } : {}),
      };
    }
  }
  // The headers mode returned above; nothing else reaches here.
  return {};
}

/** `POST /connector-proposals/:id/test`'s body: no URL (the proposal's is used), the name when there is one. */
export function proposalTestRequest(form: ProposalForm): ProposalTestRequest {
  const name = form.name.trim();
  return {
    ...(name ? { name } : {}),
    transport: form.transport,
    authMode: form.authMode,
    settings: proposalSettings(form),
  };
}

/** cyrb53: a 53-bit string hash, so the kept key never holds a header value or a secret. */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** What a test depends on: transport, sign-in mode and every sign-in setting, never the name (a hash of them). */
export function settingsKeyOf(form: ProposalForm): string {
  return hash53(JSON.stringify([form.transport, form.authMode, proposalSettings(form)]));
}

// ---------------------------------------------------------------- the gate

/** The closed failure codes' sentences (contract `PROPOSAL_TEST_FAILURES`, never the server's text). */
export const PROPOSAL_TEST_SENTENCES: Readonly<Record<ProposalTestFailure, string>> = Object.freeze(
  Object.fromEntries(PROPOSAL_TEST_FAILURES.map((c) => [c, PROPOSAL_TEST_FAILURE_SENTENCES[c]])) as Record<
    ProposalTestFailure,
    string
  >,
);

const RUN_FIRST = "Run a test with these settings first.";
const CHANGED = "Settings changed. Test again before approving.";
const EXPIRED = "The test expired. Test again.";

export interface ApproveGate {
  enabled: boolean;
  /** Why Approve is closed (the line under the footer), null when open. */
  reason: string | null;
  /** The settings differ from the tested ones: the result is hidden and the amber line says so. */
  changed: boolean;
  /** The passing test is past its 15 minutes. */
  expired: boolean;
}

/** Approve opens only for a passing test of these exact settings that has not expired. */
export function approveGate(test: ProposalTestRecord | null, settingsKey: string, now: number): ApproveGate {
  if (!test) return { enabled: false, reason: RUN_FIRST, changed: false, expired: false };
  if (test.key !== settingsKey) return { enabled: false, reason: RUN_FIRST, changed: true, expired: false };
  const { answer } = test;
  if (!answer.result.ok || answer.testId === null || answer.expiresAt === null) {
    return { enabled: false, reason: RUN_FIRST, changed: false, expired: false };
  }
  if (Date.parse(answer.expiresAt) <= now) {
    return { enabled: false, reason: EXPIRED, changed: false, expired: true };
  }
  return { enabled: true, reason: null, changed: false, expired: false };
}

// ---------------------------------------------------------------- the panel

const clock = clockFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

/** A sign-in answer in the shape the MCP dialog's step list reads (only known steps; nothing else is shown). */
function asOAuthTest(result: Extract<ProposalTestResult, { kind: "signin" }>): OAuthTestResponse {
  return {
    ok: result.ok,
    failure: result.failure,
    steps: result.steps.flatMap((s) => {
      const step = AuthTestStep.safeParse(s.step);
      return step.success ? [{ step: step.data, status: s.status }] : [];
    }),
    clientMethod: null,
    issuer: null,
    tokenEndpoint: null,
    redirectUri: "",
    clientMetadataUrl: null,
  };
}

function TestResult({ result, form }: { result: ProposalTestResult; form: ProposalForm }) {
  if (result.kind === "signin") {
    const mode = OAuthTestMode.safeParse(form.authMode);
    return (
      <AuthTestResult
        result={asOAuthTest(result)}
        mode={mode.success ? mode.data : "org_oauth"}
        server={form.name.trim() || "this server"}
      />
    );
  }
  if (result.kind === "failed") {
    return (
      <p className="flex items-start gap-2 font-medium text-[13px]" data-testid="proposal-test-failed">
        <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        {PROPOSAL_TEST_SENTENCES[result.failure]}
      </p>
    );
  }
  return (
    <div className="grid gap-2">
      <p className="flex items-center gap-2 font-semibold text-[13px]" data-testid="proposal-test-passed">
        <CircleCheck className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
        {`Connected · ${result.toolCount} ${result.toolCount === 1 ? "tool" : "tools"}`}
      </p>
      {result.tools.length > 0 ? (
        <McpToolsList
          tools={result.tools.map((t) => ({
            name: t.name,
            openclawName: t.name,
            title: null,
            description: t.description,
            readOnly: t.readOnly,
            destructive: t.destructive,
          }))}
        />
      ) : null}
    </div>
  );
}

export function ProposalTestPanel({
  proposalId,
  form,
  test,
  onTest,
  pending = false,
}: {
  proposalId: string;
  /** The sheet's current settings: a test of other settings is hidden. */
  form: ProposalForm;
  /** The last test of this proposal (kept with the settings key it ran with). */
  test: ProposalTestRecord | null;
  /** Runs a test with the current settings (the sheet checks its fields first). */
  onTest: () => void;
  pending?: boolean;
}) {
  const gate = approveGate(test, settingsKeyOf(form), Date.now());
  const shown = test && !gate.changed ? test : null;
  const fresh = shown?.answer.result.ok && shown.answer.expiresAt && !gate.expired ? shown : null;
  return (
    <div className="grid min-w-0 gap-3" data-testid="proposal-test-panel" data-proposal={proposalId}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onTest}
          disabled={pending}
          className="max-lg:h-11"
          data-testid="proposal-test"
        >
          {pending ? <Spinner /> : <Stethoscope aria-hidden />}
          {pending ? "Testing…" : "Test"}
        </Button>
        <p className="min-w-0 flex-1 basis-48 text-muted-foreground text-xs leading-snug">
          Tests the address with these settings. Nothing is saved.
        </p>
      </div>
      {gate.changed ? (
        <p
          className="flex items-start gap-1.5 text-amber-700 text-xs dark:text-amber-300"
          data-testid="proposal-test-changed"
        >
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
          {CHANGED}
        </p>
      ) : null}
      <div role="status" className="grid min-w-0 gap-2">
        {shown ? (
          <div className="grid min-w-0 gap-2 rounded-lg border bg-muted/20 p-3">
            <TestResult result={shown.answer.result} form={form} />
            {fresh?.answer.expiresAt ? (
              <p className="text-muted-foreground text-xs tabular-nums" data-testid="proposal-test-fresh">
                {`Tested ${clock.format(new Date(fresh.testedAt))} · valid until ${clock.format(new Date(fresh.answer.expiresAt))}`}
              </p>
            ) : null}
            {gate.expired ? (
              <p className="text-amber-700 text-xs dark:text-amber-300" data-testid="proposal-test-expired">
                {EXPIRED}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
