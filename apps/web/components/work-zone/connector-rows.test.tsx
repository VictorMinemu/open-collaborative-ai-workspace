import {
  type ConnectAskerView,
  type ConnectCardView,
  type ConnectLanguage,
  hasForbiddenConnectWord,
  WorkConnectorCallCode,
  type WorkConnectorCallView,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { connectorCallsOptions, workConnectCardOptions } from "@/lib/work-connector-queries";
import { currentCheckoutViewer } from "@/lib/workzone-queries";
import { ConnectCardRow, ConnectorCallItem, ConnectorCallRow } from "./connector-rows";

/**
 * 07.42-16 (ADR-0117 §2, §3, §6; 07.41-UI-SPEC "Work Zone rendering"): what a session's readers see of a connector
 * call and of a connect card, rendered to static markup like every web component test. Buttons are recorded by test id,
 * so a test runs what pressing one runs.
 */

type Recorded = Record<string, unknown>;
const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  /** The sealed field's element as its component's ref sees it (a static render attaches no ref). */
  field: null as null | { value: string; focus: () => void },
}));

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
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      const ref = (props as { ref?: { current: unknown } }).ref;
      if ((props as Recorded)["data-testid"] === "connect-secret-field" && ref) ref.current = h.field;
      return createElement(actual.Input, props);
    },
  };
});

const SESSION = "1a1a1a1a-1111-4111-8111-111111111111";
const PROMPT = "3c3c3c3c-3333-4333-8333-333333333333";
const CALL = "4d4d4d4d-4444-4444-8444-444444444444";
const CARD = "5e5e5e5e-5555-4555-8555-555555555555";
const ANA = { id: "7a7a7a7a-7777-4777-8777-777777777777", name: "Ana" };
const BEN = "8b8b8b8b-8888-4888-8888-888888888888";
const HASH = "a".repeat(64);
const LATER = "2099-12-22T10:00:00.000Z";

const call = (over: Partial<WorkConnectorCallView> = {}): WorkConnectorCallView => ({
  callId: CALL,
  promptId: PROMPT,
  state: "ok",
  service: "Zendesk",
  action: "Create ticket",
  readOnly: false,
  accountLabel: "soporte@",
  ownAccount: false,
  approvalId: null,
  refusalCode: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  finishedAt: "2026-12-22T10:00:02.000Z",
  ...over,
});

let qc: QueryClient;
const signIn = (user: string) =>
  qc.setQueryData(queryKeys.me, { organization: { id: "org" }, user: { id: user }, sessionId: "login" });
const speak = (language: string) => vi.stubGlobal("navigator", { language, onLine: true });
const render = (node: ReactNode) => {
  h.controls.clear();
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
};
const text = (html: string) =>
  html
    .replaceAll("<!-- -->", "")
    .replace(/<\/?(?:span|time)[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
const press = (testId: string) => {
  const control = h.controls.get(testId);
  if (!control) throw new Error(`No ${testId}`);
  (control.onClick as () => void)();
};

beforeEach(() => {
  qc = new QueryClient();
  signIn(ANA.id);
  speak("en-US");
  vi.stubGlobal("window", {
    location: { protocol: "https:", pathname: "/work-zone/x", search: "", hash: "", assign: vi.fn() },
  });
  for (const fn of [api.get, api.post]) vi.mocked(fn).mockReset();
});
afterEach(() => {
  qc.clear();
  vi.unstubAllGlobals();
});

const row = (view: WorkConnectorCallView, viewerId: string | null = ANA.id) =>
  render(<ConnectorCallRow call={view} author={ANA} viewerId={viewerId} />);

describe("a call row (R-02: it says which account answered)", () => {
  it("names a shared account by its label, for everybody", () => {
    for (const viewer of [ANA.id, BEN]) {
      expect(text(row(call(), viewer))).toBe("Zendesk · Create ticket · as soporte@ Done");
    }
    speak("es-ES");
    expect(text(row(call()))).toBe("Zendesk · Create ticket · como soporte@ Hecho");
  });

  it("the author's own account: 'your account' and its label for them, only whose it is for anybody else", () => {
    const mine = call({ accountLabel: "ana@correo.es", ownAccount: true });
    const theirs = call({ accountLabel: null, ownAccount: false });
    expect(text(row(mine))).toContain("as your account (ana@correo.es)");
    expect(text(row(theirs, BEN))).toBe("Zendesk · Create ticket · as Ana's account Done");
    speak("es");
    expect(text(row(mine))).toContain("con tu cuenta (ana@correo.es)");
    expect(text(row(theirs, BEN))).toContain("con la cuenta de Ana");
  });

  it("says nothing of an account when none was chosen", () => {
    const none = { state: "refused", accountLabel: null, ownAccount: false } as const;
    for (const refusalCode of [
      "not_connected",
      "account_choice_required",
      "account_not_found",
      "plan_mode",
      "cap_reached",
      "invalid",
      "denied",
      "approval_required",
    ] as const)
      for (const viewer of [ANA.id, BEN]) {
        const words = text(row(call({ ...none, refusalCode }), viewer));
        expect(words, refusalCode).toMatch(/^Zendesk · Create ticket Not done/);
        expect(words).not.toMatch(/Ana|unknown/i);
      }
    // These end a call whose account was already chosen, so the reader still learns whose it was.
    for (const refusalCode of ["needs_reconnect", "insufficient_scope", "blocked", "unavailable"] as const)
      expect(text(row(call({ ...none, refusalCode }), BEN)), refusalCode).toContain("as Ana's account");
  });

  it("each state has its word, and each ending its plain sentence, never a code", () => {
    const words = (over: Partial<WorkConnectorCallView>) => text(row(call(over)));
    expect(words({ state: "running", finishedAt: null })).toMatch(/Working$/);
    expect(words({ state: "awaiting_approval", finishedAt: null })).toMatch(/Waiting$/);
    expect(words({ state: "unknown" })).toMatch(
      /Not confirmed We can't tell if this finished. Check it in Zendesk.$/,
    );
    for (const language of ["en", "es"]) {
      speak(language);
      for (const code of WorkConnectorCallCode.options) {
        const state = code === "error" || code === "service_error" ? "failed" : "refused";
        const shown = words({ state, refusalCode: code });
        expect(shown, code).toMatch(/\.$/);
        expect(shown, code).not.toMatch(/_|\{/);
        expect(hasForbiddenConnectWord(shown), shown).toBe(false);
      }
    }
    speak("en");
    expect(words({ state: "refused", refusalCode: "plan_mode" })).toContain(
      "This session is only planning, so Zendesk can't change anything.",
    );
  });

  it("a name nobody granted, and a service whose tool has no title of its own", () => {
    expect(
      text(
        row(
          call({
            state: "refused",
            refusalCode: "invalid",
            service: null,
            action: null,
            readOnly: null,
            accountLabel: null,
          }),
        ),
      ),
    ).toBe("Something that isn't available here Not done The request was not valid. Nothing was sent.");
    expect(text(row(call({ action: "Zendesk" })))).toBe("Zendesk · as soporte@ Done");
  });

  it("names from outside are text: no markup, no link, and a hidden character shows", () => {
    const html = row(
      call({
        service: "<b>Evil</b> [x](https://evil.example)",
        action: "**Send** ⟨U+202E⟩",
        accountLabel: "https://evil.example",
      }),
    );
    expect(html).not.toMatch(/<a |<b>|<strong/);
    expect(html).toContain("&lt;b&gt;Evil");
    expect(html).toContain("hidden character U+202E");
  });

  it("wraps instead of cutting: nothing in it truncates", () => {
    expect(row(call())).not.toContain("truncate");
  });
});

describe("the call item: a call by its id", () => {
  const item = (viewerId: string | null = ANA.id) =>
    render(
      <ConnectorCallItem
        sessionId={SESSION}
        promptId={PROMPT}
        callId={CALL}
        runtime="codex"
        author={ANA}
        viewerId={viewerId}
      />,
    );
  it("draws the viewer's own reading of it, and nothing until it is there", () => {
    expect(item()).toBe("");
    const options = connectorCallsOptions(SESSION, PROMPT, currentCheckoutViewer(qc));
    qc.setQueryData(options.queryKey, { calls: [call({ callId: CARD, action: "Another" }), call()] });
    expect(text(item())).toBe("Zendesk · Create ticket · as soporte@ Done");
  });
});

const signInView = (
  over: Partial<Extract<ConnectAskerView, { widget: "sign_in" }>> = {},
  language: ConnectLanguage = "en",
): ConnectCardView => ({
  viewerIsAsker: true,
  requestId: CARD,
  state: "idle",
  service: "Notion",
  language,
  expiresAt: LATER,
  actionHash: HASH,
  widget: "sign_in",
  label: null,
  labelKind: "account",
  audience: { kind: "me", names: [], more: 0, people: 1 },
  previousLabel: null,
  ...over,
});

describe("a connect card in the session", () => {
  const key = () => workConnectCardOptions(CARD, currentCheckoutViewer(qc)).queryKey;
  const card = (view?: ConnectCardView, runtime: "claude-code" | "codex" = "claude-code") => {
    if (view) qc.setQueryData(key(), view);
    return render(<ConnectCardRow sessionId={SESSION} requestId={CARD} runtime={runtime} />);
  };

  it("the author gets the chat's card under the runtime's name, with its kind, its state and one button", () => {
    const html = card(signInView());
    const words = text(html);
    expect(words).toMatch(/^Claude Code/);
    for (const part of ["Connection", "Waiting for you", "Sign in with Notion", "Only you can use it"])
      expect(words).toContain(part);
    expect(html).toContain('data-testid="connect-card"');
    expect(html).toContain("max-w-[34rem]");
    expect(html).toContain(`data-request-id="${CARD}"`);
    expect(text(card(signInView({}, "es"), "codex"))).toMatch(/^Codex .*Conexión.*Te toca a ti/);
  });

  it("the workspace's badge says that the runtime did not make the card", () => {
    expect(text(card(signInView()))).toContain("This card was made by the workspace, not by Claude Code.");
  });

  it("another reader gets the one line and no button", () => {
    const html = card({
      viewerIsAsker: false,
      widget: "sign_in",
      state: "idle",
      askerName: "Ana",
      service: "Notion",
    });
    expect(text(html)).toContain("Ana is connecting Notion.");
    expect(text(html)).toContain("Only Ana can answer this.");
    expect(html).not.toContain("<button");
  });

  it("nothing at all while the server says there is no such card", () => {
    expect(card()).toBe("");
  });

  it("an open card reads Expired once its time passed, on the pill and in the body", () => {
    const words = text(card(signInView({ expiresAt: "2020-01-01T00:00:00.000Z" })));
    expect(words).toContain("Expired");
    expect(words).toContain("Ask me again to connect Notion.");
  });

  it("a decision reads this card again, never a chat's", async () => {
    const receipt = {
      viewerIsAsker: true,
      requestId: CARD,
      state: "done",
      service: "Notion",
      language: "en",
      expiresAt: null,
      actionHash: HASH,
      widget: "receipt",
      outcome: "connected",
      label: null,
      audience: { kind: "me", names: [], more: 0, people: 1 },
      providerLabel: null,
      undo: { until: LATER, undoHash: "b".repeat(64) },
      connectAgain: false,
    } as ConnectCardView;
    vi.mocked(api.get).mockResolvedValue(receipt);
    vi.mocked(api.post).mockRejectedValueOnce(new Error("refused")).mockResolvedValue({ ok: true });
    qc.setQueryData(key(), signInView());
    const stop = new QueryObserver(
      qc,
      workConnectCardOptions(CARD, currentCheckoutViewer(qc)) as never,
    ).subscribe(() => {});
    try {
      // A refused sign-in tap.
      card(signInView());
      press("connect-sign-in");
      await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
      // An Undo that went through.
      card(receipt);
      press("connect-undo");
      await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.post).mock.calls.map(([path]) => path)).toEqual([
        `/api/v1/connect/${CARD}/sign-in`,
        `/api/v1/connect/${CARD}/undo`,
      ]);
      for (const [path] of vi.mocked(api.get).mock.calls) expect(path).toBe(`/api/v1/connect/${CARD}`);
    } finally {
      stop();
    }
  });

  it("a key typed in a session's card is sent once and never becomes a mutation's variable", async () => {
    const KEY = "hk_live_CANARY_7f3e9a1c55d04b2e";
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    h.field = { value: KEY, focus: vi.fn() };
    const seen: string[] = [];
    qc.getMutationCache().subscribe((e) => seen.push(JSON.stringify(e.mutation?.state ?? null)));
    card({
      viewerIsAsker: true,
      requestId: CARD,
      state: "idle",
      service: "Holded",
      language: "en",
      expiresAt: LATER,
      actionHash: HASH,
      widget: "secret",
      label: null,
      fieldLabel: "service_key",
      hint: null,
      audience: { kind: "me", names: [], more: 0, people: 1 },
    } as unknown as ConnectCardView);
    press("connect-secret-submit");
    expect(h.field.value).toBe("");
    await vi.waitFor(() => expect(qc.getQueryState(key())?.isInvalidated).toBe(true));
    expect(vi.mocked(api.post).mock.calls).toEqual([
      [`/api/v1/connect/${CARD}/secret`, expect.objectContaining({ body: { actionHash: HASH, value: KEY } })],
    ]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join()).not.toContain(KEY);
    expect(api.get).not.toHaveBeenCalled();
  });
});
