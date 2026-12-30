"use client";

import {
  authFailureFix,
  type ClientCredentialsInput,
  type ConnectorAccountChoice,
  type ConnectorAuthMode,
  type CreateMcpServerRequest,
  isAllowedInjectionHeader,
  isApiConnector,
  isPerMemberMode,
  isSandboxedStdio,
  McpAudienceImpact,
  type McpHeaderInput,
  McpHeaderName,
  McpMemberHeaderPrefix,
  type McpServer,
  type McpServerAudience,
  type McpServerList,
  type McpTransport,
  type OrgConnection,
  rendersInCell,
  type UpdateMcpServerRequest,
  usesConnectorProxy,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { Lock, Plus, Save, ShieldCheck, Unplug, X } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog as PlainDialog,
  DialogContent as PlainDialogContent,
  DialogDescription as PlainDialogDescription,
  DialogFooter as PlainDialogFooter,
  DialogHeader as PlainDialogHeader,
  DialogTitle as PlainDialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { api, errorMessage, isApiError } from "@/lib/api";
import {
  CredentialsRefusedError,
  connectionsExistCount,
  isOrgConnectionExists,
  useCreateMcpServer,
  useSaveClientCredentials,
  useUpdateMcpServer,
} from "@/lib/mcp-queries";
import {
  type CredentialConfirm,
  clearConnectionsCopy,
  credentialConfirmation,
  stepLabel,
  stepOfFailure,
} from "@/lib/org-connection-format";
import { cn } from "@/lib/utils";
import { AudiencePicker, audienceDraft, sameAudience } from "./audience-picker";
import {
  AUTH_MODES,
  AuthModeCards,
  ClientCredentialsFields,
  MemberHeaderFields,
  OAuthClientFields,
  ScopesField,
} from "./auth-mode-cards";
import { AuthTestPanel } from "./auth-test-panel";

export const TRANSPORTS: Array<{ value: McpTransport; label: string; hint: string }> = [
  { value: "streamable-http", label: "Streamable HTTP", hint: "Most current MCP servers" },
  { value: "sse", label: "SSE (legacy)", hint: "Older servers with an /sse endpoint" },
  { value: "sandboxed-stdio", label: "Sandboxed stdio", hint: "A vetted local server in the sandbox" },
];

/** The Authentication cards moved to `auth-mode-cards.tsx` (07.26-09); re-exported so existing imports keep working. */
export { AUTH_GROUPS, AUTH_MODES } from "./auth-mode-cards";

/**
 * What a connector card's "Add to the organization" fills in for a new server (07.26 D-25, UI-SPEC R14): nothing is
 * saved until the admin presses Add, and the dialog's validation, test and the API decide as for any add.
 */
export interface McpServerPrefill {
  name: string;
  url: string;
  transport: McpTransport;
  authMode?: ConnectorAuthMode | undefined;
  memberHeaderName?: string | undefined;
}

/** The form's first values: the server being edited, else the prefill of a new one, else the empty form. */
export function serverFormInitial(
  server: McpServer | null,
  prefill: McpServerPrefill | undefined,
): {
  name: string;
  transport: McpTransport;
  url: string;
  authMode: ConnectorAuthMode;
  memberHeader: string;
  memberPrefix: string;
} {
  // Edit wins: a prefill only ever fills a new server.
  const p = server ? undefined : prefill;
  return {
    name: server?.name ?? p?.name ?? "",
    transport:
      server && !isApiConnector(server.transport) ? server.transport : (p?.transport ?? "streamable-http"),
    url: server?.url ?? p?.url ?? "",
    authMode: server?.authMode ?? p?.authMode ?? "org_secret",
    memberHeader: server?.memberHeaderName ?? p?.memberHeaderName ?? "Authorization",
    memberPrefix: server?.memberHeaderPrefix ?? "",
  };
}

/** The modes that take Scopes: both sign-in modes and client credentials (the contract's `checkConnectorAuth`). */
const takesScopes = (mode: ConnectorAuthMode) => usesOAuthSignIn(mode) || mode === "org_client_credentials";

/**
 * The client-side twin of the API's `trusted()` for an admin-entered Token URL: https, or http to the MCP server's own
 * origin; never credentials or a fragment in the URL. The API checks it again before any request.
 */
export function trustedTokenUrl(endpoint: string, serverUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  try {
    return u.origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

/** The stored client credentials of a server (client id, whether a secret is set); null when none are stored. */
function storedCredentials(server: McpServer | null): OrgConnection | null {
  const c = server?.orgConnection ?? null;
  return server?.authMode === "org_client_credentials" && c?.method === "client_credentials" ? c : null;
}

/** No OAuth URLs from an older API: assume nothing (no redirect URI to show, sign-in unavailable). */
const NO_OAUTH: NonNullable<McpServerList["oauth"]> = {
  redirectUri: "",
  clientMetadataUrl: null,
  oauthAvailable: false,
};

/** 44 px touch targets below `md` (UI-SPEC: every control at 390). */
const TOUCH = "max-md:h-11";

interface HeaderRow {
  key: number;
  name: string;
  value: string;
  /** A value is stored for this header (edit mode): it is kept unless the admin replaces it. */
  stored: boolean;
  replace: boolean;
}

type Errors = Partial<
  Record<
    | "name"
    | "url"
    | "sandboxServer"
    | "form"
    | "memberHeader"
    | "memberPrefix"
    | "issuer"
    | "clientId"
    | "scopes"
    | "ccClientId"
    | "ccSecret"
    | "ccTokenUrl"
    /** A second line under `form`: the fix line of a refused client-credentials save. */
    | "formFix",
    string
  >
> & {
  headers?: Record<number, string>;
};

let nextKey = 1;

/**
 * Add or edit an MCP server (D-13). Header values are write-only: a stored value shows as "set" and can be
 * kept or replaced, never read back; typed values leave the DOM when the dialog closes. The API validates
 * the URL policy and headers again and its message is shown inline.
 */
export function McpServerDialog({
  open,
  server,
  sandbox,
  oauth,
  prefill,
  onOpenChange,
}: {
  open: boolean;
  /** Edit this server; null = add a new one. */
  server: McpServer | null;
  /** A new server's first values (ignored when editing): 07.26's connector card "Add to the organization". */
  prefill?: McpServerPrefill | undefined;
  sandbox: McpServerList["sandbox"];
  /** The instance's OAuth URLs (redirect URI, client metadata URL, whether member sign-in is possible here). */
  oauth: McpServerList["oauth"];
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="mcp-server-dialog" className="sm:max-w-xl">
        {open ? (
          <ServerForm
            key={server?.id ?? "new"}
            server={server}
            prefill={server ? undefined : prefill}
            sandbox={sandbox}
            oauth={oauth ?? NO_OAUTH}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ServerForm({
  server,
  prefill,
  sandbox,
  oauth,
  onDone,
}: {
  server: McpServer | null;
  prefill?: McpServerPrefill | undefined;
  sandbox: McpServerList["sandbox"];
  oauth: NonNullable<McpServerList["oauth"]>;
  onDone: () => void;
}) {
  const create = useCreateMcpServer();
  /**
   * The server as last saved by this dialog: a Save whose credentials were refused has already created or updated the
   * server, so the next Save edits that state (it never adds the server twice).
   */
  const [saved, setSaved] = useState<McpServer | null>(null);
  const base = saved ?? server;
  const apiConnector = isApiConnector(base?.transport);
  const [audience, setAudience] = useState<McpServerAudience>(() => audienceDraft(server?.audience));
  // ADR-0182: a service installed for people works in their own agents, unless the admin says no here.
  const [personalAllowed, setPersonalAllowed] = useState(true);
  const [accountChoice, setAccountChoice] = useState<ConnectorAccountChoice>(
    server?.accountChoice ?? "default",
  );
  const [losing, setLosing] = useState(0);
  const [checking, setChecking] = useState(false);

  const update = useUpdateMcpServer(base?.id ?? "");
  const saveCredentials = useSaveClientCredentials();
  const editing = base !== null;
  const initial = serverFormInitial(server, prefill);
  const [name, setName] = useState(initial.name);
  const [transport, setTransport] = useState<McpTransport>(initial.transport);
  const [url, setUrl] = useState(initial.url);
  const [sandboxServer, setSandboxServer] = useState(server?.sandboxServer ?? sandbox.servers[0] ?? "");
  const [headers, setHeaders] = useState<HeaderRow[]>(
    (server?.headers ?? []).map((h) => ({
      key: nextKey++,
      name: h.name,
      value: "",
      stored: true,
      replace: false,
    })),
  );
  const [authMode, setAuthMode] = useState<ConnectorAuthMode>(initial.authMode);
  const [memberHeader, setMemberHeader] = useState(initial.memberHeader);
  const [memberPrefix, setMemberPrefix] = useState(initial.memberPrefix);
  const storedClient = server?.oauthClients.find((c) => c.method === "pre_registered") ?? null;
  /** `stored` = keep the saved client, `edit` = typing a new one, `removed` = delete it on save. */
  const [clientState, setClientState] = useState<"stored" | "edit" | "removed">(
    storedClient ? "stored" : "edit",
  );
  const [clientOpen, setClientOpen] = useState(
    storedClient !== null || (server?.oauthScopes?.length ?? 0) > 0,
  );
  const [issuer, setIssuer] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [scopes, setScopes] = useState((server?.oauthScopes ?? []).join(" "));
  // WINDOWS #179: identify OCW with its client metadata URL (default), or not when the provider cannot reach it.
  const [useCimd, setUseCimd] = useState(server?.oauthUseCimd ?? true);
  // Client credentials (07.14 D-03): the client id is an identifier and is shown; the secret is write-only, never
  // prefilled (a stored one reads "Secret set" + Replace) and cleared after a save and when the dialog closes.
  const [ccClientId, setCcClientId] = useState(storedCredentials(server)?.clientId ?? "");
  const [ccSecret, setCcSecret] = useState("");
  const [ccReplace, setCcReplace] = useState(false);
  const [ccTokenUrl, setCcTokenUrl] = useState("");
  const savedCc = storedCredentials(base);
  /** A stored secret is kept only for the same client: another client id needs its own secret (the API's rule). */
  const keepsStoredSecret =
    savedCc?.hasSecret === true && !ccReplace && ccClientId.trim() === savedCc.clientId;
  const [errors, setErrors] = useState<Errors>({});
  /** The credential-change confirmation (a mode switch or a new URL): whose accounts it deletes and the PATCH to send. */
  const [confirm, setConfirm] = useState<(CredentialConfirm & { body: UpdateMcpServerRequest }) | null>(null);
  const pending = checking || create.isPending || update.isPending || saveCredentials.isPending;
  const sandboxed = isSandboxedStdio(transport);
  const serverLabel = name.trim() || "this server";

  /** Why a card can't be picked (it replaces the card's hint), or null. */
  function disabledReason(mode: ConnectorAuthMode): string | null {
    // Accounts (the organization's or a member's) go through the API proxy: never the stdio sandbox.
    if (sandboxed && usesConnectorProxy(mode)) return "Needs a remote server";
    // Sign-in stays selectable for a server already in that mode, so an admin can still edit it.
    if (usesOAuthSignIn(mode) && !oauth.oauthAvailable && base?.authMode !== mode) return "Needs HTTPS";
    return null;
  }

  const clearError = (...keys: Array<keyof Errors>) =>
    setErrors((e) => {
      const next = { ...e, form: undefined };
      for (const k of keys) delete next[k];
      return next;
    });

  function pickTransport(t: McpTransport) {
    setTransport(t);
    // Member accounts need a remote server: the stdio sandbox falls back to the organization secret.
    if (isSandboxedStdio(t)) setAuthMode("org_secret");
  }

  function scopeList(): string[] {
    return scopes.split(/\s+/).filter(Boolean);
  }

  /** The typed client, or undefined when the admin left all its fields empty. */
  function typedClient(): { issuer: string; clientId: string; clientSecret?: string } | undefined {
    if (!issuer.trim() && !clientId.trim() && !clientSecret) return undefined;
    return {
      issuer: issuer.trim(),
      clientId: clientId.trim(),
      ...(clientSecret ? { clientSecret } : {}),
    };
  }

  const patchHeader = (key: number, patch: Partial<HeaderRow>) => {
    setHeaders((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
    setErrors((e) => ({ ...e, headers: undefined, form: undefined }));
  };

  function validate(): Errors {
    const next: Errors = {};
    if (!name.trim()) next.name = "Give the server a name";
    if (usesOAuthSignIn(authMode) && clientState === "edit") {
      const c = typedClient();
      if (c) {
        if (!/^https?:\/\/\S+$/.test(c.issuer)) next.issuer = "Enter the issuer's URL";
        if (!c.clientId) next.clientId = "Enter the client ID";
      }
    }
    if (apiConnector) return next;
    if (!sandboxed && !url.trim()) next.url = "Enter the server's URL";
    if (sandboxed && !sandboxServer) next.sandboxServer = "Pick a vetted server";
    if (authMode === "per_member_secret") {
      const h = memberHeader.trim();
      if (!h) next.memberHeader = "Enter a header name";
      else if (!McpHeaderName.safeParse(h).success) next.memberHeader = "Letters, digits and dashes only";
      else if (!isAllowedInjectionHeader(h)) next.memberHeader = `${h} can't carry a member's key`;
      if (!McpMemberHeaderPrefix.safeParse(memberPrefix).success) {
        next.memberPrefix = "The prefix can't contain line breaks";
      }
    }
    if (takesScopes(authMode) && scopeList().some((s) => s.length > 200)) {
      next.scopes = "Each scope is at most 200 characters";
    }
    if (authMode === "org_client_credentials") {
      if (!ccClientId.trim()) next.ccClientId = "Enter the client ID";
      if (!keepsStoredSecret && !ccSecret) next.ccSecret = "Enter the client secret";
      const tokenUrl = ccTokenUrl.trim();
      if (tokenUrl && !trustedTokenUrl(tokenUrl, url.trim())) {
        next.ccTokenUrl = "Use an https address (or this server's own address)";
      }
    }
    if (!rendersInCell(authMode)) return next;
    const headerErrors: Record<number, string> = {};
    const seen = new Set<string>();
    for (const h of headers) {
      const n = h.name.trim();
      if (!McpHeaderName.safeParse(n).success) headerErrors[h.key] = "Letters, digits and dashes only";
      else if (seen.has(n.toLowerCase())) headerErrors[h.key] = "This header is listed twice";
      else if ((!h.stored || h.replace) && !h.value) headerErrors[h.key] = "Enter a value";
      seen.add(n.toLowerCase());
    }
    if (Object.keys(headerErrors).length > 0) next.headers = headerErrors;
    return next;
  }

  function headerInputs(): McpHeaderInput[] {
    return headers.map((h) =>
      h.stored && !h.replace ? { name: h.name.trim(), keep: true } : { name: h.name.trim(), value: h.value },
    );
  }

  /** The chosen mode's connector fields for a new server (only that mode's: hidden blocks are discarded). */
  function createConnectorFields(): Pick<
    CreateMcpServerRequest,
    "memberHeaderName" | "memberHeaderPrefix" | "oauthScopes" | "oauthClient" | "oauthUseCimd"
  > {
    if (authMode === "per_member_secret") {
      return {
        memberHeaderName: memberHeader.trim(),
        ...(memberPrefix ? { memberHeaderPrefix: memberPrefix } : {}),
      };
    }
    if (usesOAuthSignIn(authMode)) {
      const list = scopeList();
      const client = typedClient();
      return {
        ...(list.length > 0 ? { oauthScopes: list } : {}),
        ...(client ? { oauthClient: client } : {}),
        ...(useCimd ? {} : { oauthUseCimd: false }),
      };
    }
    if (authMode === "org_client_credentials") {
      const list = scopeList();
      return list.length > 0 ? { oauthScopes: list } : {};
    }
    return {};
  }

  /** What changed in the chosen mode's connector fields (all of them on a mode switch); null clears. */
  function updateConnectorFields(
    saved: McpServer,
    modeChanged: boolean,
  ): Pick<
    UpdateMcpServerRequest,
    "memberHeaderName" | "memberHeaderPrefix" | "oauthScopes" | "oauthClient" | "oauthUseCimd"
  > {
    const out: Pick<
      UpdateMcpServerRequest,
      "memberHeaderName" | "memberHeaderPrefix" | "oauthScopes" | "oauthClient" | "oauthUseCimd"
    > = {};
    if (usesOAuthSignIn(authMode)) {
      if (clientState === "edit") {
        const c = typedClient();
        if (c) out.oauthClient = c;
      } else if (clientState === "removed") {
        out.oauthClient = null;
      }
    }
    // API definitions keep the reviewed URL, headers, auth scheme and scopes.
    if (apiConnector) return out;
    if (authMode === "per_member_secret") {
      const h = memberHeader.trim();
      if (modeChanged || h !== saved.memberHeaderName) out.memberHeaderName = h;
      if (modeChanged ? memberPrefix !== "" : memberPrefix !== (saved.memberHeaderPrefix ?? "")) {
        out.memberHeaderPrefix = memberPrefix || null;
      }
    }
    if (usesOAuthSignIn(authMode)) {
      // The server keeps the scopes, the CIMD choice and the issuer's clients between the two sign-in modes (D-14) and
      // resets them when it leaves both, so the saved DTO is the baseline in every case.
      const list = scopeList();
      if (list.join(" ") !== (saved.oauthScopes ?? []).join(" ")) {
        out.oauthScopes = list.length === 0 ? null : list;
      }
      if (useCimd !== (saved.oauthUseCimd ?? true)) out.oauthUseCimd = useCimd;
    }
    if (authMode === "org_client_credentials") {
      // The server keeps the scopes across the modes that take them; the DTO has none for the others.
      const list = scopeList();
      if (list.join(" ") !== (saved.oauthScopes ?? []).join(" "))
        out.oauthScopes = list.length === 0 ? null : list;
    }
    return out;
  }

  /** The credentials to send: a new server or client, a typed secret or Token URL; null = nothing changed. */
  function credentialsToSave(target: McpServer): ClientCredentialsInput | null {
    if (apiConnector || authMode !== "org_client_credentials") return null;
    const stored = storedCredentials(target);
    const clientId = ccClientId.trim();
    const tokenEndpoint = ccTokenUrl.trim();
    if (stored && clientId === stored.clientId && !ccSecret && !tokenEndpoint) return null;
    return {
      clientId,
      ...(ccSecret ? { clientSecret: ccSecret } : {}),
      ...(tokenEndpoint ? { tokenEndpoint } : {}),
    };
  }

  /**
   * Saves the client credentials after the server (create or update) when they changed. A refused grant keeps the
   * dialog open with the step and its fix line (closed codes only, never the provider's text); false = stop there.
   */
  async function persistCredentials(target: McpServer): Promise<boolean> {
    const body = credentialsToSave(target);
    if (!body) return true;
    try {
      await saveCredentials.mutateAsync({ serverId: target.id, body });
      setCcSecret("");
      return true;
    } catch (err) {
      if (err instanceof CredentialsRefusedError) {
        setErrors({
          form: `Client credentials failed at: ${stepLabel(stepOfFailure(err.failure))}.`,
          formFix: authFailureFix(err.failure, target.name),
        });
      } else if (isApiError(err) && err.code === "secret_required") {
        setCcReplace(true);
        setErrors({ ccSecret: errorMessage(err) });
      } else {
        showError(err);
      }
      return false;
    }
  }

  function showError(err: unknown) {
    const code = isApiError(err) ? err.code : "";
    const message = errorMessage(err);
    if (code === "invalid_url" || code === "url_required" || code === "url_not_allowed") {
      setErrors({ url: message });
    } else if (code === "unknown_sandbox_server" || code === "sandbox_unavailable") {
      setErrors({ sandboxServer: message });
    } else if (code === "member_header_forbidden" || code === "member_header_required") {
      setErrors({ memberHeader: message });
    } else if (code === "invalid_scope") {
      setErrors({ scopes: message });
    } else {
      setErrors({ form: message });
    }
  }

  function finish() {
    setHeaders([]);
    setClientSecret("");
    setCcSecret("");
    onDone();
  }

  /** The PATCH (when anything changed), then the client credentials; throws the PATCH's error for the caller. */
  async function saveUpdate(target: McpServer, body: UpdateMcpServerRequest) {
    let current = target;
    if (Object.keys(body).length > 0) {
      current = await update.mutateAsync(body);
      setSaved(current);
    }
    if (!(await persistCredentials(current))) return;
    toast.success(`${name.trim()} saved`, {
      description:
        rendersInCell(authMode) && (body.url || body.headers || body.sandboxServer || body.authMode)
          ? "Its tools are being checked again."
          : undefined,
    });
    finish();
  }

  function addedDescription(mode: ConnectorAuthMode): string {
    if (rendersInCell(mode)) return "Your bots' runtime is discovering its tools.";
    if (mode === "org_oauth") return "Connect the organization's account from its row to use its tools.";
    if (mode === "org_client_credentials") return "Its client credentials work. Bots can use its tools.";
    return "Its tools appear after the first member connects.";
  }

  async function submit(e?: FormEvent, confirmed = false) {
    e?.preventDefault();
    if (pending || (audience.kind === "units" && !audience.unitIds.length)) return;
    const next = validate();
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (base) {
      const body: UpdateMcpServerRequest = {};
      if (isPerMemberMode(authMode) && accountChoice !== (base.accountChoice ?? "default"))
        body.accountChoice = accountChoice;
      if (!sameAudience(audienceDraft(base.audience), audience)) {
        body.audience = audience;
        if (!confirmed && audience.kind !== "everyone") {
          setChecking(true);
          try {
            const impact = await api.get(
              "/api/v1/mcp-servers/" +
                base.id +
                "/audience/impact?audience=" +
                encodeURIComponent(JSON.stringify(audience)),
              { schema: McpAudienceImpact },
            );
            if (impact.losing > 0) {
              setLosing(impact.losing);
              return;
            }
          } catch (err) {
            showError(err);
            return;
          } finally {
            setChecking(false);
          }
        }
      }

      if (name.trim() !== base.name) body.name = name.trim();
      const modeChanged = !apiConnector && authMode !== base.authMode;
      if (!apiConnector) {
        if (!sandboxed && url.trim() !== (base.url ?? "")) body.url = url.trim();
        if (sandboxed && sandboxServer !== base.sandboxServer) body.sandboxServer = sandboxServer;
        if (modeChanged) body.authMode = authMode;
        if (rendersInCell(authMode)) {
          const headersChanged =
            headers.length !== base.headers.length ||
            headers.some((h) => !h.stored || h.replace) ||
            headers.some((h, i) => h.name.trim() !== base.headers[i]?.name);
          if (headersChanged) body.headers = headerInputs();
        }
      }
      Object.assign(body, updateConnectorFields(base, modeChanged));
      // Leaving a member or organization mode, or a new URL on a proxied server (07.14 review CR-01), deletes the saved
      // sign-ins and keys: ask first, with what the list already has (R4, D-08, PD-11). Nothing is sent until the
      // admin confirms.
      const asked = credentialConfirmation(base, body);
      if (asked) {
        setConfirm({ ...asked, body });
        return;
      }
      try {
        await saveUpdate(base, body);
      } catch (err) {
        // Fallback: members or the organization connected since the list loaded. The same confirmation opens.
        const reason = modeChanged ? "mode" : "url";
        const count = connectionsExistCount(err);
        if (count !== null) setConfirm({ kind: "members", count, reason, body });
        else if (isOrgConnectionExists(err)) setConfirm({ kind: "org", count: 0, reason, body });
        else showError(err);
      }
      return;
    }
    const body: CreateMcpServerRequest = {
      audience,
      ...(isPerMemberMode(authMode) ? { accountChoice } : {}),
      name: name.trim(),
      transport,
      ...(sandboxed ? { sandboxServer } : { url: url.trim() }),
      // Values typed in a hidden block are discarded: only the chosen mode's fields are sent.
      headers: rendersInCell(authMode) ? headerInputs() : [],
      orgEnabled: true,
      personalAllowed,
      trustedChaining: false,
      authMode,
      ...createConnectorFields(),
    };
    let created: McpServer;
    try {
      created = await create.mutateAsync(body);
    } catch (err) {
      showError(err);
      return;
    }
    setSaved(created);
    // The server exists from here on; refused credentials keep the dialog open on it (the next Save edits it).
    if (!(await persistCredentials(created))) return;
    toast.success(`${body.name} added`, { description: addedDescription(authMode) });
    finish();
  }

  async function confirmSwitch() {
    if (!confirm || !base) return;
    try {
      await saveUpdate(base, { ...confirm.body, clearConnections: true });
      setConfirm(null);
    } catch (err) {
      setConfirm(null);
      showError(err);
    }
  }

  /** Scopes: one field shared by both sign-in modes and client credentials (only one block renders at a time). */
  const scopesField = (
    <ScopesField
      value={scopes}
      onChange={(value) => {
        setScopes(value);
        clearError("scopes");
      }}
      error={errors.scopes}
    />
  );

  /** Test sign-in with the dialog's current values (the saved server fills what the form leaves empty). */
  const testMode =
    authMode === "per_member_oauth" || authMode === "org_oauth" || authMode === "org_client_credentials"
      ? authMode
      : null;
  const authTest =
    testMode && !sandboxed && !apiConnector ? (
      <AuthTestPanel
        server={serverLabel}
        redirectUri={oauth.redirectUri}
        values={{
          serverId: base?.id ?? null,
          url,
          transport,
          mode: testMode,
          useCimd,
          oauthClient: clientState === "edit" ? typedClient() : undefined,
          cc: { clientId: ccClientId, clientSecret: ccSecret, tokenUrl: ccTokenUrl },
          scopes: scopeList(),
        }}
      />
    ) : null;

  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle className="min-w-0 [overflow-wrap:anywhere]">
          {base ? `Edit ${base.name}` : "Add an MCP server"}
        </DialogTitle>
        <DialogDescription>Choose who can use this server and which account agents use.</DialogDescription>
      </DialogHeader>
      <DialogBody className="grid grid-cols-1 gap-5 overscroll-contain">
        <FormField id="mcp-name" label="Name" error={errors.name}>
          <Input
            id="mcp-name"
            value={name}
            maxLength={80}
            placeholder="Docs"
            onChange={(e) => {
              setName(e.target.value);
              setErrors((x) => ({ ...x, name: undefined }));
            }}
            aria-invalid={!!errors.name}
            aria-describedby={describedBy("mcp-name", errors.name)}
            className={TOUCH}
            data-testid="mcp-name"
          />
        </FormField>

        {!apiConnector ? (
          <>
            {editing ? (
              <p className="text-muted-foreground text-sm">
                Transport{" "}
                <span className="font-medium text-foreground">
                  {TRANSPORTS.find((t) => t.value === transport)?.label}
                </span>
              </p>
            ) : (
              <fieldset className="grid min-w-0 gap-1">
                <legend className="mb-1 font-medium text-sm">Transport</legend>
                <div className="flex flex-wrap items-center gap-x-4">
                  {TRANSPORTS.map((t) => {
                    const unavailable = isSandboxedStdio(t.value) && !sandbox.available;
                    return (
                      <label
                        key={t.value}
                        className={cn(
                          "inline-flex min-h-9 cursor-pointer flex-wrap items-center gap-x-2 text-[13px] max-md:min-h-11",
                          unavailable && "cursor-not-allowed text-muted-foreground",
                        )}
                        data-testid={`mcp-transport-${t.value}`}
                      >
                        <input
                          type="radio"
                          name="mcp-transport"
                          value={t.value}
                          checked={transport === t.value}
                          disabled={unavailable}
                          onChange={() => pickTransport(t.value)}
                          className="size-4 shrink-0 accent-primary"
                        />
                        {t.label}
                        {unavailable ? <span className="text-xs">(Sandbox not configured)</span> : null}
                      </label>
                    );
                  })}
                </div>
                <p className="text-muted-foreground text-xs">
                  {TRANSPORTS.find((t) => t.value === transport)?.hint}
                </p>
              </fieldset>
            )}

            {sandboxed ? (
              <FormField id="mcp-sandbox" label="Vetted server" error={errors.sandboxServer}>
                <Select
                  items={sandbox.servers.map((s) => ({ value: s, label: s }))}
                  value={sandboxServer}
                  onValueChange={(v) => v && setSandboxServer(String(v))}
                >
                  <SelectTrigger
                    id="mcp-sandbox"
                    aria-label="Vetted server"
                    className="font-mono text-[13px]"
                  />
                  <SelectContent>
                    {sandbox.servers.map((s) => (
                      <SelectItem key={s} value={s} className="font-mono text-[13px]">
                        {s}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
            ) : (
              <FormField
                id="mcp-url"
                label="URL"
                error={errors.url}
                hint="HTTPS, or http to an internal service name"
              >
                <Input
                  id="mcp-url"
                  type="url"
                  inputMode="url"
                  value={url}
                  placeholder="https://mcp.example.com/mcp"
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setErrors((x) => ({ ...x, url: undefined, form: undefined }));
                  }}
                  aria-invalid={!!errors.url}
                  aria-describedby={describedBy("mcp-url", errors.url, "x")}
                  autoComplete="off"
                  spellCheck={false}
                  className={cn("font-mono text-[13px]", TOUCH)}
                  data-testid="mcp-url"
                />
              </FormField>
            )}
          </>
        ) : null}
        <AudiencePicker
          name={serverLabel}
          value={audience}
          onChange={setAudience}
          proposer={
            server?.audience?.kind === "user"
              ? { id: server.audience.userId, name: server.audience.name }
              : undefined
          }
        />
        {editing ? null : (
          // biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label
          <label className="flex min-w-0 cursor-pointer items-center justify-between gap-3 max-lg:min-h-11">
            <span className="min-w-0">
              <span className="block font-medium text-[13px]">Allow personal agents</span>
              <span id="mcp-personal-hint" className="block text-muted-foreground text-xs">
                Works in each person's own agent, for the people chosen above. Changes still ask first.
              </span>
            </span>
            <Switch
              checked={personalAllowed}
              onCheckedChange={setPersonalAllowed}
              aria-label="Allow personal agents"
              aria-describedby="mcp-personal-hint"
              data-testid="mcp-personal"
            />
          </label>
        )}
        {!apiConnector ? (
          <AuthModeCards
            restricted={audience.kind !== "everyone"}
            value={authMode}
            onChange={(mode) => {
              setAuthMode(mode);
              clearError(
                "memberHeader",
                "memberPrefix",
                "issuer",
                "clientId",
                "scopes",
                "ccClientId",
                "ccSecret",
                "ccTokenUrl",
                "formFix",
              );
            }}
            disabledReason={disabledReason}
            server={serverLabel}
            oauthAvailable={oauth.oauthAvailable}
          />
        ) : null}
        {isPerMemberMode(authMode) ? (
          <fieldset data-testid="account-choice" className="flex min-w-0 flex-wrap gap-x-5 text-[13px]">
            <legend className="mb-1 font-medium text-sm">Members with multiple accounts</legend>
            {(["default", "ask"] as const).map((value) => (
              <label key={value} className="flex min-h-9 cursor-pointer items-center gap-2 max-lg:min-h-11">
                <input
                  type="radio"
                  name="account-choice"
                  checked={accountChoice === value}
                  onChange={() => setAccountChoice(value)}
                  className="size-4 accent-primary"
                />
                {value === "ask" ? "Ask which account to use" : "Use the default account"}
              </label>
            ))}
          </fieldset>
        ) : null}

        {usesOAuthSignIn(authMode) ? (
          <OAuthClientFields
            server={serverLabel}
            oauth={apiConnector ? { ...oauth, clientMetadataUrl: null } : oauth}
            test={authTest}
            useCimd={useCimd}
            onUseCimdChange={setUseCimd}
            clientOpen={clientOpen}
            onClientOpenChange={setClientOpen}
            storedClient={storedClient}
            clientState={clientState}
            onClientStateChange={setClientState}
            issuer={issuer}
            clientId={clientId}
            clientSecret={clientSecret}
            onIssuerChange={(value) => {
              setIssuer(value);
              clearError("issuer");
            }}
            onClientIdChange={(value) => {
              setClientId(value);
              clearError("clientId");
            }}
            onClientSecretChange={setClientSecret}
            errors={{ issuer: errors.issuer, clientId: errors.clientId }}
            scopes={apiConnector ? null : scopesField}
          />
        ) : null}

        {!apiConnector && authMode === "org_client_credentials" ? (
          <ClientCredentialsFields
            clientId={ccClientId}
            onClientIdChange={(value) => {
              setCcClientId(value);
              clearError("ccClientId", "ccSecret", "formFix");
            }}
            secret={ccSecret}
            onSecretChange={(value) => {
              setCcSecret(value);
              clearError("ccSecret", "formFix");
            }}
            keepsStoredSecret={keepsStoredSecret}
            onReplaceSecret={() => setCcReplace(true)}
            canKeepSecret={ccReplace && savedCc?.hasSecret === true}
            onKeepSecret={() => {
              setCcReplace(false);
              setCcSecret("");
              clearError("ccSecret");
            }}
            tokenUrl={ccTokenUrl}
            onTokenUrlChange={(value) => {
              setCcTokenUrl(value);
              clearError("ccTokenUrl", "formFix");
            }}
            errors={{ clientId: errors.ccClientId, secret: errors.ccSecret, tokenUrl: errors.ccTokenUrl }}
            scopes={scopesField}
            test={authTest}
          />
        ) : null}

        {!apiConnector && authMode === "per_member_secret" ? (
          <MemberHeaderFields
            header={memberHeader}
            prefix={memberPrefix}
            onHeaderChange={(value) => {
              setMemberHeader(value);
              clearError("memberHeader");
            }}
            onPrefixChange={(value) => {
              setMemberPrefix(value);
              clearError("memberPrefix");
            }}
            errors={{ header: errors.memberHeader, prefix: errors.memberPrefix }}
          />
        ) : null}

        {!apiConnector && rendersInCell(authMode) ? (
          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-sm">Headers</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={headers.length >= 8}
                className={TOUCH}
                onClick={() =>
                  setHeaders((rows) => [
                    ...rows,
                    {
                      key: nextKey++,
                      name: rows.length === 0 ? "Authorization" : "",
                      value: "",
                      stored: false,
                      replace: false,
                    },
                  ])
                }
                data-testid="mcp-add-header"
              >
                <Plus /> Add header
              </Button>
            </div>
            {headers.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-3 text-muted-foreground text-xs">
                Add a header for an API key or bearer token.
              </p>
            ) : (
              <ul className="grid gap-2">
                {headers.map((h, i) => {
                  const error = errors.headers?.[h.key];
                  const showValue = !h.stored || h.replace;
                  return (
                    <li key={h.key} className="grid gap-1" data-testid="mcp-header-row">
                      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto]">
                        <Input
                          value={h.name}
                          onChange={(e) => patchHeader(h.key, { name: e.target.value })}
                          readOnly={h.stored}
                          placeholder="Header"
                          aria-label={`Header ${i + 1} name`}
                          aria-invalid={!!error}
                          spellCheck={false}
                          className={cn("font-mono text-[13px]", TOUCH, h.stored && "bg-muted/40")}
                          data-testid="mcp-header-name"
                        />
                        <div className="col-span-2 row-start-2 sm:col-span-1 sm:row-start-auto">
                          {showValue ? (
                            <Input
                              type="password"
                              value={h.value}
                              onChange={(e) => patchHeader(h.key, { value: e.target.value })}
                              placeholder={h.stored ? "New value" : "Value"}
                              autoComplete="new-password"
                              spellCheck={false}
                              aria-label={`${h.name || `Header ${i + 1}`} value`}
                              aria-invalid={!!error}
                              className={cn("font-mono text-[13px]", TOUCH)}
                              data-testid="mcp-header-value"
                            />
                          ) : (
                            <span className="flex h-9 items-center gap-2 rounded-md border border-dashed px-3 text-muted-foreground text-xs max-md:h-11">
                              <Lock className="size-3.5 shrink-0" aria-hidden />
                              <span className="truncate">Value set, hidden</span>
                            </span>
                          )}
                        </div>
                        <div className="col-start-2 row-start-1 flex items-center gap-1 sm:col-start-auto sm:row-start-auto">
                          {h.stored ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className={TOUCH}
                              onClick={() => patchHeader(h.key, { replace: !h.replace, value: "" })}
                            >
                              {h.replace ? "Keep" : "Replace"}
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="max-md:size-11"
                            aria-label={`Remove header ${h.name || i + 1}`}
                            onClick={() => setHeaders((rows) => rows.filter((r) => r.key !== h.key))}
                          >
                            <X />
                          </Button>
                        </div>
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
        ) : null}

        {errors.form ? (
          <p
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-[13px] text-destructive"
            data-testid="mcp-form-error"
          >
            <span className="block font-medium">{errors.form}</span>
            {errors.formFix ? <span className="mt-0.5 block">{errors.formFix}</span> : null}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone} disabled={pending} className={TOUCH}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={pending || (audience.kind === "units" && !audience.unitIds.length)}
          className={TOUCH}
          data-testid="mcp-save"
        >
          {pending ? <Spinner /> : editing ? <Save /> : <Plus />}
          {editing ? "Save" : "Add server"}
        </Button>
      </DialogFooter>
      <PlainDialog
        open={losing > 0}
        onOpenChange={(o) => {
          if (!o) setLosing(0);
        }}
      >
        <PlainDialogContent className="sm:max-w-md" data-testid="narrow-audience-dialog">
          <PlainDialogHeader>
            <PlainDialogTitle>Change who can use {serverLabel}?</PlainDialogTitle>
            <PlainDialogDescription>
              {losing} {losing === 1 ? "person" : "people"} who connected it will lose access. Their accounts
              are kept, and they get access back if you add them again.
            </PlainDialogDescription>
          </PlainDialogHeader>
          <PlainDialogFooter>
            <Button type="button" className={TOUCH} variant="outline" onClick={() => setLosing(0)}>
              Cancel
            </Button>
            <Button
              type="button"
              className={TOUCH}
              onClick={() => {
                setLosing(0);
                void submit(undefined, true);
              }}
            >
              Change
            </Button>
          </PlainDialogFooter>
        </PlainDialogContent>
      </PlainDialog>
      {base ? (
        <ClearConnectionsDialog
          open={confirm !== null}
          confirm={confirm ?? { kind: "members", count: 0, reason: "mode" }}
          serverName={base.name}
          toMode={authMode}
          pending={pending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void confirmSwitch()}
        />
      ) : null}
    </form>
  );
}

/**
 * The confirmation before a mode switch or a URL change that deletes saved accounts (UI-SPEC § 1, 07.14 PD-11/PD-12,
 * review CR-01): `members` = "Disconnect {n} members?", `org` = the organization's account (PD-12 copy). Focus starts
 * on Cancel; nothing is revoked at the provider, so the copy promises only that the saved sign-ins and keys are deleted.
 */
function ClearConnectionsDialog({
  open,
  confirm,
  serverName,
  toMode,
  pending,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  confirm: CredentialConfirm;
  serverName: string;
  toMode: ConnectorAuthMode;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const label = AUTH_MODES.find((m) => m.value === toMode)?.label ?? toMode;
  const kind = confirm.kind;
  const copy = clearConnectionsCopy(confirm, serverName, { mode: toMode, label });
  return (
    <PlainDialog open={open} onOpenChange={(o) => !o && !pending && onCancel()}>
      <PlainDialogContent
        data-testid="mcp-clear-connections-confirm"
        data-kind={kind}
        initialFocus={cancelRef}
      >
        <PlainDialogHeader>
          <span className="mb-1 flex size-10 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive shadow-xs">
            <Unplug className="size-5" strokeWidth={1.75} aria-hidden />
          </span>
          <PlainDialogTitle>{copy.title}</PlainDialogTitle>
          <PlainDialogDescription>{copy.body}</PlainDialogDescription>
        </PlainDialogHeader>
        <PlainDialogFooter>
          <Button ref={cancelRef} variant="outline" onClick={onCancel} disabled={pending} className={TOUCH}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={onConfirm}
            disabled={pending}
            className={TOUCH}
            data-testid="mcp-clear-connections-submit"
          >
            {pending ? <Spinner /> : <Unplug />}
            {copy.action}
          </Button>
        </PlainDialogFooter>
      </PlainDialogContent>
    </PlainDialog>
  );
}
