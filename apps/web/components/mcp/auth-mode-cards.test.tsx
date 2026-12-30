import { type ConnectorAuthMode, McpServer, type McpServerList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AuthModeCards,
  ClientCredentialsFields,
  MemberHeaderFields,
  OAuthClientFields,
  ScopesField,
} from "./auth-mode-cards";
import { AUTH_GROUPS, AUTH_MODES, McpServerDialog, serverFormInitial } from "./mcp-server-dialog";

/**
 * 07.26-09 Task 2 (D-25, D-28; UI-SPEC R14): the MCP dialog's sign-in cards and per-mode field blocks are extracted so
 * the proposal review sheet shows the same markup. The inline snapshots cover the shared mode controls. The panel dialog renders in place here (no portal in node).
 */

vi.mock("@/components/ui/panel-dialog", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ children }: { children?: ReactNode }) => children,
    DialogContent: Box,
    DialogBody: Box,
    DialogDescription: Box,
    DialogFooter: Box,
    DialogHeader: Box,
    DialogTitle: Box,
  };
});

const SERVER_ID = "00000000-0000-4000-8000-0000000000a1";
const SANDBOX: McpServerList["sandbox"] = { available: false, servers: [] };
const OAUTH_ON: NonNullable<McpServerList["oauth"]> = {
  redirectUri: "https://ocw.acme.example/api/v1/connectors/oauth/callback",
  clientMetadataUrl: "https://ocw.acme.example/api/v1/connectors/oauth/client.json",
  oauthAvailable: true,
};
const OAUTH_OFF: NonNullable<McpServerList["oauth"]> = {
  redirectUri: "",
  clientMetadataUrl: null,
  oauthAvailable: false,
};

function server(mode: ConnectorAuthMode, over: Record<string, unknown> = {}): McpServer {
  return McpServer.parse({
    id: SERVER_ID,
    name: "Docs",
    safeName: "m0123abcd",
    transport: "streamable-http",
    url: "https://mcp.acme.example/mcp",
    sandboxServer: null,
    headers: [],
    orgEnabled: true,
    personalAllowed: false,
    trustedChaining: false,
    status: "ready",
    statusDetail: null,
    probedAt: null,
    tools: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    authMode: mode,
    ...over,
  });
}

function dialog(srv: McpServer | null, oauth: NonNullable<McpServerList["oauth"]> = OAUTH_ON): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <McpServerDialog open server={srv} sandbox={SANDBOX} oauth={oauth} onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
}

/** The outermost element carrying `data-testid="<id>"`, with its whole subtree. */
function block(html: string, testId: string): string | null {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return null;
  const start = html.lastIndexOf("<", at);
  const tag = /^<([a-z0-9]+)/.exec(html.slice(start))?.[1] ?? "";
  let depth = 0;
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "g");
  re.lastIndex = start;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    // React's generated ids depend on the element's depth in the tree, not on what it shows.
    if (depth === 0) return html.slice(start, m.index + m[0].length).replace(/_R_[A-Za-z0-9]+_/g, "_R_id_");
  }
  return null;
}

describe("Editing an API connector", () => {
  it.each(["per_member_secret", "per_member_oauth"] as const)(
    "keeps the definition locked for %s",
    (mode) => {
      const html = dialog(server(mode, { transport: "http-api", url: null, oauthScopes: ["items.read"] }));
      for (const id of ["mcp-name", "audience-picker", "account-choice"]) {
        expect(html).toContain(`data-testid="${id}"`);
      }
      expect(html.includes('data-testid="mcp-oauth-client-toggle"')).toBe(mode === "per_member_oauth");
      expect(html).not.toMatch(
        /data-testid="mcp-(transport-|url|auth-modes|member-key-fields|oauth-scopes|auth-test|oauth-cimd|client-metadata-url|cc-fields)/,
      );
    },
  );
});

describe("shared authentication markup in the dialog and review sheet", () => {
  it("the Authentication cards, a new server, sign-in unavailable", () => {
    expect(block(dialog(null, OAUTH_OFF), "mcp-auth-modes")).toMatchInlineSnapshot(
      `"<fieldset class="grid min-w-0 grid-cols-1 gap-3" data-testid="mcp-auth-modes"><legend class="mb-2 font-medium text-sm">Authentication</legend><fieldset class="grid min-w-0 gap-1.5" data-testid="mcp-auth-group-org"><legend class="mb-1.5 font-semibold text-muted-foreground text-xs">For the whole organization</legend><div class="grid gap-2 sm:grid-cols-3"><label class="flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1 border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30" data-testid="mcp-auth-mode-org_secret"><input type="radio" class="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only" name="mcp-auth-mode" checked="" value="org_secret"/><span class="min-w-0"><span class="block font-medium text-[13px]">Organization headers</span><span class="block text-muted-foreground text-xs leading-snug">Fixed headers, like an API key</span></span></label><label class="flex items-start gap-2.5 rounded-lg border bg-card p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1 cursor-not-allowed opacity-60" data-testid="mcp-auth-mode-org_oauth"><input type="radio" disabled="" class="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only" name="mcp-auth-mode" value="org_oauth"/><span class="min-w-0"><span class="block font-medium text-[13px]">Organization sign-in</span><span class="block text-muted-foreground text-xs leading-snug">Needs HTTPS</span></span></label><label class="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1" data-testid="mcp-auth-mode-org_client_credentials"><input type="radio" class="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only" name="mcp-auth-mode" value="org_client_credentials"/><span class="min-w-0"><span class="block font-medium text-[13px]">Client credentials</span><span class="block text-muted-foreground text-xs leading-snug">A client ID and secret, no browser sign-in</span></span></label></div></fieldset><fieldset class="grid min-w-0 gap-1.5" data-testid="mcp-auth-group-member"><legend class="mb-1.5 font-semibold text-muted-foreground text-xs">Each member&#x27;s own account</legend><div class="grid gap-2 sm:grid-cols-2"><label class="flex items-start gap-2.5 rounded-lg border bg-card p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1 cursor-not-allowed opacity-60" data-testid="mcp-auth-mode-per_member_oauth"><input type="radio" disabled="" class="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only" name="mcp-auth-mode" value="per_member_oauth"/><span class="min-w-0"><span class="block font-medium text-[13px]">Member sign-in</span><span class="block text-muted-foreground text-xs leading-snug">Needs HTTPS</span></span></label><label class="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring motion-safe:transition-colors max-md:min-h-11 sm:flex-col sm:gap-1" data-testid="mcp-auth-mode-per_member_secret"><input type="radio" class="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only" name="mcp-auth-mode" value="per_member_secret"/><span class="min-w-0"><span class="block font-medium text-[13px]">Member key</span><span class="block text-muted-foreground text-xs leading-snug">Each person pastes their own key</span></span></label></div></fieldset><p role="note" class="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-[13px] leading-snug" data-testid="mcp-oauth-https-hint"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-triangle-alert lucide-alert-triangle mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path></svg><span>Sign-in needs HTTPS. Run <code class="font-mono text-[12px]">pnpm ocw enable proxy</code> on the server, then reload this page.</span></p><p class="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground leading-snug" data-testid="mcp-auth-explanation"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-info mt-0.5 size-3.5 shrink-0" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M12 16v-4"></path><path d="M12 8h.01"></path></svg><span class="min-w-0 [overflow-wrap:anywhere]">Bots call this server with the headers below, whoever asks. Use it for shared tools.</span></p></fieldset>"`,
    );
  });

  it("the member key fields", () => {
    const html = dialog(
      server("per_member_secret", { memberHeaderName: "X-Api-Key", memberHeaderPrefix: "Token " }),
    );
    expect(block(html, "mcp-member-key-fields")).toMatchInlineSnapshot(
      `"<div class="grid gap-4 sm:grid-cols-2" data-testid="mcp-member-key-fields"><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-member-header">Header name</label></div><input id="mcp-member-header" data-slot="input" maxLength="64" aria-invalid="false" autoComplete="off" spellCheck="false" data-testid="mcp-member-header" class="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 dark:bg-input/25 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 font-mono text-[13px] max-md:h-11" value="X-Api-Key"/></div><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-member-prefix">Prefix</label></div><input id="mcp-member-prefix" data-slot="input" maxLength="32" placeholder="Bearer " aria-invalid="false" aria-describedby="mcp-member-key-hint" autoComplete="off" spellCheck="false" data-testid="mcp-member-prefix" class="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 dark:bg-input/25 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 font-mono text-[13px] max-md:h-11" value="Token "/></div><p id="mcp-member-key-hint" class="text-[13px] text-muted-foreground sm:col-span-2">Members paste only the key. The prefix is added for them.</p></div>"`,
    );
  });

  it("the sign-in fields with a stored pre-registered client", () => {
    const html = dialog(
      server("per_member_oauth", {
        oauthScopes: ["docs.read"],
        oauthClients: [
          {
            issuer: "https://auth.acme.example",
            clientId: "ocw-docs",
            hasSecret: true,
            method: "pre_registered",
          },
        ],
      }),
    );
    expect(block(html, "mcp-oauth-fields")).toMatchInlineSnapshot(
      `"<div class="grid gap-4" data-testid="mcp-oauth-fields"><div class="grid min-w-0 gap-3 rounded-lg border bg-muted/20 p-3" data-testid="mcp-auth-test-panel"><div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"><p class="min-w-0 flex-1 basis-48 text-[13px] text-muted-foreground leading-snug">Check Docs&#x27;s sign-in before saving. Nothing is stored.</p><button type="button" tabindex="0" data-slot="button" data-testid="mcp-auth-test" class="inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 border border-border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/20 dark:hover:bg-input/40 h-8 gap-1.5 rounded-md px-3 text-[13px] has-[&gt;svg]:px-2.5 max-md:h-11"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-stethoscope" aria-hidden="true"><path d="M11 2v2"></path><path d="M5 2v2"></path><path d="M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1"></path><path d="M8 15a6 6 0 0 0 12 0v-3"></path><circle cx="20" cy="10" r="2"></circle></svg>Test sign-in</button></div><p class="sr-only" aria-live="polite"></p></div><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-redirect-uri">Redirect URI</label></div><div class="flex min-w-0 items-center gap-2"><input id="mcp-redirect-uri" data-slot="input" readOnly="" aria-describedby="mcp-redirect-uri-hint" spellCheck="false" data-testid="mcp-redirect-uri" class="flex h-9 w-full rounded-md border border-input px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 min-w-0 flex-1 bg-muted/40 font-mono text-[13px] dark:bg-input/20 max-md:h-11" value="https://ocw.acme.example/api/v1/connectors/oauth/callback"/><button type="button" tabindex="0" data-slot="button" aria-label="Copy redirect URI" data-testid="mcp-redirect-uri-copy" class="inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium text-sm outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 border border-border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/20 dark:hover:bg-input/40 size-8 shrink-0 max-md:size-11"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-copy" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg></button><span class="sr-only" aria-live="polite"></span></div><p id="mcp-redirect-uri-hint" class="text-[13px] text-muted-foreground">Register this at the provider if it asks for one.</p></div><div class="grid gap-2"><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-client-metadata-url">Client metadata URL</label></div><div class="flex min-w-0 items-center gap-2"><input id="mcp-client-metadata-url" data-slot="input" readOnly="" aria-describedby="mcp-client-metadata-url-hint" spellCheck="false" data-testid="mcp-client-metadata-url" class="flex h-9 w-full rounded-md border border-input px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 min-w-0 flex-1 bg-muted/40 font-mono text-[13px] dark:bg-input/20 max-md:h-11" value="https://ocw.acme.example/api/v1/connectors/oauth/client.json"/><button type="button" tabindex="0" data-slot="button" aria-label="Copy client metadata URL" data-testid="mcp-client-metadata-url-copy" class="inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium text-sm outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 border border-border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/20 dark:hover:bg-input/40 size-8 shrink-0 max-md:size-11"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-copy" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg></button><span class="sr-only" aria-live="polite"></span></div><p id="mcp-client-metadata-url-hint" class="text-[13px] text-muted-foreground">Providers that accept client metadata documents need nothing else.</p></div><p class="text-[13px] text-muted-foreground leading-snug" data-testid="mcp-cimd-hint">If Docs&#x27;s sign-in can&#x27;t load this address (a firewall, Cloudflare bot protection or Access in front of this workspace), allow this path or turn off the client metadata URL.</p></div><label class="flex cursor-pointer items-start justify-between gap-3 rounded-lg border bg-background px-3 py-2 max-md:min-h-11" data-testid="mcp-oauth-cimd"><span class="min-w-0"><span class="block font-medium text-[13px]">Use the client metadata URL</span><span id="mcp-oauth-cimd-hint" class="block text-muted-foreground text-xs leading-snug">Turn this off if Docs&#x27;s sign-in can&#x27;t reach this workspace, for example behind a private certificate. Tandem then uses the pre-registered client or registers itself.</span></span><span data-checked="" role="switch" tabindex="0" id="base-ui-_R_id_" aria-checked="true" data-slot="switch" aria-label="Use the client metadata URL" aria-describedby="mcp-oauth-cimd-hint" data-testid="mcp-oauth-cimd-switch" class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-input shadow-xs outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40 data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50 dark:bg-input/80 dark:data-checked:bg-primary"><span data-checked="" class="pointer-events-none block size-4 translate-x-0.5 rounded-full bg-background shadow-sm ring-0 transition-transform data-checked:translate-x-[18px] dark:data-checked:bg-primary-foreground"></span></span><input id="base-ui-_R_id_" style="clip-path:inset(50%);overflow:hidden;white-space:nowrap;border:0;padding:0;width:1px;height:1px;margin:-1px;position:fixed;top:0;left:0" tabindex="-1" type="checkbox" aria-hidden="true" checked=""/></label><div class="grid gap-3"><button type="button" tabindex="0" data-slot="button" aria-expanded="true" aria-controls="mcp-oauth-client" data-testid="mcp-oauth-client-toggle" class="inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/60 h-8 gap-1.5 rounded-md px-3 text-[13px] has-[&gt;svg]:px-2.5 w-fit -ml-2 max-md:h-11"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-right transition-transform rotate-90" aria-hidden="true"><path d="m9 18 6-6-6-6"></path></svg>Pre-registered client (optional)</button><div id="mcp-oauth-client" class="grid gap-4 border-l-2 pl-3"><div class="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-dashed px-3 py-2 text-xs" data-testid="mcp-oauth-client-stored"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-lock size-3.5 shrink-0 text-muted-foreground" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg><span class="min-w-0 flex-1 break-all text-muted-foreground">Issuer <span class="font-mono text-foreground">https://auth.acme.example</span> · Client ID <span class="font-mono text-foreground">ocw-docs</span> · Secret set</span><span class="flex gap-1"><button type="button" tabindex="0" data-slot="button" class="inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/60 h-8 gap-1.5 rounded-md px-3 text-[13px] has-[&gt;svg]:px-2.5 max-md:h-11">Replace</button><button type="button" tabindex="0" data-slot="button" data-testid="mcp-oauth-client-remove" class="inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/60 h-8 gap-1.5 rounded-md px-3 text-[13px] has-[&gt;svg]:px-2.5 max-md:h-11">Remove</button></span></div><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-oauth-scopes">Scopes</label></div><input id="mcp-oauth-scopes" data-slot="input" placeholder="crm.read crm.write" aria-invalid="false" aria-describedby="mcp-oauth-scopes-hint" autoComplete="off" spellCheck="false" data-testid="mcp-oauth-scopes" class="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 dark:bg-input/25 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 font-mono text-[13px] max-md:h-11" value="docs.read"/><p id="mcp-oauth-scopes-hint" class="text-[13px] text-muted-foreground">Optional. Separate with spaces.</p></div></div></div></div>"`,
    );
  });

  it("the client credentials fields with a stored secret", () => {
    const html = dialog(
      server("org_client_credentials", {
        oauthScopes: ["crm.read"],
        orgConnection: {
          method: "client_credentials",
          status: "connected",
          accountLabel: null,
          clientId: "ocw-crm",
          tokenEndpoint: "https://auth.acme.example/token",
          scopes: ["crm.read"],
          connectedBy: null,
          connectedAt: null,
          lastUsedAt: null,
          reconnectReason: null,
          hasSecret: true,
        },
      }),
    );
    expect(block(html, "mcp-cc-fields")).toMatchInlineSnapshot(
      `"<div class="grid gap-4" data-testid="mcp-cc-fields"><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-cc-client-id">Client ID</label></div><input id="mcp-cc-client-id" data-slot="input" maxLength="256" placeholder="ocw-production" aria-invalid="false" autoComplete="off" spellCheck="false" data-testid="mcp-cc-client-id" class="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 dark:bg-input/25 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 font-mono text-[13px] max-md:h-11" value="ocw-crm"/></div><div class="grid gap-2"><span class="font-medium text-sm">Client secret</span><div class="flex min-w-0 items-center gap-2 rounded-lg border border-dashed px-3 py-1.5 text-xs max-md:min-h-11" data-testid="mcp-cc-secret-stored"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-lock size-3.5 shrink-0 text-muted-foreground" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg><span class="min-w-0 flex-1 truncate text-muted-foreground">Secret set</span><button type="button" tabindex="0" data-slot="button" data-testid="mcp-cc-secret-replace" class="inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/60 h-8 gap-1.5 rounded-md px-3 text-[13px] has-[&gt;svg]:px-2.5 max-md:h-11">Replace</button></div></div><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-cc-token-url">Token URL (optional)</label></div><input id="mcp-cc-token-url" type="url" data-slot="input" inputMode="url" maxLength="2000" placeholder="https://auth.example.com/oauth/token" aria-invalid="false" aria-describedby="mcp-cc-token-url-hint" autoComplete="off" spellCheck="false" data-testid="mcp-cc-token-url" class="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 dark:bg-input/25 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 font-mono text-[13px] max-md:h-11" value=""/><p id="mcp-cc-token-url-hint" class="text-[13px] text-muted-foreground">Leave empty to use the server&#x27;s published sign-in information.</p></div><div class="grid gap-2"><div class="flex items-center justify-between gap-2"><label data-slot="label" class="flex select-none items-center gap-2 font-medium text-[13px] leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50" for="mcp-oauth-scopes">Scopes</label></div><input id="mcp-oauth-scopes" data-slot="input" placeholder="crm.read crm.write" aria-invalid="false" aria-describedby="mcp-oauth-scopes-hint" autoComplete="off" spellCheck="false" data-testid="mcp-oauth-scopes" class="flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground/70 selection:bg-primary selection:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/50 dark:bg-input/25 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 font-mono text-[13px] max-md:h-11" value="crm.read"/><p id="mcp-oauth-scopes-hint" class="text-[13px] text-muted-foreground">Optional. Separate with spaces.</p></div><div class="grid min-w-0 gap-3 rounded-lg border bg-muted/20 p-3" data-testid="mcp-auth-test-panel"><div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"><p class="min-w-0 flex-1 basis-48 text-[13px] text-muted-foreground leading-snug">Check that Docs issues a token with these credentials. Nothing is stored.</p><button type="button" tabindex="0" data-slot="button" data-testid="mcp-auth-test" class="inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium outline-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&amp;_svg:not([class*=&#x27;size-&#x27;])]:size-4 [&amp;_svg]:pointer-events-none [&amp;_svg]:shrink-0 border border-border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/20 dark:hover:bg-input/40 h-8 gap-1.5 rounded-md px-3 text-[13px] has-[&gt;svg]:px-2.5 max-md:h-11"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-stethoscope" aria-hidden="true"><path d="M11 2v2"></path><path d="M5 2v2"></path><path d="M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1"></path><path d="M8 15a6 6 0 0 0 12 0v-3"></path><circle cx="20" cy="10" r="2"></circle></svg>Test sign-in</button></div><p class="sr-only" aria-live="polite"></p></div></div>"`,
    );
  });
});

const noop = () => {};
const needsHttps = (mode: ConnectorAuthMode) =>
  mode === "per_member_oauth" || mode === "org_oauth" ? "Needs HTTPS" : null;
const tagsOf = (html: string, testId: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, "g")) ?? [];

describe("AuthModeCards", () => {
  const cards = (over: Partial<Parameters<typeof AuthModeCards>[0]> = {}) =>
    renderToStaticMarkup(
      <AuthModeCards
        value="org_secret"
        onChange={noop}
        disabledReason={needsHttps}
        server="this server"
        oauthAvailable={false}
        {...over}
      />,
    );

  it("same groups, labels, hints and disabled reasons as the dialog had", () => {
    const html = cards();
    for (const g of AUTH_GROUPS) {
      expect(tagsOf(html, g.testId)).toHaveLength(1);
      expect(html).toContain(`>${g.legend.replaceAll("'", "&#x27;")}</legend>`);
    }
    expect(AUTH_MODES).toHaveLength(5);
    for (const m of AUTH_MODES) {
      const card = block(html, `mcp-auth-mode-${m.value}`) ?? "";
      expect(card).toContain(`>${m.label}</span>`);
      const reason = needsHttps(m.value);
      expect(card).toContain(`>${reason ?? m.hint}</span>`);
      expect(card.includes("disabled")).toBe(reason !== null);
      expect(/<input[^>]*checked=""/.test(card)).toBe(m.value === "org_secret");
    }
    expect(tagsOf(html, "mcp-oauth-https-hint")).toHaveLength(1);
    expect(html).toContain("Bots call this server with the headers below, whoever asks.");
    // Exactly the dialog's markup.
    expect(block(html, "mcp-auth-modes")).toBe(block(dialog(null, OAUTH_OFF), "mcp-auth-modes"));
  });

  it("describes a shared account without promising access outside the selected audience", () => {
    const html = cards({
      value: "org_oauth",
      restricted: true,
      oauthAvailable: true,
      disabledReason: () => null,
    });
    expect(html).toContain("Shared organization account");
    expect(html).toContain("Only people with access");
    expect(html).not.toContain("for everyone");
    expect(html).not.toContain("Every member");
    expect(html).not.toContain("For the whole organization");
  });

  it("picks the selected mode, hides the HTTPS hint when sign-in works, and explains the mode for the server", () => {
    const html = cards({
      value: "per_member_oauth",
      oauthAvailable: true,
      disabledReason: () => null,
      server: "Holded",
    });
    expect(tagsOf(html, "mcp-oauth-https-hint")).toHaveLength(0);
    expect(
      /<input[^>]*checked=""[^>]*value="per_member_oauth"|value="per_member_oauth"[^>]*checked=""/.test(html),
    ).toBe(true);
    expect(html).toContain("Each member connects in Settings › Connections.");
    expect(cards({ value: "org_client_credentials", server: "Holded" })).toContain(
      "Tandem gets tokens from Holded&#x27;s sign-in server",
    );
  });
});

describe("the field blocks are exported for the review sheet", () => {
  it("MemberHeaderFields renders standalone with its values and test ids", () => {
    const html = renderToStaticMarkup(
      <MemberHeaderFields
        header="X-Api-Key"
        prefix="Token "
        onHeaderChange={noop}
        onPrefixChange={noop}
        errors={{ header: "Use a header name like X-Api-Key." }}
      />,
    );
    expect(tagsOf(html, "mcp-member-key-fields")).toHaveLength(1);
    expect(tagsOf(html, "mcp-member-header")[0]).toContain('value="X-Api-Key"');
    expect(tagsOf(html, "mcp-member-header")[0]).toContain('aria-invalid="true"');
    expect(tagsOf(html, "mcp-member-prefix")[0]).toContain('value="Token "');
    expect(html).toContain("Use a header name like X-Api-Key.");
    expect(html).toContain("Members paste only the key. The prefix is added for them.");
    // Same markup as the dialog's block for the same values.
    const fromDialog = block(
      dialog(server("per_member_secret", { memberHeaderName: "X-Api-Key", memberHeaderPrefix: "Token " })),
      "mcp-member-key-fields",
    );
    const alone = renderToStaticMarkup(
      <MemberHeaderFields header="X-Api-Key" prefix="Token " onHeaderChange={noop} onPrefixChange={noop} />,
    );
    expect(block(alone, "mcp-member-key-fields")).toBe(fromDialog);
  });

  it("OAuthClientFields renders standalone: redirect URI, client metadata, the client toggle and typed client", () => {
    const html = renderToStaticMarkup(
      <OAuthClientFields
        server="Holded"
        oauth={OAUTH_ON}
        useCimd
        onUseCimdChange={noop}
        clientOpen
        onClientOpenChange={noop}
        storedClient={null}
        clientState="edit"
        onClientStateChange={noop}
        issuer="https://auth.holded.example"
        clientId="ocw"
        clientSecret=""
        onIssuerChange={noop}
        onClientIdChange={noop}
        onClientSecretChange={noop}
        scopes={<ScopesField value="crm.read" onChange={noop} />}
      />,
    );
    for (const id of [
      "mcp-oauth-fields",
      "mcp-redirect-uri",
      "mcp-client-metadata-url",
      "mcp-oauth-cimd-switch",
      "mcp-oauth-client-toggle",
      "mcp-oauth-issuer",
      "mcp-oauth-client-id",
      "mcp-oauth-client-secret",
      "mcp-oauth-scopes",
    ]) {
      expect(tagsOf(html, id).length, id).toBeGreaterThan(0);
    }
    expect(tagsOf(html, "mcp-oauth-issuer")[0]).toContain('value="https://auth.holded.example"');
    expect(tagsOf(html, "mcp-oauth-scopes")[0]).toContain('value="crm.read"');
    expect(html).toContain("If Holded&#x27;s sign-in can&#x27;t load this address");
  });

  it("ClientCredentialsFields renders standalone: client id, secret (typed or kept), token URL, scopes", () => {
    const typed = renderToStaticMarkup(
      <ClientCredentialsFields
        clientId="ocw-crm"
        onClientIdChange={noop}
        secret=""
        onSecretChange={noop}
        keepsStoredSecret={false}
        onReplaceSecret={noop}
        canKeepSecret={false}
        onKeepSecret={noop}
        tokenUrl=""
        onTokenUrlChange={noop}
        scopes={<ScopesField value="" onChange={noop} />}
      />,
    );
    for (const id of [
      "mcp-cc-fields",
      "mcp-cc-client-id",
      "mcp-cc-client-secret",
      "mcp-cc-token-url",
      "mcp-oauth-scopes",
    ]) {
      expect(tagsOf(typed, id), id).toHaveLength(1);
    }
    expect(tagsOf(typed, "mcp-cc-client-id")[0]).toContain('value="ocw-crm"');
    expect(tagsOf(typed, "mcp-cc-secret-stored")).toHaveLength(0);
    const kept = renderToStaticMarkup(
      <ClientCredentialsFields
        clientId="ocw-crm"
        onClientIdChange={noop}
        secret=""
        onSecretChange={noop}
        keepsStoredSecret
        onReplaceSecret={noop}
        canKeepSecret={false}
        onKeepSecret={noop}
        tokenUrl=""
        onTokenUrlChange={noop}
        scopes={null}
      />,
    );
    expect(tagsOf(kept, "mcp-cc-secret-stored")).toHaveLength(1);
    expect(tagsOf(kept, "mcp-cc-secret-replace")).toHaveLength(1);
    expect(tagsOf(kept, "mcp-cc-client-secret")).toHaveLength(0);
  });
});

describe("serverFormInitial", () => {
  const PREFILL = {
    name: "Holded",
    url: "https://mcp.holded.com/mcp",
    transport: "streamable-http" as const,
    authMode: "per_member_oauth" as const,
    memberHeaderName: "X-Api-Key",
  };

  it("shows the audience before sign-in options and the locked transport only when editing", () => {
    const create = dialog(null);
    expect(create.indexOf('data-testid="audience-picker"')).toBeGreaterThan(0);
    expect(create.indexOf('data-testid="audience-picker"')).toBeLessThan(
      create.indexOf('data-testid="mcp-auth-modes"'),
    );
    expect(create).toContain('data-testid="mcp-transport-streamable-http"');
    const edit = dialog(server("per_member_oauth"));
    expect(edit).toContain("Streamable HTTP");
    expect(edit).not.toContain('name="mcp-transport"');
    expect(edit).toContain('data-testid="account-choice"');
  });

  it("a prefill fills a new server's form", () => {
    expect(serverFormInitial(null, PREFILL)).toMatchObject({
      name: "Holded",
      url: "https://mcp.holded.com/mcp",
      transport: "streamable-http",
      authMode: "per_member_oauth",
      memberHeader: "X-Api-Key",
      memberPrefix: "",
    });
    expect(
      serverFormInitial(null, { name: "Docs", url: "https://d.example/sse", transport: "sse" }),
    ).toMatchObject({
      name: "Docs",
      url: "https://d.example/sse",
      transport: "sse",
      authMode: "org_secret",
      memberHeader: "Authorization",
    });
  });

  it("an existing server ignores the prefill (edit wins)", () => {
    const existing = server("per_member_secret", {
      memberHeaderName: "X-Key",
      memberHeaderPrefix: "Bearer ",
    });
    expect(serverFormInitial(existing, PREFILL)).toEqual(serverFormInitial(existing, undefined));
    expect(serverFormInitial(existing, PREFILL)).toMatchObject({
      name: "Docs",
      url: "https://mcp.acme.example/mcp",
      authMode: "per_member_secret",
      memberHeader: "X-Key",
      memberPrefix: "Bearer ",
    });
  });

  it("no prefill gives today's defaults", () => {
    expect(serverFormInitial(null, undefined)).toEqual({
      name: "",
      transport: "streamable-http",
      url: "",
      authMode: "org_secret",
      memberHeader: "Authorization",
      memberPrefix: "",
    });
  });

  it("the dialog opens filled from the prefill for a new server, nothing sent", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <McpServerDialog
          open
          server={null}
          sandbox={SANDBOX}
          oauth={OAUTH_ON}
          prefill={PREFILL}
          onOpenChange={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(tagsOf(html, "mcp-name")[0]).toContain('value="Holded"');
    expect(tagsOf(html, "mcp-url")[0]).toContain('value="https://mcp.holded.com/mcp"');
    expect(tagsOf(html, "mcp-oauth-fields")).toHaveLength(1);
    expect(html).toContain("Add an MCP server");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("the personal agents switch of a new server (ADR-0182)", () => {
  it("is in the dialog, on, with what it means; an existing server keeps it on its card", () => {
    const out = dialog(null);
    const [control] = out.match(/<[^>]*data-testid="mcp-personal"[^>]*>/) ?? [];
    expect(control).toContain('aria-checked="true"');
    expect(out).toContain("Works in each person&#x27;s own agent, for the people chosen above.");
    expect(dialog(server("org_secret"))).not.toContain('data-testid="mcp-personal"');
  });
});
