"use client";

import type { ConnectorAuthMode, ConnectorOAuthClientView, McpServerList } from "@ocw/contracts";
import { Check, ChevronRight, Copy, Info, Lock, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useCopy } from "@/hooks/use-copy";
import { cn } from "@/lib/utils";

/**
 * The MCP server dialog's Authentication cards and per-mode field blocks (07.4-UI-SPEC § 1, 07.14), extracted with no
 * visual change (07.26-09, UI-SPEC R14) so the admin's proposal review sheet shows the same markup. Controlled only:
 * values and setters come from the caller, nothing here fetches or saves; the caller's validation and the API decide.
 */

interface AuthCard {
  value: ConnectorAuthMode;
  label: string;
  hint: string;
}

/**
 * The Authentication radio cards (07.4-UI-SPEC § 1, 07.14 PD-12), same markup as Transport, in two groups in this
 * fixed order: the organization's own account first, then each member's. Card test ids `mcp-auth-mode-<mode>`.
 */
export const AUTH_GROUPS: ReadonlyArray<{
  key: "org" | "member";
  testId: string;
  legend: string;
  cards: readonly AuthCard[];
}> = [
  {
    key: "org",
    testId: "mcp-auth-group-org",
    legend: "For the whole organization",
    cards: [
      { value: "org_secret", label: "Organization headers", hint: "Fixed headers, like an API key" },
      { value: "org_oauth", label: "Organization sign-in", hint: "An admin signs in once for everyone" },
      {
        value: "org_client_credentials",
        label: "Client credentials",
        hint: "A client ID and secret, no browser sign-in",
      },
    ],
  },
  {
    key: "member",
    testId: "mcp-auth-group-member",
    legend: "Each member's own account",
    cards: [
      {
        value: "per_member_oauth",
        label: "Member sign-in",
        hint: "Each person signs in with their own account",
      },
      { value: "per_member_secret", label: "Member key", hint: "Each person pastes their own key" },
    ],
  },
];

export const AUTH_MODES: readonly AuthCard[] = AUTH_GROUPS.flatMap((g) => g.cards);

/** The line under the cards: what the chosen mode means for `server` (the server's name, or "this server"). */
export function modeExplanation(mode: ConnectorAuthMode, server: string, restricted = false): string {
  switch (mode) {
    case "provider_hosted":
      return "Advanced connection (Composio). Each member signs in with their own account.";
    case "inventory_public":
      return "Reads public inventory availability from an operator-verified server. No account or credentials are used.";
    case "per_member_oauth":
      return "Each member connects in Settings › Connections. Bots act with the account of whoever asks; results stay in that person's private chats unless they allow a conversation.";
    case "per_member_secret":
      return "Each member adds a key in Settings › Connections. Tandem sends it as the header below; bots never see it.";
    case "org_oauth":
      if (restricted) {
        return "Only people with access can ask agents to use the organization’s account. The token stays on the server.";
      }
      return "An admin signs in once with the organization's account. Every member's bots use it wherever organization tools are allowed. The token stays on the server.";
    case "org_client_credentials":
      if (restricted) {
        return `Only people with access can use these credentials through agents. Tandem uses this client ID and secret to get tokens from ${server}.`;
      }
      return `Tandem gets tokens from ${server}'s sign-in server with this client ID and secret. Every member's bots use them wherever organization tools are allowed.`;
    default:
      if (restricted) return `Only people with access can ask agents to call ${server} with these headers.`;
      return `Bots call ${server} with the headers below, whoever asks. Use it for shared tools.`;
  }
}

/** 44 px touch targets below `md` (UI-SPEC: every control at 390). */
const TOUCH = "max-md:h-11";

/**
 * The Authentication fieldset (`mcp-auth-modes`): the two groups of radio cards, a disabled card's reason in place of
 * its hint, the HTTPS note when sign-in is unavailable on this instance, and the chosen mode's explanation.
 */
export function AuthModeCards({
  value,
  restricted = false,
  onChange,
  disabledReason,
  server,
  oauthAvailable,
}: {
  value: ConnectorAuthMode;
  /** An organization credential never widens a restricted server audience. */
  restricted?: boolean;
  onChange: (mode: ConnectorAuthMode) => void;
  /** Why a card can't be picked (it replaces the card's hint), or null. */
  disabledReason: (mode: ConnectorAuthMode) => string | null;
  /** The server's name in the explanation ("this server" while unnamed). */
  server: string;
  /** Sign-in works on this instance (https); false shows the HTTPS note. */
  oauthAvailable: boolean;
}) {
  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-3" data-testid="mcp-auth-modes">
      <legend className="mb-2 font-medium text-sm">Authentication</legend>
      {AUTH_GROUPS.map((g) => (
        <fieldset key={g.key} className="grid min-w-0 gap-1.5" data-testid={g.testId}>
          <legend className="mb-1.5 font-semibold text-muted-foreground text-xs">
            {restricted && g.key === "org" ? "Shared organization account" : g.legend}
          </legend>
          <div className={cn("grid gap-2", g.cards.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
            {g.cards.map((m) => {
              const reason = disabledReason(m.value);
              const hint = restricted && m.value === "org_oauth" ? "An admin signs in once" : m.hint;
              const disabled = reason !== null;
              const selected = value === m.value;
              return (
                <label
                  key={m.value}
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1",
                    selected && "border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30",
                    disabled && "cursor-not-allowed opacity-60",
                  )}
                  data-testid={`mcp-auth-mode-${m.value}`}
                >
                  <input
                    type="radio"
                    name="mcp-auth-mode"
                    value={m.value}
                    checked={selected}
                    disabled={disabled}
                    onChange={() => onChange(m.value)}
                    className="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium text-[13px]">{m.label}</span>
                    {/* A disabled option's reason replaces its hint, so it is read with the option. */}
                    <span className="block text-muted-foreground text-xs leading-snug">{reason ?? hint}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}
      {!oauthAvailable ? (
        <p
          role="note"
          className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-[13px] leading-snug"
          data-testid="mcp-oauth-https-hint"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          <span>
            Sign-in needs HTTPS. Run <code className="font-mono text-[12px]">pnpm ocw enable proxy</code> on
            the server, then reload this page.
          </span>
        </p>
      ) : null}
      <p
        className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground leading-snug"
        data-testid="mcp-auth-explanation"
      >
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{modeExplanation(value, server, restricted)}</span>
      </p>
    </fieldset>
  );
}

/** Scopes: one field shared by both sign-in modes and client credentials (only one block renders at a time). */
export function ScopesField({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
}) {
  return (
    <FormField id="mcp-oauth-scopes" label="Scopes" hint="Optional. Separate with spaces." error={error}>
      <Input
        id="mcp-oauth-scopes"
        value={value}
        placeholder="crm.read crm.write"
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!!error}
        aria-describedby={describedBy("mcp-oauth-scopes", error, "x")}
        autoComplete="off"
        spellCheck={false}
        className={cn("font-mono text-[13px]", TOUCH)}
        data-testid="mcp-oauth-scopes"
      />
    </FormField>
  );
}

/** `per_member_secret`: the header a member's key goes in and the prefix added before it (`mcp-member-key-fields`). */
export function MemberHeaderFields({
  header,
  prefix,
  onHeaderChange,
  onPrefixChange,
  errors = {},
}: {
  header: string;
  prefix: string;
  onHeaderChange: (value: string) => void;
  onPrefixChange: (value: string) => void;
  errors?: { header?: string | undefined; prefix?: string | undefined };
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2" data-testid="mcp-member-key-fields">
      <FormField id="mcp-member-header" label="Header name" error={errors.header}>
        <Input
          id="mcp-member-header"
          value={header}
          maxLength={64}
          onChange={(e) => onHeaderChange(e.target.value)}
          aria-invalid={!!errors.header}
          aria-describedby={describedBy("mcp-member-header", errors.header)}
          autoComplete="off"
          spellCheck={false}
          className={cn("font-mono text-[13px]", TOUCH)}
          data-testid="mcp-member-header"
        />
      </FormField>
      <FormField id="mcp-member-prefix" label="Prefix" error={errors.prefix}>
        <Input
          id="mcp-member-prefix"
          value={prefix}
          maxLength={32}
          placeholder="Bearer "
          onChange={(e) => onPrefixChange(e.target.value)}
          aria-invalid={!!errors.prefix}
          aria-describedby={errors.prefix ? "mcp-member-prefix-error" : "mcp-member-key-hint"}
          autoComplete="off"
          spellCheck={false}
          className={cn("font-mono text-[13px]", TOUCH)}
          data-testid="mcp-member-prefix"
        />
      </FormField>
      <p id="mcp-member-key-hint" className="text-[13px] text-muted-foreground sm:col-span-2">
        Members paste only the key. The prefix is added for them.
      </p>
    </div>
  );
}

/** Where the pre-registered client stands: `stored` keeps it, `edit` types a new one, `removed` deletes it on save. */
export type OAuthClientState = "stored" | "edit" | "removed";

/**
 * Both sign-in modes (`mcp-oauth-fields`): the test slot first, the redirect URI and client metadata URL to copy, the
 * client metadata switch, then the optional pre-registered client (stored, removed or typed; the secret is write-only)
 * with the scopes slot.
 */
export function OAuthClientFields({
  server,
  oauth,
  test,
  useCimd,
  onUseCimdChange,
  clientOpen,
  onClientOpenChange,
  storedClient,
  clientState,
  onClientStateChange,
  issuer,
  clientId,
  clientSecret,
  onIssuerChange,
  onClientIdChange,
  onClientSecretChange,
  errors = {},
  scopes,
}: {
  /** The server's name in the hints ("this server" while unnamed). */
  server: string;
  oauth: Pick<NonNullable<McpServerList["oauth"]>, "redirectUri" | "clientMetadataUrl">;
  /** The Test sign-in panel, shown first (the dialog's; none in places without one). */
  test?: ReactNode;
  useCimd: boolean;
  onUseCimdChange: (value: boolean) => void;
  clientOpen: boolean;
  onClientOpenChange: (open: boolean) => void;
  storedClient: Pick<ConnectorOAuthClientView, "issuer" | "clientId" | "hasSecret"> | null;
  clientState: OAuthClientState;
  onClientStateChange: (state: OAuthClientState) => void;
  issuer: string;
  clientId: string;
  clientSecret: string;
  onIssuerChange: (value: string) => void;
  onClientIdChange: (value: string) => void;
  onClientSecretChange: (value: string) => void;
  errors?: { issuer?: string | undefined; clientId?: string | undefined };
  /** The Scopes field (`ScopesField`), inside the client section. */
  scopes: ReactNode;
}) {
  return (
    <div className="grid gap-4" data-testid="mcp-oauth-fields">
      {test}
      {oauth.redirectUri ? (
        <CopyField
          id="mcp-redirect-uri"
          label="Redirect URI"
          value={oauth.redirectUri}
          hint="Register this at the provider if it asks for one."
          copyLabel="Copy redirect URI"
        />
      ) : null}
      {oauth.clientMetadataUrl ? (
        <div className="grid gap-2">
          <CopyField
            id="mcp-client-metadata-url"
            label="Client metadata URL"
            value={oauth.clientMetadataUrl}
            hint="Providers that accept client metadata documents need nothing else."
            copyLabel="Copy client metadata URL"
          />
          <p className="text-[13px] text-muted-foreground leading-snug" data-testid="mcp-cimd-hint">
            If {server}'s sign-in can't load this address (a firewall, Cloudflare bot protection or Access in
            front of this workspace), allow this path or turn off the client metadata URL.
          </p>
        </div>
      ) : null}
      {oauth.clientMetadataUrl ? (
        // biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label
        <label
          className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border bg-background px-3 py-2 max-md:min-h-11"
          data-testid="mcp-oauth-cimd"
        >
          <span className="min-w-0">
            <span className="block font-medium text-[13px]">Use the client metadata URL</span>
            <span id="mcp-oauth-cimd-hint" className="block text-muted-foreground text-xs leading-snug">
              Turn this off if {server}'s sign-in can't reach this workspace, for example behind a private
              certificate. Tandem then uses the pre-registered client or registers itself.
            </span>
          </span>
          <Switch
            checked={useCimd}
            onCheckedChange={onUseCimdChange}
            aria-label="Use the client metadata URL"
            aria-describedby="mcp-oauth-cimd-hint"
            data-testid="mcp-oauth-cimd-switch"
          />
        </label>
      ) : null}
      <div className="grid gap-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={clientOpen}
          aria-controls="mcp-oauth-client"
          onClick={() => onClientOpenChange(!clientOpen)}
          className={cn("w-fit -ml-2", TOUCH)}
          data-testid="mcp-oauth-client-toggle"
        >
          <ChevronRight className={cn("transition-transform", clientOpen && "rotate-90")} aria-hidden />
          Pre-registered client (optional)
        </Button>
        {clientOpen ? (
          <div id="mcp-oauth-client" className="grid gap-4 border-l-2 pl-3">
            {clientState === "stored" && storedClient ? (
              <div
                className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-dashed px-3 py-2 text-xs"
                data-testid="mcp-oauth-client-stored"
              >
                <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 break-all text-muted-foreground">
                  Issuer <span className="font-mono text-foreground">{storedClient.issuer}</span> · Client ID{" "}
                  <span className="font-mono text-foreground">{storedClient.clientId}</span> ·{" "}
                  {storedClient.hasSecret ? "Secret set" : "No secret"}
                </span>
                <span className="flex gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={TOUCH}
                    onClick={() => {
                      onIssuerChange(storedClient.issuer);
                      onClientIdChange(storedClient.clientId);
                      onClientStateChange("edit");
                    }}
                  >
                    Replace
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={TOUCH}
                    onClick={() => onClientStateChange("removed")}
                    data-testid="mcp-oauth-client-remove"
                  >
                    Remove
                  </Button>
                </span>
              </div>
            ) : clientState === "removed" ? (
              <p className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-muted-foreground text-xs">
                <span className="flex-1">The pre-registered client is removed when you save.</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={TOUCH}
                  onClick={() => onClientStateChange(storedClient ? "stored" : "edit")}
                >
                  Keep it
                </Button>
              </p>
            ) : (
              <>
                <FormField id="mcp-oauth-issuer" label="Issuer URL" error={errors.issuer}>
                  <Input
                    id="mcp-oauth-issuer"
                    type="url"
                    inputMode="url"
                    value={issuer}
                    placeholder="https://auth.example.com"
                    onChange={(e) => onIssuerChange(e.target.value)}
                    aria-invalid={!!errors.issuer}
                    aria-describedby={describedBy("mcp-oauth-issuer", errors.issuer)}
                    autoComplete="off"
                    spellCheck={false}
                    className={cn("font-mono text-[13px]", TOUCH)}
                    data-testid="mcp-oauth-issuer"
                  />
                </FormField>
                <FormField id="mcp-oauth-client-id" label="Client ID" error={errors.clientId}>
                  <Input
                    id="mcp-oauth-client-id"
                    value={clientId}
                    maxLength={256}
                    placeholder="ocw-production"
                    onChange={(e) => onClientIdChange(e.target.value)}
                    aria-invalid={!!errors.clientId}
                    aria-describedby={describedBy("mcp-oauth-client-id", errors.clientId)}
                    autoComplete="off"
                    spellCheck={false}
                    className={cn("font-mono text-[13px]", TOUCH)}
                    data-testid="mcp-oauth-client-id"
                  />
                </FormField>
                <FormField id="mcp-oauth-client-secret" label="Client secret" hint="Optional. Write-only.">
                  <Input
                    id="mcp-oauth-client-secret"
                    type="password"
                    value={clientSecret}
                    maxLength={4096}
                    onChange={(e) => onClientSecretChange(e.target.value)}
                    aria-describedby="mcp-oauth-client-secret-hint"
                    autoComplete="new-password"
                    spellCheck={false}
                    className={cn("font-mono text-[13px]", TOUCH)}
                    data-testid="mcp-oauth-client-secret"
                  />
                </FormField>
              </>
            )}
            {scopes}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * `org_client_credentials` (`mcp-cc-fields`): the client ID (an identifier, shown), the write-only secret (a stored one
 * reads "Secret set" + Replace while it is kept), the optional token URL, then the scopes and test slots.
 */
export function ClientCredentialsFields({
  clientId,
  onClientIdChange,
  secret,
  onSecretChange,
  keepsStoredSecret,
  onReplaceSecret,
  canKeepSecret,
  onKeepSecret,
  tokenUrl,
  onTokenUrlChange,
  errors = {},
  scopes,
  test,
}: {
  clientId: string;
  onClientIdChange: (value: string) => void;
  secret: string;
  onSecretChange: (value: string) => void;
  /** A stored secret is kept for this client: "Secret set" + Replace instead of the field. */
  keepsStoredSecret: boolean;
  onReplaceSecret: () => void;
  /** Replacing a stored secret: offer "Keep the saved secret" beside the field. */
  canKeepSecret: boolean;
  onKeepSecret: () => void;
  tokenUrl: string;
  onTokenUrlChange: (value: string) => void;
  errors?: { clientId?: string | undefined; secret?: string | undefined; tokenUrl?: string | undefined };
  scopes: ReactNode;
  test?: ReactNode;
}) {
  return (
    <div className="grid gap-4" data-testid="mcp-cc-fields">
      <FormField id="mcp-cc-client-id" label="Client ID" error={errors.clientId}>
        <Input
          id="mcp-cc-client-id"
          value={clientId}
          maxLength={256}
          placeholder="ocw-production"
          onChange={(e) => onClientIdChange(e.target.value)}
          aria-invalid={!!errors.clientId}
          aria-describedby={describedBy("mcp-cc-client-id", errors.clientId)}
          autoComplete="off"
          spellCheck={false}
          className={cn("font-mono text-[13px]", TOUCH)}
          data-testid="mcp-cc-client-id"
        />
      </FormField>
      {keepsStoredSecret ? (
        <div className="grid gap-2">
          <span className="font-medium text-sm">Client secret</span>
          <div
            className="flex min-w-0 items-center gap-2 rounded-lg border border-dashed px-3 py-1.5 text-xs max-md:min-h-11"
            data-testid="mcp-cc-secret-stored"
          >
            <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">Secret set</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={TOUCH}
              onClick={onReplaceSecret}
              data-testid="mcp-cc-secret-replace"
            >
              Replace
            </Button>
          </div>
        </div>
      ) : (
        <FormField
          id="mcp-cc-client-secret"
          label="Client secret"
          hint="Write-only. Never shown again."
          error={errors.secret}
          action={
            canKeepSecret ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn("-my-1", TOUCH)}
                onClick={onKeepSecret}
                data-testid="mcp-cc-secret-keep"
              >
                Keep the saved secret
              </Button>
            ) : null
          }
        >
          <Input
            id="mcp-cc-client-secret"
            type="password"
            value={secret}
            maxLength={4096}
            onChange={(e) => onSecretChange(e.target.value)}
            aria-invalid={!!errors.secret}
            aria-describedby={describedBy("mcp-cc-client-secret", errors.secret, "x")}
            autoComplete="new-password"
            spellCheck={false}
            className={cn("font-mono text-[13px]", TOUCH)}
            data-testid="mcp-cc-client-secret"
          />
        </FormField>
      )}
      <FormField
        id="mcp-cc-token-url"
        label="Token URL (optional)"
        hint="Leave empty to use the server's published sign-in information."
        error={errors.tokenUrl}
      >
        <Input
          id="mcp-cc-token-url"
          type="url"
          inputMode="url"
          value={tokenUrl}
          maxLength={2000}
          placeholder="https://auth.example.com/oauth/token"
          onChange={(e) => onTokenUrlChange(e.target.value)}
          aria-invalid={!!errors.tokenUrl}
          aria-describedby={describedBy("mcp-cc-token-url", errors.tokenUrl, "x")}
          autoComplete="off"
          spellCheck={false}
          className={cn("font-mono text-[13px]", TOUCH)}
          data-testid="mcp-cc-token-url"
        />
      </FormField>
      {scopes}
      {test}
    </div>
  );
}

/** A read-only URL the admin copies to the provider; it scrolls inside its input and never widens the dialog. */
function CopyField({
  id,
  label,
  value,
  hint,
  copyLabel,
}: {
  id: string;
  label: string;
  value: string;
  hint: string;
  copyLabel: string;
}) {
  const { copy, copied } = useCopy(2000);
  const done = copied === value;
  return (
    <FormField id={id} label={label} hint={hint}>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={id}
          value={value}
          readOnly
          aria-describedby={`${id}-hint`}
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          className={cn("min-w-0 flex-1 bg-muted/40 font-mono text-[13px] dark:bg-input/20", TOUCH)}
          data-testid={id}
        />
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label={copyLabel}
          onClick={() => void copy(value)}
          className="shrink-0 max-md:size-11"
          data-testid={`${id}-copy`}
        >
          {done ? <Check /> : <Copy />}
        </Button>
        <span className="sr-only" aria-live="polite">
          {done ? "Copied" : ""}
        </span>
      </div>
    </FormField>
  );
}
