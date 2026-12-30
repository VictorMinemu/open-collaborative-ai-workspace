import {
  type AgentCard,
  type ConnectAskerView,
  type ConnectAudienceLine,
  type ConnectCardView,
  type ConnectLanguage,
  ConnectSignInAnswer,
  type ConnectState,
  type ConnectWidget,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { cardSignIn } from "@/lib/connect-installed-signin";
import { connectRequestKeys, safeAuthorizeUrl } from "@/lib/connect-queries";
import { ConnectCard, connectLeadOf, connectPillOf, isCompactConnection } from "./connect-card";

/**
 * The `connect` card (07.41 D-03, D-05, R-03; UI-SPEC W2, W5, state vocabulary, read-only variant), rendered to static
 * markup in node like every web component test: buttons are recorded with their props by test id so a test runs what
 * pressing one runs, against a real query client and a mocked `@/lib/api`. Every word comes from `CONNECT_COPY`, and
 * none of the forbidden technical words appears in any widget, state or language. Focus, the real press and the touch
 * sizes are the e2e's (plans 10 and 23).
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({ controls: new Map<string, Record<string, unknown>>() }));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});

const MESSAGE = "7a1e2b3c-4d5e-4f60-8a71-000000000101";
const REQUEST = "7a1e2b3c-4d5e-4f60-8a71-000000000201";
const HASH = "a".repeat(64);
const UNDO_HASH = "b".repeat(64);
const LATER = "2099-12-22T10:00:00.000Z";

const card = {
  kind: "connect",
  title: "Sign in with Notion to connect it.",
  fields: [],
  status: "info",
  actions: [],
  version: 1,
  decision: null,
  updatedAt: "2026-12-22T09:30:00.000Z",
  platformOwned: true,
} as unknown as AgentCard;

const ME_LINE: ConnectAudienceLine = { kind: "me", names: [], more: 0, people: 1 };
const TEAM_LINE: ConnectAudienceLine = { kind: "teams", names: ["Soporte"], more: 0, people: 4 };

const base = (language: ConnectLanguage, state: ConnectState) => ({
  viewerIsAsker: true as const,
  requestId: REQUEST,
  state,
  service: "Notion",
  language,
  expiresAt: LATER,
  actionHash: HASH,
});

function signIn(
  over: Partial<Extract<ConnectAskerView, { widget: "sign_in" }>> = {},
  language: ConnectLanguage = "en",
): ConnectCardView {
  return {
    ...base(language, "idle"),
    widget: "sign_in",
    label: null,
    labelKind: "account",
    audience: ME_LINE,
    previousLabel: null,
    ...over,
  };
}

function receipt(
  over: Partial<Extract<ConnectAskerView, { widget: "receipt" }>> = {},
  language: ConnectLanguage = "en",
): ConnectCardView {
  return {
    ...base(language, "done"),
    expiresAt: null,
    widget: "receipt",
    outcome: "connected",
    label: null,
    audience: ME_LINE,
    providerLabel: null,
    undo: { until: LATER, undoHash: UNDO_HASH },
    connectAgain: false,
    ...over,
  };
}

const reader = (
  state: ConnectState = "idle",
  widget: ConnectWidget = "sign_in",
): Extract<ConnectCardView, { viewerIsAsker: false }> => ({
  viewerIsAsker: false,
  widget,
  state,
  askerName: "Ana",
  service: "Notion",
});

/** One asker view of every widget, for the dispatch and forbidden-word sweeps. */
function anyWidget(widget: ConnectWidget, state: ConnectState, language: ConnectLanguage): ConnectCardView {
  const b = base(language, state);
  switch (widget) {
    case "waiting_admin":
      return { ...b, widget, state: "idle", waiterId: REQUEST, admins: null };
    case "turn_on":
      return {
        ...b,
        widget,
        state: "idle",
        requesters: { first: "Lee", more: 1 },
        services: ["Gmail"],
        moreServices: false,
        waitingCount: 2,
        turnedOnBy: null,
        savedByViewer: false,
      };
    case "sign_in":
      return signIn({ state, label: "info@", labelKind: "mailbox", previousLabel: "ventas@" }, language);
    case "receipt":
      return receipt({ state, providerLabel: "ventas@", label: "soporte@", audience: TEAM_LINE }, language);
    case "choice":
      return {
        ...b,
        widget,
        question: "who_for",
        options: [{ id: "opt_aaaaaaaaaaaaaaaa", label: "Soporte", detail: null }],
        selectedIds: [],
        multi: false,
        searchable: null,
        total: 1,
        commit: null,
      };
    case "secret":
      return { ...b, widget, label: null, fieldLabel: "service_key", hint: null, audience: ME_LINE };
    case "confirm":
      return {
        ...b,
        widget,
        change: "grant",
        label: "soporte@",
        target: TEAM_LINE,
        before: TEAM_LINE,
        after: TEAM_LINE,
      };
  }
}

it("shows the waiting card in both languages, sends one cancel and refreshes only on settlement", async () => {
  const waiting: Extract<ConnectAskerView, { widget: "waiting_admin" }> = {
    ...base("en", "idle"),
    widget: "waiting_admin",
    state: "idle",
    waiterId: "7a1e2b3c-4d5e-4f60-8a71-000000000401",
    admins: { names: ["Lee", "Mei"], more: 3 },
  };
  expect(connectPillOf(waiting).label).toBe("Waiting for an admin");
  const out = render(waiting);
  expect(out).not.toMatch(/composio/i);
  expect(text(out)).toContain("Lee, Mei and 3 more");
  expect(text(out)).toContain("Cancel request");
  vi.mocked(api.post).mockResolvedValue(null);
  vi.mocked(api.get).mockResolvedValue(card);
  (control("advanced-cancel").onClick as () => void)();
  await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
  expect(api.post).toHaveBeenCalledExactlyOnceWith(
    `/api/v1/connectors/advanced/waiters/${waiting.waiterId}/cancel`,
    { body: { requestId: REQUEST } },
  );
  expect(text(render({ ...waiting, admins: null, language: "es" }))).toContain("tus administradores");
  expect(text(render({ ...waiting, admins: null }))).toContain("your admins");
  expect(text(render({ ...waiting, state: "expired" }))).toContain("No admin turned it on in time");
  expect(render({ ...waiting, state: "cancelled" })).not.toContain("<button");
  expect(render(reader("idle", "waiting_admin"))).not.toContain("<button");
  expect(text(render(signIn({ advancedOn: true })))).not.toContain("Advanced connections are on.");
  expect(text(render(signIn({ advancedOn: true }, "es")))).not.toContain(
    "Las conexiones avanzadas ya están activas.",
  );
});
it("puts a private API preview before the sealed field and sign-in button", () => {
  const api = {
    host: "shop.example.com",
    service: "Notion",
    actions: [{ title: "List orders", method: "GET" as const, path: "/items", changesData: false }],
    auth: "header_key" as const,
    outsideContent: false,
    warnings: [],
  };
  const secret = {
    ...base("en", "idle"),
    widget: "secret" as const,
    fieldLabel: "service_key" as const,
    hint: null,
    label: null,
    audience: ME_LINE,
    api,
  };
  const out = render(secret);
  expect(out).toContain("shop.example.com");
  expect(out.indexOf("shop.example.com")).toBeLessThan(out.indexOf('data-testid="connect-secret-field"'));
  expect(render({ ...secret, state: "done" })).not.toContain("connect-secret-field");
  expect(render({ ...secret, api: { ...api, auth: "company_sign_in" } })).toContain("id:secret");
  const oauth = render(signIn({ api: { ...api, auth: "company_sign_in" } }));
  expect(oauth.replace(/<[^>]+>/gu, "")).toContain("Signing in gives access to shop.example.com.");
  expect(oauth.indexOf("shop.example.com")).toBeLessThan(oauth.indexOf('data-testid="connect-sign-in"'));
  expect(render(reader("idle", "secret"))).not.toContain("api-connector-preview");
  expect(render(signIn())).not.toContain("api-connector-preview");
});
it("states exactly which actions and managed accounts will change", () => {
  const api = {
    host: "shop.example.com",
    service: "Notion",
    actions: [{ title: "New", method: "GET" as const, path: "/new", changesData: false }],
    auth: "header_key" as const,
    outsideContent: false,
    warnings: [],
    changes: { added: ["New"], removed: ["Old"], changed: ["Updated item"] },
    accounts: { own: 1, managed: [{ accountId: MESSAGE, label: "Support", audienceLabel: "Soporte" }] },
  };
  const html = render({
    ...base("en", "idle"),
    widget: "confirm",
    label: "Notion",
    target: ME_LINE,
    before: ME_LINE,
    after: ME_LINE,
    change: "update",
    api,
  });
  const out = text(html);
  for (const line of [
    "Notion will change: 1 added, 1 removed, 1 changed.",
    "New",
    "Old",
    "Updated item",
    "Also updates",
    "Support",
    "Soporte",
    "Cancel",
    "Update",
  ])
    expect(out).toContain(line);
  expect(control("connect-confirm-commit")["aria-label"]).toBe("Update");
  expect(html).not.toContain('role="dialog"');
  const updated = receipt({ outcome: "updated", undo: null });
  expect(text(render(updated))).toContain("Notion connection updated.");
  expect(connectPillOf(updated).label).toBe("Updated");
});
function client(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function render(view: ConnectCardView, qc = client()): string {
  return wrap(qc, <ConnectCard messageId={MESSAGE} card={card} view={view} />);
}

/** The control recorded under `key`, failing the test when it never rendered. */
function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** The visible text of some markup: React's text separators joined, tags dropped, entities read back. */
const text = (html: string) =>
  html
    .replaceAll("<!-- -->", "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** Every opening tag carrying `data-testid="<id>"`. */
const tagsOf = (html: string, testId: string) =>
  [...html.matchAll(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, "g"))].map((m) => m[0]);

/** The text inside the element whose id is `id`. */
const textById = (html: string, id: string) => {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return null;
  const open = html.lastIndexOf("<", at);
  const tag = /^<([a-z]+)/.exec(html.slice(open))?.[1] ?? "p";
  const end = html.indexOf(`</${tag}>`, at);
  return text(html.slice(html.indexOf(">", at) + 1, end));
};

const assign = vi.fn();
const storage = new Map<string, string>();

function stubPage(protocol: "https:" | "http:" = "https:") {
  vi.stubGlobal("window", {
    location: { protocol, pathname: "/agent/chats/7a1e2b3c", search: "?m=1", hash: "", assign },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  // A reader's language is the browser's: pinned so the machine's own locale never changes a case.
  vi.stubGlobal("navigator", { language: "en-US", onLine: true });
}

beforeEach(() => {
  h.controls.clear();
  storage.clear();
  stubPage();
});
afterEach(() => {
  vi.unstubAllGlobals();
  assign.mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

it("keeps warnings, account mismatches, admin requests and read-only views out of the inline receipt", () => {
  expect(isCompactConnection(receipt())).toBe(true);
  expect(isCompactConnection(receipt({ toolsUnavailable: true }))).toBe(false);
  expect(isCompactConnection(receipt({ providerLabel: "Personal", label: "Work" }))).toBe(false);
  expect(isCompactConnection(receipt({ outcome: "asked_admin" }))).toBe(false);
  expect(isCompactConnection(reader("done", "receipt"))).toBe(false);
  expect(isCompactConnection(signIn())).toBe(false);
});

describe("connect card: sign-in (W2)", () => {
  it("the asker sees the monogram, Sign in with {Service}, the audience tied to the button, and no account hint without a label", () => {
    const out = render(signIn());
    const [root] = tagsOf(out, "connect-card");
    expect(root).toContain('data-widget="sign_in"');
    expect(root).toContain('data-state="idle"');
    expect(text(out)).toContain("Sign in with Notion");
    expect(text(tagsOf(out, "connect-monogram")[0] ?? "")).toBe("");
    expect(out).toMatch(/data-testid="connect-monogram"[^>]*>N</);
    const button = control("connect-sign-in");
    expect(button.disabled).toBeFalsy();
    expect(button.variant).toBe("outline");
    expect(button.size).toBe("lg");
    expect(String(button.className)).toContain("w-full");
    expect(String(button.className)).toContain("max-lg:min-h-11");
    expect(out).toContain("whitespace-normal");
    const described = String(button["aria-describedby"]).split(" ");
    const audience = described.map((id) => textById(out, id));
    expect(audience).toContain(
      "Only you can use it. In private chats, your personal assistant can read the data you allow.",
    );
    expect(text(out)).not.toContain("Use the");
    // The audience is never truncated: it wraps.
    const [line] = tagsOf(out, "connect-audience");
    expect(line).not.toContain("truncate");
    expect(line).toContain("break-words");
  });

  it("with a label the account hint shows, tied to the button; a mailbox reads 'mailbox'; the same-service hint names the previous account", () => {
    const out = render(
      signIn({ label: "info@", labelKind: "mailbox", audience: TEAM_LINE, previousLabel: "ventas@" }),
    );
    const described = String(control("connect-sign-in")["aria-describedby"]).split(" ");
    const lines = described.map((id) => textById(out, id));
    expect(lines).toContain("Use the info@ mailbox.");
    expect(lines).toContain("For Soporte · 4 people");
    expect(text(out)).toContain("If Notion signs you in as ventas@, switch to info@ there.");
    h.controls.clear();
    expect(text(render(signIn({ label: "Ventas" })))).toContain("Use the Ventas account.");
  });

  it("a card that opens the service to the whole company says so, tied to the button (07.41-18 review)", () => {
    const out = render(signIn({ audience: TEAM_LINE, opensServer: "company" }));
    const described = String(control("connect-sign-in")["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id))).toContain("This opens Notion to the whole company.");
    h.controls.clear();
    expect(text(render(signIn({ opensServer: null })))).not.toContain("whole company");
  });

  it("says before the tap that only work accounts can sign in, and the way for a personal one (ADR-0166)", () => {
    const out = render(signIn({ workAccountsOnly: "other_way" }));
    const described = String(control("connect-sign-in")["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id)).join(" ")).toContain("tell me its address");
    expect(text(render(signIn({ workAccountsOnly: "only" }, "es")))).toContain("no personales");
    expect(render(signIn())).not.toContain("connect-work-only");
  });

  it("the receipt of a personal connection names the account; a mismatch keeps its own line (ADR-0166)", () => {
    expect(text(render(receipt({ label: "ana@outlook.test" })))).toContain("Account: ana@outlook.test");
    expect(render(receipt({ label: null }))).not.toContain("connect-account");
    expect(render(receipt({ label: "ana@", providerLabel: "ben@outlook.test" }))).not.toContain(
      "connect-account",
    );
  });

  it("in Spanish every word is the Spanish row", () => {
    const out = text(render(signIn({}, "es")));
    expect(out).toContain("Inicia sesión con Notion");
    expect(out).toContain("Solo tú podrás usarla");
    expect(out).not.toContain("Sign in");
  });

  it("one tap posts the hash-bound sign-in and sends the whole page to the vendor; the server brings the person back", async () => {
    vi.mocked(api.post).mockResolvedValue({ authorizeUrl: "https://api.notion.example/authorize?state=x" });
    render(signIn());
    (control("connect-sign-in").onClick as () => void)();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign).toHaveBeenCalledWith("https://api.notion.example/authorize?state=x");
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/sign-in`, {
      body: { actionHash: HASH },
      schema: ConnectSignInAnswer,
    });
    // 07.41 review IN-01: the return to the card is the server's (the sign-in ends at the card's own chat); nothing is
    // kept in the page's storage that no page ever reads.
    expect(storage.size).toBe(0);
  });

  it("a non-https or non-absolute authorize URL is never followed (http only on an http page)", async () => {
    for (const bad of [
      "http://evil.example/authorize",
      "javascript:alert(1)",
      "/settings/connections",
      "//evil.example/x",
      "data:text/html,x",
      "notaurl",
    ]) {
      expect(safeAuthorizeUrl(bad, "https:")).toBeNull();
    }
    expect(safeAuthorizeUrl("https://a.example/x", "https:")).toBe("https://a.example/x");
    expect(safeAuthorizeUrl("http://localhost:3400/x", "http:")).toBe("http://localhost:3400/x");
    expect(safeAuthorizeUrl("javascript:alert(1)", "http:")).toBeNull();

    vi.mocked(api.post).mockResolvedValue({ authorizeUrl: "http://evil.example/authorize" });
    const qc = client();
    render(signIn(), qc);
    (control("connect-sign-in").onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(assign).not.toHaveBeenCalled();
  });

  it("pending reads Opening {Service}… with no enabled button, busy and announced politely", () => {
    const out = render(signIn({ state: "pending" }));
    expect(text(out)).toContain("Opening Notion…");
    expect(control("connect-sign-in").disabled).toBe(true);
    expect(out).toContain('aria-busy="true"');
    expect(out).toMatch(/aria-live="polite"[^>]*>Opening Notion…</);
    expect(out).toContain("motion-reduce:animate-none");
    expect(connectPillOf(signIn({ state: "pending" }))).toEqual({
      status: "running",
      label: "Signing in",
    });
  });

  it("while the system browser signs in, the card offers to open it again, and only that card (ADR-0169)", () => {
    expect(render(signIn({ state: "pending" }))).not.toContain("connect-open-again");
    const waiting = vi.spyOn(cardSignIn(), "waitingFor").mockReturnValue(REQUEST);
    const reopen = vi.spyOn(cardSignIn(), "reopen").mockReturnValue();
    try {
      expect(text(render(signIn({ state: "pending" }, "es")))).toContain("Volver a abrir el navegador");
      (control("connect-open-again").onClick as () => void)();
      expect(reopen).toHaveBeenCalledExactlyOnceWith(REQUEST);
      waiting.mockReturnValue(MESSAGE);
      expect(render(signIn({ state: "pending" }))).not.toContain("connect-open-again");
    } finally {
      waiting.mockRestore();
      reopen.mockRestore();
    }
  });

  it("a vendor cancel reads You didn't finish signing in, with Try again; Try again runs the same sign-in", async () => {
    const view = signIn({ state: "failed", error: { code: "vendor_cancel", retryable: true } });
    const out = render(view);
    expect(text(out)).toContain("You didn't finish signing in to Notion.");
    const again = control("connect-sign-in");
    expect(text(out)).toContain("Try again");
    expect(again.disabled).toBeFalsy();
    expect(text(out)).toContain("Only you can use it");
    vi.mocked(api.post).mockResolvedValue({ authorizeUrl: "https://api.notion.example/authorize" });
    (again.onClick as () => void)();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://api.notion.example/authorize"));
    // A final failure offers no retry.
    h.controls.clear();
    const final = render(signIn({ state: "failed", error: { code: "not_allowed", retryable: false } }));
    expect(text(final)).toContain("You can't do this anymore. Ask an admin if you need it.");
    expect(h.controls.has("connect-sign-in")).toBe(false);
  });
});

describe("connect card: state lines and receipts", () => {
  it("keeps Undo but does not claim a working connection after tool discovery failed", () => {
    const view = receipt({ toolsUnavailable: true }, "es");
    expect(connectPillOf(view)).toEqual({ status: "pending", label: "Cuenta guardada" });
    const out = text(render(view));
    expect(out).toContain("No pudimos comprobar");
    expect(out).toContain("Deshacer");
    expect(out).not.toContain("está conectado");
  });
  it("expired, superseded and cancelled show their fixed line and no button", () => {
    const lines: Array<[ConnectState, string, string]> = [
      ["expired", "This expired. Ask me again to connect Notion.", "Expired"],
      ["superseded", "Replaced by a newer request.", "Replaced"],
      ["cancelled", "Cancelled. Nothing changed.", "Cancelled"],
    ];
    for (const [state, line, pill] of lines) {
      h.controls.clear();
      const out = render(signIn({ state }));
      expect(text(out)).toContain(line);
      expect(out).not.toContain("<button");
      expect(text(out)).not.toContain("Sign in with");
      expect(connectPillOf(signIn({ state }))).toEqual({ status: "cancelled", label: pill });
    }
  });

  it("an open card reads Expired on its own once expiresAt passed", () => {
    const view = signIn({ expiresAt: "2026-12-22T10:00:00.000Z" });
    const after = Date.parse("2026-12-22T10:00:01.000Z");
    expect(connectPillOf(view, after)).toEqual({ status: "cancelled", label: "Expired" });
    const out = wrap(client(), <ConnectCard messageId={MESSAGE} card={card} view={view} now={after} />);
    expect(text(out)).toContain("This expired. Ask me again to connect Notion.");
    expect(out).not.toContain("<button");
  });

  it("the done receipt for me says Your {Service} is connected; a different provider account reads the mismatch line", () => {
    const out = render(receipt());
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="receipt"');
    expect(text(out)).toContain("Your Notion is connected");
    expect(text(out)).toContain("Only you can use it");
    expect(out).toContain("text-success-text");
    // Plan 17 adds the receipt's one button, Undo, while the window is open (connect-confirm.test.tsx); nothing else.
    expect([...h.controls.keys()]).toEqual(["connect-undo"]);
    const mismatch = text(render(receipt({ label: "soporte@", providerLabel: "ventas@" })));
    expect(mismatch).toContain("Connected as ventas@ (you asked for soporte@).");
    const shared = text(render(receipt({ label: "soporte@", audience: TEAM_LINE })));
    expect(shared).toContain("soporte@ is connected for Soporte");
    expect(shared).toContain("4 people can use it now");
    expect(connectPillOf(receipt())).toEqual({ status: "succeeded", label: "Connected" });
    expect(text(render(receipt({}, "es")))).toContain("Tu Notion está conectado");
  });
});

/**
 * 07.41-25 (gap A): a card that sets one bot's fixed account states ADR-0062's exception on the sign-in line, tied to
 * the button, and again on the receipt; both languages.
 */
describe("connect card: one bot's account (07.41-25)", () => {
  const BOT_LINE: ConnectAudienceLine = { kind: "bot", names: ["Soporte"], more: 0, people: null };

  it("the sign-in card says only that bot will use the account, whoever asks it, tied to the button", () => {
    const out = render(signIn({ label: "info@", labelKind: "mailbox", audience: BOT_LINE }));
    const described = String(control("connect-sign-in")["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id))).toContain(
      "Only the Soporte bot will use this account, whoever asks it.",
    );
    h.controls.clear();
    expect(text(render(signIn({ audience: BOT_LINE }, "es")))).toContain(
      "Solo el bot Soporte usará esta cuenta, la pida quien la pida.",
    );
  });

  it("the receipt names the bot and says it again; no people count", () => {
    const out = text(render(receipt({ label: "info@", audience: BOT_LINE })));
    expect(out).toContain("info@ is connected for Soporte");
    expect(out).toContain("Only the Soporte bot will use this account, whoever asks it.");
    expect(out).not.toContain("people can use it now");
    h.controls.clear();
    expect(text(render(receipt({ label: "info@", audience: BOT_LINE }, "es")))).toContain(
      "Solo el bot Soporte usará esta cuenta, la pida quien la pida.",
    );
  });
});

describe("connect card: other readers", () => {
  it("a reader sees who is connecting what in a muted line: no button, no audience, no hash", () => {
    const out = render(reader());
    expect(tagsOf(out, "connect-card")[0]).toContain('data-viewer="reader"');
    expect(text(out)).toContain("Ana is connecting Notion.");
    const [line] = tagsOf(out, "connect-reader");
    expect(line).toContain("text-muted-foreground");
    expect(text(out)).toContain("Only Ana can answer this.");
    expect(out).not.toContain("<button");
    expect(out).not.toContain(HASH);
    expect(out).not.toContain(REQUEST);
    expect(text(out)).not.toContain("Only you can use it");
    expect(text(out)).not.toContain("Sign in");
    expect(connectPillOf(reader())).toEqual({ status: "pending", label: "Waiting for Ana" });
    expect(connectLeadOf(reader())).toBe("Ana is connecting Notion.");
  });
});

describe("connect card: other readers see how it ended (07.41 review ME-06)", () => {
  it("a finished disconnect reads Disconnected, and the line says Ana is disconnecting it", () => {
    const done: ConnectCardView = {
      ...reader("done", "receipt"),
      outcome: "disconnected",
      change: "disconnect",
    };
    expect(connectPillOf(done)).toEqual({ status: "succeeded", label: "Disconnected" });
    expect(connectLeadOf(done)).toBe("Ana is disconnecting Notion.");
    expect(text(render(done))).toContain("Ana is disconnecting Notion.");
  });

  it("a confirmation reads that Ana is changing who can use it; an asked-admin receipt waits for an admin", () => {
    const confirm: ConnectCardView = { ...reader("idle", "confirm"), change: "grant" };
    expect(connectLeadOf(confirm)).toBe("Ana is changing who can use Notion.");
    const asked: ConnectCardView = { ...reader("done", "receipt"), outcome: "asked_admin" };
    expect(connectPillOf(asked)).toEqual({ status: "pending", label: "Waiting for an admin" });
    expect(connectPillOf(reader("done", "receipt"))).toEqual({ status: "succeeded", label: "Connected" });
  });
});

describe("connect card: widgets of later plans", () => {
  it("the choice widget renders its own chips (07.41-14, connect-widgets.test.tsx), with the waiting pill", () => {
    const out = render(anyWidget("choice", "idle", "en"));
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="choice"');
    expect(text(out)).toContain("Who is it for?");
    expect(h.controls.has("connect-chip-opt_aaaaaaaaaaaaaaaa")).toBe(true);
    expect(connectPillOf(anyWidget("choice", "idle", "en"))).toEqual({
      status: "pending",
      label: "Waiting for you",
    });
  });

  it("the secret widget renders its sealed field (07.41-14, connect-widgets.test.tsx), with the waiting pill", () => {
    const out = render(anyWidget("secret", "idle", "en"));
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="secret"');
    expect(text(out)).toContain("Paste your Notion key.");
    expect(out).toMatch(/<input[^>]*type="password"/);
    expect(connectPillOf(anyWidget("secret", "idle", "en"))).toEqual({
      status: "pending",
      label: "Waiting for you",
    });
  });

  it("the confirm widget renders its effect and its two buttons (07.41-17, connect-confirm.test.tsx), with the waiting pill", () => {
    const out = render(anyWidget("confirm", "idle", "en"));
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="confirm"');
    // The count is a tabular span, which this file's text() reads as a space.
    expect(text(out)).toMatch(/Soporte \( ?4 people\) will be able to use soporte@\./);
    expect(h.controls.has("connect-cancel")).toBe(true);
    expect(h.controls.has("connect-confirm-commit")).toBe(true);
    expect(out).not.toContain("<input");
    expect(connectPillOf(anyWidget("confirm", "idle", "en"))).toEqual({
      status: "pending",
      label: "Waiting for you",
    });
  });
});

describe("connect card: pill words", () => {
  it("connectPillOf maps every state to the UI-SPEC word and tone", () => {
    const cases: Array<[ConnectCardView, { status: string; label: string }]> = [
      [signIn(), { status: "pending", label: "Waiting for you" }],
      [signIn({ state: "pending" }), { status: "running", label: "Signing in" }],
      [anyWidget("secret", "pending", "en"), { status: "running", label: "Checking" }],
      [anyWidget("confirm", "pending", "en"), { status: "running", label: "Saving" }],
      [signIn({ state: "failed" }), { status: "failed", label: "Didn't work" }],
      [receipt({ outcome: "granted" }), { status: "succeeded", label: "Access given" }],
      [receipt({ outcome: "revoked" }), { status: "succeeded", label: "Access removed" }],
      [receipt({ outcome: "disconnected" }), { status: "succeeded", label: "Disconnected" }],
      [receipt({ outcome: "undone" }), { status: "succeeded", label: "Undone" }],
      [reader("done", "receipt"), { status: "succeeded", label: "Connected" }],
      [reader("failed"), { status: "failed", label: "Didn't work" }],
      [signIn({}, "es"), { status: "pending", label: "Te toca a ti" }],
    ];
    for (const [view, pill] of cases) expect(connectPillOf(view)).toEqual(pill);
  });

  it("the asked-admin receipt waits for an admin in the amber (pending) tone, in both languages", () => {
    expect(connectPillOf(receipt({ outcome: "asked_admin", audience: null }))).toEqual({
      status: "pending",
      label: "Waiting for an admin",
    });
    expect(connectPillOf(receipt({ outcome: "asked_admin", audience: null }, "es"))).toEqual({
      status: "pending",
      // 07.41 review ME-06: the same word is the card's stored pill, at most 24 characters.
      label: "Esperando a un admin",
    });
  });

  it("connectRequestKeys scope the card's request queries for the later widgets", () => {
    expect(connectRequestKeys.all).toEqual(["connect"]);
    expect(connectRequestKeys.options(REQUEST, "sop")).toEqual(["connect", REQUEST, "options", "sop"]);
  });
});

describe("connect card: no technical words (D-05, R-07)", () => {
  it("every widget × state × language renders without a forbidden word", () => {
    const widgets: ConnectWidget[] = ["choice", "sign_in", "secret", "confirm", "receipt"];
    const states: ConnectState[] = [
      "idle",
      "pending",
      "done",
      "failed",
      "expired",
      "superseded",
      "cancelled",
    ];
    const errors = [
      "vendor_cancel",
      "service_down",
      "key_rejected",
      "not_allowed",
      "insecure_install",
    ] as const;
    let rendered = 0;
    for (const language of ["en", "es"] as const) {
      for (const widget of widgets) {
        for (const state of states) {
          const views: ConnectCardView[] = [anyWidget(widget, state, language), reader(state, widget)];
          if (state === "failed") {
            for (const code of errors) {
              views.push({
                ...(anyWidget(widget, state, language) as ConnectAskerView),
                error: { code, retryable: true },
              } as ConnectCardView);
            }
          }
          for (const view of views) {
            const words = text(render(view));
            expect(words.length).toBeGreaterThan(0);
            expect(hasForbiddenConnectWord(words), `${language} ${widget} ${state}: ${words}`).toBe(false);
            const pill = connectPillOf(view);
            expect(hasForbiddenConnectWord(pill.label)).toBe(false);
            expect(hasForbiddenConnectWord(connectLeadOf(view))).toBe(false);
            rendered++;
          }
        }
      }
      for (const outcome of [
        "connected",
        "granted",
        "revoked",
        "disconnected",
        "undone",
        "asked_admin",
      ] as const) {
        const words = text(render(receipt({ outcome, label: "soporte@", audience: TEAM_LINE }, language)));
        expect(hasForbiddenConnectWord(words), words).toBe(false);
        rendered++;
      }
    }
    expect(rendered).toBeGreaterThan(150);
  });
});

describe("connect card: where the service comes from (ADR-0182)", () => {
  const cases = [
    [
      "official",
      "Official connection, straight to the service.",
      "Conexión oficial, directa con el servicio.",
    ],
    ["composio", "Through Composio", "A través de Composio"],
    ["company", "Added by your company.", "Lo añadió tu empresa."],
    ["public_list", "From the public list, not reviewed.", "De la lista pública, sin revisar."],
  ] as const;

  it("one line before the button, read with it, in both languages", () => {
    for (const [source, en, es] of cases) {
      const out = render(signIn({ source }));
      expect(text(out), source).toContain(en);
      expect(out.indexOf('data-testid="connect-source"')).toBeLessThan(
        out.indexOf('data-testid="connect-sign-in"'),
      );
      const described = String(control("connect-sign-in")["aria-describedby"]).split(" ");
      expect(described.map((id) => textById(out, id)).join(" "), source).toContain(en);
      expect(text(render(signIn({ source }, "es"))), source).toContain(es);
    }
  });

  it("says nothing when the server claims nothing", () => {
    expect(tagsOf(render(signIn()), "connect-source")).toEqual([]);
  });
});

describe("connect card: an unreviewed public-list service (07.41-15 review)", () => {
  const unreviewed = { host: "acme.tpl.test", publisher: "io.github.fake" };

  it("the sign-in shows the whole filled host, the namespace and 'not reviewed' before the tap, tied to the button", () => {
    const out = render(signIn({ unreviewed }));
    const [line] = tagsOf(out, "connect-unreviewed");
    expect(line).toBeDefined();
    expect(line).toContain("wrap-anywhere");
    expect(line).not.toContain("truncate");
    expect(text(out)).toContain("acme.tpl.test · io.github.fake · not reviewed");
    // Before the button, and read with it.
    expect(out.indexOf('data-testid="connect-unreviewed"')).toBeLessThan(
      out.indexOf('data-testid="connect-sign-in"'),
    );
    const described = String(control("connect-sign-in")["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id))).toContain(
      "acme.tpl.test · io.github.fake · not reviewed",
    );
    expect(text(render(signIn({ unreviewed }, "es")))).toContain(
      "acme.tpl.test · io.github.fake · sin revisar",
    );
  });

  it("a reviewed or catalog service shows no such line", () => {
    expect(tagsOf(render(signIn()), "connect-unreviewed")).toEqual([]);
    expect(tagsOf(render(signIn({ unreviewed: null })), "connect-unreviewed")).toEqual([]);
  });
});

describe("connect card: the service's name on the sign-in line (07.41-23 follow-up)", () => {
  const outlook = { service: "Outlook", signInService: "Outlook (Microsoft 365)" };

  it("the button names the provider once; every other line says the person's word", () => {
    const out = render(
      signIn({ ...outlook, label: "soporte@", labelKind: "mailbox", previousLabel: "info@" }),
    );
    const words = text(out);
    expect(words).toContain("Sign in with Outlook (Microsoft 365)");
    expect(words.split("Microsoft 365")).toHaveLength(2);
    expect(words).toContain("If Outlook signs you in as info@, switch to soporte@ there.");
    expect(out).toMatch(/data-testid="connect-monogram"[^>]*>O</);
    h.controls.clear();
    expect(text(render(signIn(outlook, "es")))).toContain("Inicia sesión con Outlook (Microsoft 365)");
  });

  it("while opening the button keeps that name; a vendor cancel says the person's word", () => {
    expect(text(render(signIn({ ...outlook, state: "pending" })))).toContain(
      "Opening Outlook (Microsoft 365)…",
    );
    h.controls.clear();
    const failed = text(
      render(signIn({ ...outlook, state: "failed", error: { code: "vendor_cancel", retryable: true } })),
    );
    expect(failed).toContain("You didn't finish signing in to Outlook.");
  });

  it("without a sign-in name the button says the service as it is", () => {
    expect(text(render(signIn({ service: "Outlook", signInService: null })))).toContain(
      "Sign in with Outlook",
    );
    h.controls.clear();
    expect(text(render(signIn({ service: "Outlook" })))).not.toContain("Microsoft 365");
  });

  it("the receipt says the person's word, never the provider", () => {
    expect(text(render(receipt({ service: "Outlook" })))).toContain("Your Outlook is connected");
  });
});
