import {
  type AccountPoolView,
  BOTS_WEIGHTED_NOTE,
  CHATS_UNNAMED_TEXT,
  CLAUDE_POOL_TERMS_NOTE,
  type PoolAccount,
  type PoolPolicy,
  type PoolProvider,
} from "@ocw/contracts";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/panel-dialog";
import {
  addClaudeAccountMutation,
  poolKeys,
  removePoolAccountMutation,
  reorderPoolMutation,
  startServerChatgptSignInMutation,
  updatePoolAccountMutation,
  updatePoolPolicyMutation,
} from "@/lib/account-pool-queries";
import { api } from "@/lib/api";
import { PoolSections, reconnectTarget } from "./account-pool-settings";
import { ChatgptAccountForm, WHERE_QUESTION } from "./add-chatgpt-account-dialog";
import { ClaudeAccountForm, claudeTokenError, SETUP_TOKEN_HELP } from "./add-claude-account-dialog";
import { SETTINGS_SECTIONS } from "./settings-nav";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * Settings › Account pool (07.18-15, D-10, D-15, PD-19, PD-22): admins see a Claude and a ChatGPT section, each with
 * its strategy and its accounts, and add a Claude account by pasting a setup-token. Static markup in node from the
 * view, plus the mutation options against a mocked `api`; the API decides every write.
 */

const T = "2026-11-24T09:00:00.000Z";
const ANA = "01a11635-d6e7-7c87-9f17-0000000000c1";

function policy(provider: PoolProvider, over: Partial<PoolPolicy> = {}): PoolPolicy {
  return {
    provider,
    strategy: "failover",
    scope: "all",
    fallbackToDeviceLogin: true,
    updatedAt: null,
    ...over,
  };
}

function account(over: Partial<PoolAccount> = {}): PoolAccount {
  return {
    id: ANA,
    provider: "claude",
    kind: "token",
    label: "ana@acme",
    enabled: true,
    priority: 0,
    weight: 1,
    status: "ready",
    cooldownUntil: null,
    limitReason: null,
    lastUsedAt: null,
    usage: null,
    planType: null,
    origin: "admin",
    device: null,
    createdAt: T,
    ...over,
  };
}

function view(
  over: {
    claude?: PoolAccount[];
    chatgpt?: PoolAccount[];
    claudePolicy?: Partial<PoolPolicy>;
    chatgptPolicy?: Partial<PoolPolicy>;
  } = {},
): AccountPoolView {
  return {
    claude: { policy: policy("claude", over.claudePolicy), accounts: over.claude ?? [account()] },
    chatgpt: { policy: policy("chatgpt", over.chatgptPolicy), accounts: over.chatgpt ?? [] },
  };
}

const BEA = "01a11635-d6e7-7c87-9f17-0000000000c2";
const CAI = "01a11635-d6e7-7c87-9f17-0000000000c3";
const BUILD = { id: "01a11635-d6e7-7c87-9f17-0000000000d1", name: "Build server", online: true };

/** Three Claude accounts in order: ready, cooling with usage, needs a new token. */
const THREE = [
  account(),
  account({
    id: BEA,
    label: "bea@acme",
    priority: 1,
    weight: 3,
    status: "cooling",
    cooldownUntil: "2026-11-24T15:40:00.000Z",
    lastUsedAt: "2026-11-24T08:00:00.000Z",
    usage: {
      at: T,
      windows: [
        { kind: "five_hour", usedPercent: 100, resetsAt: "2026-11-24T15:40:00.000Z" },
        { kind: "seven_day", usedPercent: 61, resetsAt: null },
      ],
    },
  }),
  account({ id: CAI, label: "cai@acme", priority: 2, status: "needs_sign_in" }),
];

/** The opening tag of the element with this accessible name. */
const named = (html: string, name: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*aria-label="${name}"[^>]*>`))?.[0] ?? "";

function render(node: ReactElement, qc = new QueryClient()): string {
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

/** Dialog parts need the dialog's root; the popup itself (a portal) is not rendered in node. */
const inDialog = (node: ReactElement) => render(<Dialog open>{node}</Dialog>);

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/** Every opening tag of an element with `data-testid` = `id`. */
const tagsOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`, "g")) ?? [];

/** The markup inside the first element with `data-testid` = `id`, up to the end of the document. */
const from = (html: string, id: string) => {
  const at = html.indexOf(`data-testid="${id}"`);
  return at < 0 ? "" : html.slice(html.indexOf(">", at) + 1);
};

beforeEach(() => {
  vi.mocked(api.post).mockReset();
  vi.mocked(api.patch).mockReset();
  vi.mocked(api.put).mockReset();
  vi.mocked(api.del).mockReset();
});

describe("ADR-0156: chats that nothing can name", () => {
  it("warns the admin only when the server says so", () => {
    const shown = (names: { namesChats?: boolean }) =>
      text(render(<PoolSections view={{ ...view(), ...names }} />));
    expect(shown({ namesChats: false })).toContain(CHATS_UNNAMED_TEXT);
    expect(shown({ namesChats: true })).not.toContain(CHATS_UNNAMED_TEXT);
    expect(shown({})).not.toContain(CHATS_UNNAMED_TEXT);
  });
});

describe("Settings › Account pool in the nav (Task 1)", () => {
  it("is listed for provider.manage only, right after Models", () => {
    const entry = SETTINGS_SECTIONS.find((s) => s.id === "account-pool");
    expect(entry).toMatchObject({
      label: "Account pool",
      href: "/settings/account-pool",
      permission: "provider.manage",
    });
    const ids = SETTINGS_SECTIONS.map((s) => s.id);
    expect(ids.indexOf("account-pool")).toBe(ids.indexOf("models") + 1);
  });
});

describe("the two provider sections (Task 1)", () => {
  it("renders Claude and ChatGPT, the strategy of each, the Claude row and the empty ChatGPT state", () => {
    const html = render(<PoolSections view={view()} />);
    const claude = from(html, "pool-section-claude");
    const chatgpt = from(html, "pool-section-chatgpt");
    expect(tagsOf(html, "pool-section-claude")).toHaveLength(1);
    expect(tagsOf(html, "pool-section-chatgpt")).toHaveLength(1);
    expect(text(claude)).toContain("Claude");
    expect(text(chatgpt)).toContain("ChatGPT");
    // Each strategy, as the default policy reads it (D-15: failover).
    expect(tagsOf(html, "pool-strategy-claude")).toHaveLength(1);
    expect(tagsOf(html, "pool-strategy-chatgpt")).toHaveLength(1);
    expect(text(claude)).toContain("Use one until its limit, then the next");
    // The Claude row.
    expect(tagsOf(html, "pool-account")).toHaveLength(1);
    expect(text(from(html, "pool-account"))).toContain("ana@acme");
    // ChatGPT has no account: one line of help and its add button.
    expect(tagsOf(html, "pool-empty-chatgpt")).toHaveLength(1);
    expect(text(from(html, "pool-empty-chatgpt"))).toContain("No ChatGPT accounts yet");
    expect(tagsOf(html, "pool-add-chatgpt").length).toBeGreaterThanOrEqual(1);
    expect(tagsOf(html, "pool-add-claude").length).toBeGreaterThanOrEqual(1);
    expect(text(html)).toContain("Add Claude account");
    expect(text(html)).toContain("Add ChatGPT account");
  });

  it("never asks for an API key (D-15)", () => {
    const html = text(render(<PoolSections view={view()} />));
    expect(html).not.toMatch(/api key/i);
  });

  it("renders labels as text", () => {
    const html = render(<PoolSections view={view({ claude: [account({ label: "<b>x</b>" })] })} />);
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
  });
});

describe("Add Claude account: paste a setup-token (Task 1; the fallback since R3.1)", () => {
  it("explains claude setup-token and asks for a label and a password-type token", () => {
    const html = inDialog(<ClaudeAccountForm onDone={() => undefined} initial={{ mode: "paste" }} />);
    expect(SETUP_TOKEN_HELP).toBe(
      "Run `claude setup-token` in a terminal where you are signed in to the Claude account, then paste the token here.",
    );
    expect(text(html)).toContain("claude setup-token");
    expect(text(html)).toContain("in a terminal where you are signed in to the Claude account");
    const label = tagsOf(html, "claude-account-label")[0] ?? "";
    expect(label).toContain('type="text"');
    const token = tagsOf(html, "claude-account-token")[0] ?? "";
    expect(token).toContain('type="password"');
    expect(token).toContain('autoComplete="off"');
    expect(token).toContain('value=""');
    const save = tagsOf(html, "claude-account-save")[0] ?? "";
    expect(save).toContain(` disabled=""`);
  });

  it("refuses an API key inline with the contract's sentence; Save stays disabled", () => {
    const key = `sk-ant-api03-${"a".repeat(40)}`;
    expect(claudeTokenError(key)).toBe("This is an API key. Add it in Settings › Models.");
    const html = inDialog(
      <ClaudeAccountForm
        onDone={() => undefined}
        initial={{ mode: "paste", label: "ana@acme", token: key }}
      />,
    );
    const alert = html.match(/<p[^>]*role="alert"[^>]*>([^<]*)<\/p>/)?.[1] ?? "";
    expect(alert).toBe("This is an API key. Add it in Settings › Models.");
    expect(tagsOf(html, "claude-account-save")[0]).toContain(` disabled=""`);
  });

  it("Save turns on with a label and a setup-token", () => {
    const html = inDialog(
      <ClaudeAccountForm
        onDone={() => undefined}
        initial={{ mode: "paste", label: "ana@acme", token: `sk-ant-oat01-${"b".repeat(40)}` }}
      />,
    );
    expect(tagsOf(html, "claude-account-save")[0]).not.toContain(` disabled=""`);
    expect(html).not.toContain('role="alert"');
  });

  it("accepts a setup-token; empty reads as no error yet", () => {
    expect(claudeTokenError(`sk-ant-oat01-${"b".repeat(40)}`)).toBeNull();
    expect(claudeTokenError("")).toBeNull();
    expect(claudeTokenError("hello world, not a token")).toBe("A Claude setup-token starts with sk-ant-");
    expect(claudeTokenError("sk-ant-oat01-x")).toBe("Paste the whole token.");
  });

  it("Save posts the label and the token once and refreshes the list", async () => {
    const added = account({ id: "01a11635-d6e7-7c87-9f17-0000000000c2", label: "bea@acme" });
    vi.mocked(api.post).mockResolvedValue(added);
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.view, view());
    const body = { label: "bea@acme", token: `sk-ant-oat01-${"c".repeat(40)}` };
    await new MutationObserver(qc, addClaudeAccountMutation(qc)).mutate(body);
    expect(api.post).toHaveBeenCalledTimes(1);
    const [path, opts] = vi.mocked(api.post).mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/account-pool/claude/accounts");
    expect((opts as { body: unknown }).body).toEqual(body);
    expect(qc.getQueryState(poolKeys.view)?.isInvalidated).toBe(true);
  });
});

describe("account rows (Task 2)", () => {
  const html = render(<PoolSections view={view({ claude: THREE })} />);

  it("shows each account's label, where it lives, its status, when it was used and its usage", () => {
    const rows = tagsOf(html, "pool-account");
    expect(rows).toHaveLength(3);
    const bea = text(from(html, `pool-account-${BEA}`)).split("cai@acme")[0] ?? "";
    expect(bea).toContain("bea@acme");
    expect(bea).toContain("Sealed on the server");
    expect(bea).toMatch(/Cooling until (Tue )?\d\d:\d\d/);
    expect(bea).toContain("Used");
    expect(bea).toContain("5 hours");
    expect(bea).toContain("100%");
    expect(bea).toContain("7 days");
    expect(bea).toContain("61%");
    expect(tagsOf(html, "pool-usage-bar").length).toBe(2);
    expect(text(from(html, `pool-account-${CAI}`))).toContain("Paste a new token");
    expect(text(from(html, `pool-account-${ANA}`))).toContain("Not used yet");
  });

  it("has an on/off switch, rename, up and down, and remove, each with an accessible name", () => {
    expect(named(html, "Use ana@acme")).toMatch(/aria-checked="true"|data-checked/);
    expect(named(html, "Rename ana@acme")).not.toBe("");
    expect(named(html, "Remove ana@acme")).not.toBe("");
    expect(named(html, "Move ana@acme up")).toContain(` disabled=""`);
    expect(named(html, "Move ana@acme down")).not.toContain(` disabled=""`);
    expect(named(html, "Move bea@acme up")).not.toContain(` disabled=""`);
    expect(named(html, "Move cai@acme down")).toContain(` disabled=""`);
    // A token account can get a new token.
    expect(named(html, "Replace the token of cai@acme")).not.toBe("");
  });

  it("shows the weight only under weighted", () => {
    expect(named(html, "Weight for bea@acme")).toBe("");
    const weighted = render(
      <PoolSections view={view({ claude: THREE, claudePolicy: { strategy: "weighted" } })} />,
    );
    const weight = named(weighted, "Weight for bea@acme");
    expect(weight).toContain('type="number"');
    expect(weight).toContain('min="1"');
    expect(weight).toContain('max="100"');
    expect(weight).toContain('value="3"');
  });

  it("stacks on a phone: no fixed widths that would scroll sideways", () => {
    const row = tagsOf(html, `pool-account-${ANA}`)[0] ?? "";
    expect(row).toContain("flex-wrap");
    expect(row).toContain("sm:flex-nowrap");
  });
});

describe("strategy, scope and fallback (Task 2)", () => {
  it("each section has its strategy select; Claude also has the scope; both have the fallback switch", () => {
    const html = render(<PoolSections view={view()} />);
    expect(tagsOf(html, "pool-strategy-select-claude")).toHaveLength(1);
    expect(tagsOf(html, "pool-strategy-select-chatgpt")).toHaveLength(1);
    expect(tagsOf(html, "pool-scope-claude")).toHaveLength(1);
    expect(tagsOf(html, "pool-scope-chatgpt")).toHaveLength(0);
    expect(tagsOf(html, "pool-fallback-claude")).toHaveLength(1);
    expect(tagsOf(html, "pool-fallback-chatgpt")).toHaveLength(1);
    expect(text(html)).toContain("Use the device's own login when no account is ready");
    expect(text(from(html, "pool-scope-claude"))).toContain("Work Zone and bots");
    // D-15: a session keeps its account until that account hits its limit.
    expect(text(html)).toContain("A session keeps its account until that account hits its limit.");
  });

  it("says bots use round-robin under weighted, and nothing about it otherwise", () => {
    expect(BOTS_WEIGHTED_NOTE).toBe("Bots don't support weighted. They use round-robin.");
    const failover = render(<PoolSections view={view()} />);
    expect(text(failover)).not.toContain(BOTS_WEIGHTED_NOTE);
    const weighted = render(<PoolSections view={view({ chatgptPolicy: { strategy: "weighted" } })} />);
    expect(text(from(weighted, "pool-section-chatgpt"))).toContain(BOTS_WEIGHTED_NOTE);
  });

  it("says bots use the Anthropic API key when Claude tokens do not reach the bots", () => {
    const html = render(<PoolSections view={view()} cellClaudeTokens={false} />);
    expect(text(from(html, "pool-section-claude"))).toContain("Bots use the Anthropic API key");
    expect(text(render(<PoolSections view={view()} />))).not.toContain("Bots use the Anthropic API key");
    // ADR-0195: the key has an address of its own.
    const own = render(<PoolSections view={{ ...view(), claudeBotsUseKey: true }} />);
    expect(text(from(own, "pool-section-claude"))).toContain("Bots use the Anthropic API key");
    expect(text(from(own, "pool-section-chatgpt"))).not.toContain("Bots use the Anthropic API key");
  });

  it("names a ChatGPT account on a device and one in the bots runtime", () => {
    const html = render(
      <PoolSections
        view={view({
          chatgpt: [
            account({ id: BEA, provider: "chatgpt", kind: "device_slot", label: "ops@acme", device: BUILD }),
            account({
              id: CAI,
              provider: "chatgpt",
              kind: "cell_profile",
              label: "bots@acme",
              planType: "pro",
            }),
          ],
        })}
      />,
    );
    const section = text(from(html, "pool-section-chatgpt"));
    expect(section).toContain("On Build server");
    expect(section).toContain("Bots runtime");
    expect(section).toContain("ChatGPT Pro");
  });
});

describe("the row and policy writes (Task 2)", () => {
  it("the switch is optimistic and rolls back when the API refuses", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.view, view({ claude: THREE }));
    let release: (v: unknown) => void = () => undefined;
    vi.mocked(api.patch).mockReturnValue(new Promise((r) => (release = r)));
    const pending = new MutationObserver(qc, updatePoolAccountMutation(qc)).mutate({
      id: ANA,
      body: { enabled: false },
    });
    await vi.waitFor(() =>
      expect(qc.getQueryData<AccountPoolView>(poolKeys.view)?.claude.accounts[0]?.enabled).toBe(false),
    );
    expect(api.patch).toHaveBeenCalledTimes(1);
    release(account({ enabled: false, status: "disabled" }));
    await pending;
    const [path, opts] = vi.mocked(api.patch).mock.calls[0] ?? [];
    expect(path).toBe(`/api/v1/account-pool/accounts/${ANA}`);
    expect((opts as { body: unknown }).body).toEqual({ enabled: false });

    vi.mocked(api.patch).mockRejectedValue(new Error("refused"));
    qc.setQueryData(poolKeys.view, view({ claude: THREE }));
    await new MutationObserver(qc, updatePoolAccountMutation(qc))
      .mutate({ id: ANA, body: { enabled: false } })
      .catch(() => undefined);
    expect(qc.getQueryData<AccountPoolView>(poolKeys.view)?.claude.accounts[0]?.enabled).toBe(true);
  });

  it("reorder waits for the server and takes its view", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.view, view({ claude: THREE }));
    const answer = view({
      claude: [THREE[1] as PoolAccount, THREE[0] as PoolAccount, THREE[2] as PoolAccount],
    });
    vi.mocked(api.put).mockResolvedValue(answer);
    await new MutationObserver(qc, reorderPoolMutation(qc)).mutate({
      provider: "claude",
      accountIds: [BEA, ANA, CAI],
    });
    const [path, opts] = vi.mocked(api.put).mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/account-pool/claude/order");
    expect((opts as { body: unknown }).body).toEqual({ accountIds: [BEA, ANA, CAI] });
    expect(qc.getQueryData(poolKeys.view)).toEqual(answer);
  });

  it("the strategy, scope and fallback go to the provider's policy route", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.view, view());
    const saved = policy("chatgpt", { strategy: "round_robin", updatedAt: T });
    vi.mocked(api.put).mockResolvedValue(saved);
    await new MutationObserver(qc, updatePoolPolicyMutation(qc)).mutate({
      provider: "chatgpt",
      body: { strategy: "round_robin" },
    });
    const [path, opts] = vi.mocked(api.put).mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/account-pool/chatgpt/policy");
    expect((opts as { body: unknown }).body).toEqual({ strategy: "round_robin" });
    expect(qc.getQueryData<AccountPoolView>(poolKeys.view)?.chatgpt.policy).toEqual(saved);
  });

  it("remove is one DELETE and refreshes the list", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.view, view({ claude: THREE }));
    vi.mocked(api.del).mockResolvedValue({ ok: true });
    await new MutationObserver(qc, removePoolAccountMutation(qc)).mutate(CAI);
    expect(vi.mocked(api.del).mock.calls[0]?.[0]).toBe(`/api/v1/account-pool/accounts/${CAI}`);
    expect(qc.getQueryState(poolKeys.view)?.isInvalidated).toBe(true);
  });
});

describe("real health and Reconnect (07.13.1.1.1-08, D-07, D-08)", () => {
  const OPS = "01a11635-d6e7-7c87-9f17-0000000000e1";
  const SLOT = "01a11635-d6e7-7c87-9f17-0000000000e2";
  const MAIN = "01a11635-d6e7-7c87-9f17-0000000000e3";
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const ops = account({
    id: OPS,
    provider: "chatgpt",
    kind: "cell_profile",
    label: "Ops",
    status: "needs_sign_in",
    needsSignInReason: "refresh_failed",
    lastRefreshAt: null,
  });
  const slot = account({
    id: SLOT,
    provider: "chatgpt",
    kind: "device_slot",
    label: "Build",
    device: BUILD,
    lastRefreshAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  });
  const main = account({ id: MAIN, label: "Main", expiresAt: inDays(20) });
  const html = render(<PoolSections view={view({ claude: [main, account()], chatgpt: [ops, slot] })} />);
  const row = (id: string) => {
    const at = html.indexOf(`data-testid="pool-account-${id}"`);
    const end = html.indexOf('data-testid="pool-account"', at);
    return html.slice(at, end < 0 ? undefined : end);
  };

  it("shows why a sign-in is needed, when a token expires and when a ChatGPT account was renewed", () => {
    expect(text(row(OPS))).toContain("Renewal failed");
    expect(text(row(OPS))).toContain("Not renewed yet");
    expect(text(row(SLOT))).toContain("Renewed 2 hours ago");
    expect(text(row(MAIN))).toMatch(/Expires \d{1,2} [A-Z][a-z]{2} \d{4}/);
    expect(row(MAIN)).toMatch(/data-testid="pool-account-expiry"[^>]*data-warning="true"/);
    // Nothing new for a ready account an older API sent without health.
    expect(text(row(ANA))).not.toMatch(/Renewed|Not renewed|Expires|Expired/);
  });

  it("puts a worded Reconnect first in the actions of an account that needs it, 44 px on phones", () => {
    const button = named(html, "Reconnect Ops");
    expect(button).toContain("max-md:h-11");
    expect(text(row(OPS))).toContain("Reconnect");
    expect(row(OPS).indexOf('aria-label="Reconnect Ops"')).toBeLessThan(
      row(OPS).indexOf('aria-label="Move Ops up"'),
    );
    // An expiring token too; a ready account does not get one, and nothing else went away.
    expect(named(html, "Reconnect Main")).not.toBe("");
    expect(named(html, "Reconnect Build")).toBe("");
    expect(named(html, "Reconnect ana@acme")).toBe("");
    expect(named(html, "Replace the token of Main")).not.toBe("");
    expect(named(html, "Use Ops")).not.toBe("");
    expect(named(html, "Remove Ops")).not.toBe("");
  });

  it("anchors every row for the banner's link", () => {
    expect(html).toContain(`id="pool-account-${OPS}"`);
  });

  it("Reconnect opens the Claude dialog to replace a token and the ChatGPT dialog for the same account", () => {
    expect(reconnectTarget(main)).toEqual({ provider: "claude", replacing: main });
    expect(reconnectTarget(ops)).toEqual({ provider: "chatgpt", reconnecting: ops });
    expect(reconnectTarget(slot)).toEqual({ provider: "chatgpt", reconnecting: slot });
  });
});

describe("Reconnect a ChatGPT account for the Work Zone (07.18.1-15, D-08, ADR-0048)", () => {
  const SRV = "01a11635-d6e7-7c87-9f17-0000000000e4";
  const srv = account({
    id: SRV,
    provider: "chatgpt",
    kind: "server_chatgpt",
    label: "wz@acme",
    status: "needs_sign_in",
    needsSignInReason: "refresh_failed",
    planType: "pro",
  });
  const html = render(<PoolSections view={view({ chatgpt: [srv] })} />);

  it("the row says it is sealed on the server, its plan, and offers Reconnect", () => {
    const row = text(from(html, `pool-account-${SRV}`));
    expect(row).toContain("Sealed on the server");
    expect(row).toContain("ChatGPT Pro");
    expect(row).toContain("Renewal failed");
    expect(named(html, "Reconnect wz@acme")).not.toBe("");
  });

  it("opens the ChatGPT dialog fixed on For the Work Zone, for that account", () => {
    expect(reconnectTarget(srv)).toEqual({ provider: "chatgpt", reconnecting: srv });
    const form = inDialog(<ChatgptAccountForm onDone={() => undefined} reconnecting={srv} />);
    expect(text(form)).toContain("Reconnect “wz@acme”");
    // No where-picker, no label to type: the account keeps both.
    expect(text(form)).not.toContain(WHERE_QUESTION);
    expect(tagsOf(form, "chatgpt-where-work_zone")).toHaveLength(0);
    expect(tagsOf(form, "chatgpt-account-label")).toHaveLength(0);
    expect(text(from(form, "chatgpt-reconnect-target"))).toContain("Sealed on the server");
    const start = tagsOf(form, "chatgpt-account-start")[0] ?? "";
    expect(start).not.toContain(` disabled=""`);
    expect(text(from(form, "chatgpt-account-start"))).toMatch(/^Continue with ChatGPT/);
  });

  it("starts the server sign-in with the account's id, so the same account comes back", async () => {
    vi.mocked(api.post).mockResolvedValue({
      flowId: "01a11635-d6e7-7c87-9f17-0000000000f1",
      authorizeUrl: "https://auth.openai.com/oauth/authorize?state=s",
      expiresAt: T,
    });
    await new MutationObserver(new QueryClient(), startServerChatgptSignInMutation()).mutate({
      accountId: SRV,
    });
    const [path, opts] = vi.mocked(api.post).mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/account-pool/chatgpt/server-sign-ins");
    expect((opts as { body: unknown }).body).toEqual({ accountId: SRV });
  });
});

describe("the Claude terms sentence and the Work Zone line (07.18.1-15, D-14, D-08)", () => {
  const sectionOf = (html: string, provider: PoolProvider) => {
    const at = html.indexOf(`data-testid="pool-section-${provider}"`);
    const end = provider === "claude" ? html.indexOf('data-testid="pool-section-chatgpt"') : undefined;
    return html.slice(at, end);
  };
  const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;
  const note = CLAUDE_POOL_TERMS_NOTE.replace(/'/g, "&#x27;");

  it("states the contract's sentence once, in the Claude section only, under its plan line", () => {
    const html = render(
      <PoolSections view={view({ chatgpt: [account({ provider: "chatgpt", kind: "cell_profile" })] })} />,
    );
    expect(tagsOf(html, "claude-pool-terms")).toHaveLength(1);
    expect(occurrences(html, note)).toBe(1);
    const claude = sectionOf(html, "claude");
    expect(text(from(claude, "claude-pool-terms"))).toContain(CLAUDE_POOL_TERMS_NOTE);
    expect(claude.indexOf("Claude Pro, Max and Team subscriptions")).toBeLessThan(
      claude.indexOf('data-testid="claude-pool-terms"'),
    );
    expect(sectionOf(html, "chatgpt")).not.toContain("claude-pool-terms");
    // Plain muted text: nothing to click, tick or switch.
    const tag = tagsOf(html, "claude-pool-terms")[0] ?? "";
    expect(tag).toMatch(/^<p /);
    expect(tag).toContain("text-muted-foreground");
  });

  it("shows with or without Claude accounts, and blocks nothing", () => {
    const empty = render(<PoolSections view={view({ claude: [] })} />);
    const three = render(<PoolSections view={view({ claude: THREE })} />);
    for (const html of [empty, three]) {
      expect(tagsOf(html, "claude-pool-terms")).toHaveLength(1);
      // The sentence is text only: no control inside it.
      const inside = from(html, "claude-pool-terms");
      expect(inside.slice(0, inside.indexOf("</p>"))).not.toContain("<");
      // Add stays enabled.
      for (const button of tagsOf(html, "pool-add-claude")) expect(button).not.toContain(` disabled=""`);
    }
    // The rows' controls are unchanged: one on/off switch per account, none of them disabled.
    for (const a of THREE) {
      expect(named(three, `Use ${a.label}`)).not.toBe("");
      expect(named(three, `Use ${a.label}`)).not.toContain(` disabled=""`);
    }
  });

  it("the ChatGPT section says what an account for the Work Zone does, in one line", () => {
    const html = render(<PoolSections view={view()} />);
    const line = "Accounts for the Work Zone serve Codex on every device through the server and name chats.";
    expect(text(sectionOf(html, "chatgpt"))).toContain(line);
    expect(text(sectionOf(html, "claude"))).not.toContain(line);
  });
});
