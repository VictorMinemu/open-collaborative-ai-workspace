import type { Agent, VaultItem } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botKeys } from "@/lib/bots-queries";
import { queryKeys } from "@/lib/queries";
import { type VaultDialogMode, VaultForm, VaultItemDialog, vaultFormInitial } from "./vault-item-dialog";

/**
 * 07.26-09 Task 3 (D-25 step 4; UI-SPEC § 6.6, R13): a connector card's "Add a key" opens the keychain dialog filled
 * in for one service, the asking agent checked in "Bots that may use it", the secret empty; nothing is saved until
 * the person presses Add key (the existing create path and API checks). Static markup in node; the panel dialog
 * renders in place (no portal in node).
 */

vi.mock("@/components/ui/panel-dialog", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? children : null),
    DialogContent: Box,
    DialogBody: Box,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p data-slot="description">{children}</p>,
    DialogFooter: Box,
    DialogHeader: ({ children }: { children?: ReactNode }) => <div data-slot="header">{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  };
});

const ME = "00000000-0000-4000-8000-0000000000e1";
const NOVA = "00000000-0000-4000-8000-0000000000a1";
const ATLAS = "00000000-0000-4000-8000-0000000000a2";
const ITEM = "00000000-0000-4000-8000-0000000000c1";

function agent(id: string, name: string): Agent {
  return {
    id,
    organizationId: "00000000-0000-4000-8000-000000000001",
    name,
    username: name.toLowerCase(),
    avatarUrl: null,
    description: null,
    instructions: "",
    modelProvider: "mock",
    modelId: "mock-1",
    runtime: "openclaw",
    status: "ready",
    statusMessage: null,
    createdBy: null,
    createdAt: "2026-11-03T09:00:00.000Z",
    updatedAt: "2026-11-03T09:00:00.000Z",
    scope: "personal",
    ownerUserId: ME,
    unitId: null,
    unit: null,
    viewerCan: ["bot.read"],
  } as Agent;
}

const NEW: VaultDialogMode = {
  kind: "new",
  scope: "personal",
  prefill: {
    name: "Holded API",
    hosts: ["api.holded.com"],
    header: "Authorization",
    scheme: "bearer",
    agentIds: [NOVA],
  },
};

const CONTEXT = { service: "Holded", agent: "Nova", host: "api.holded.com" };

function render(node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(botKeys.agents, { agents: [agent(NOVA, "Nova"), agent(ATLAS, "Atlas")] });
  qc.setQueryData(queryKeys.me, {
    user: { id: ME, name: "Ana" },
    organization: { id: "00000000-0000-4000-8000-000000000001" },
  });
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const form = (mode: VaultDialogMode, context?: typeof CONTEXT) =>
  render(<VaultForm mode={mode} units={[]} context={context} onDone={() => {}} />);
const tagOf = (html: string, testId: string) =>
  new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";

function item(over: Partial<VaultItem> = {}): VaultItem {
  return {
    id: ITEM,
    name: "CRM API",
    kind: "api_key",
    scope: "personal",
    unitId: null,
    allowedHosts: ["api.crm.example"],
    allowedPathPrefix: "/v2/",
    injection: { header: "X-Api-Key", scheme: "raw" },
    tokenUrl: null,
    agentIds: [ATLAS],
    revision: 1,
    valueUpdatedAt: "2026-11-03T09:00:00.000Z",
    ...over,
  } as VaultItem;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("vaultFormInitial", () => {
  it("mode {kind:'new', scope:'personal', prefill} fills name, hosts, header, scheme and checks the agents", () => {
    expect(vaultFormInitial(NEW)).toEqual({
      scope: "personal",
      name: "Holded API",
      unitId: null,
      kind: "api_key",
      replacing: true,
      tokenUrl: "",
      hosts: ["api.holded.com"],
      agentIds: [NOVA],
      header: "Authorization",
      scheme: "bearer",
      path: "",
    });
  });

  it("the existing create and edit modes give the same initial state as before", () => {
    expect(vaultFormInitial({ kind: "create", scope: "personal", unitId: null })).toEqual({
      scope: "personal",
      name: "",
      unitId: null,
      kind: "api_key",
      replacing: true,
      tokenUrl: "",
      hosts: [],
      agentIds: [],
      header: "Authorization",
      scheme: "bearer",
      path: "",
    });
    expect(vaultFormInitial({ kind: "create", scope: "unit", unitId: "u1" })).toMatchObject({
      scope: "unit",
      unitId: "u1",
    });
    expect(vaultFormInitial({ kind: "edit", item: item(), replace: false })).toEqual({
      scope: "personal",
      name: "CRM API",
      unitId: null,
      kind: "api_key",
      replacing: false,
      tokenUrl: "",
      hosts: ["api.crm.example"],
      agentIds: [ATLAS],
      header: "X-Api-Key",
      scheme: "raw",
      path: "/v2/",
    });
    expect(vaultFormInitial({ kind: "edit", item: item(), replace: true }).replacing).toBe(true);
  });

  it("the prefill is copied, never shared with the caller's arrays", () => {
    const init = vaultFormInitial(NEW);
    expect(NEW.kind === "new" && init.hosts !== NEW.prefill.hosts).toBe(true);
    expect(NEW.kind === "new" && init.agentIds !== NEW.prefill.agentIds).toBe(true);
  });
});

describe("VaultForm in the new mode", () => {
  it("fills the form for one service with the agent checked and the secret empty", () => {
    const html = form(NEW, CONTEXT);
    expect(html).toContain("<h2>Add a key</h2>");
    expect(tagOf(html, "vault-name")).toContain('value="Holded API"');
    expect(html.match(/data-testid="vault-host-chip"/g)).toHaveLength(1);
    expect(html).toMatch(/data-testid="vault-host-chip"[^>]*>[\s\S]*?api\.holded\.com/);
    expect(tagOf(html, "vault-kind-api_key")).toBeTruthy();
    expect(/<input[^>]*checked=""[^>]*value="api_key"|value="api_key"[^>]*checked=""/.test(html)).toBe(true);
    expect(tagOf(html, "vault-value")).toContain('value=""');
    expect(tagOf(html, `vault-agent-${NOVA}`)).toContain('checked=""');
    expect(tagOf(html, `vault-agent-${ATLAS}`)).not.toContain('checked=""');
    expect(html).toContain("Add key");
  });

  it("the 'For {service}…' line shows under the title with a context, and not without", () => {
    const html = form(NEW, CONTEXT);
    expect(html).toContain("For Holded. Nova sends it only to api.holded.com.");
    const line = /<p[^>]*data-testid="vault-context"[^>]*>/.exec(html)?.[0] ?? "";
    expect(line).toContain("text-[13px]");
    expect(line).toContain("text-muted-foreground");
    expect(html.indexOf("Add a key")).toBeLessThan(html.indexOf("For Holded."));
    expect(form(NEW)).not.toContain("sends it only to");
    expect(form({ kind: "create", scope: "personal", unitId: null })).not.toContain("sends it only to");
  });

  it("the dialog mounts the new mode and sends nothing on open", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const html = render(<VaultItemDialog mode={NEW} units={[]} context={CONTEXT} onOpenChange={() => {}} />);
    expect(tagOf(html, "vault-name")).toContain('value="Holded API"');
    expect(html).toContain("For Holded. Nova sends it only to api.holded.com.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
