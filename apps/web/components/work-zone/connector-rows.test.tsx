import {
  type ApprovalDetail,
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
import { ApiRequestError, api } from "@/lib/api";
import { approvalKeys } from "@/lib/approval-queries";
import { queryKeys } from "@/lib/queries";
import { connectorCallsOptions, workConnectCardOptions } from "@/lib/work-connector-queries";
import { currentCheckoutViewer } from "@/lib/workzone-queries";
import {
  ConnectCardRow,
  ConnectorApprovalBanner,
  ConnectorApprovalRow,
  ConnectorCallItem,
  ConnectorCallRow,
} from "./connector-rows";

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
const APPROVAL = "6f6f6f6f-6666-4666-8666-666666666666";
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

  it("a tool that only has a program's name reads as words, in the row and in the question", () => {
    for (const [name, words] of [
      ["create_ticket", "Create ticket"],
      ["send-message", "Send message"],
      ["listOpenIssues", "List open issues"],
      ["API-post-page", "API post page"],
      ["search", "Search"],
      ["Create ticket (EU_west)", "Create ticket (EU_west)"],
      ["eliminar_reseña", "eliminar_reseña"],
      ["pay_now\u202e", "pay_now"],
    ] as const)
      expect(text(row(call({ action: name }))), name).toContain(`Zendesk · ${words}`);
    const waiting = held({ action: "create_ticket" });
    for (const surface of ["row", "banner"] as const)
      expect(text(show(surface, waiting, { detail: approval() })), surface).toContain("Create ticket");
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
    expect(html).toMatch(/<h2 [^>]*data-testid="connect-card-title"/);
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

type FieldsView = Extract<ApprovalDetail["view"], { type: "fields" }>;
const SECRET = "Refund 40 euros to Marta";
const WHOLE = { hiddenCharacters: false, maskedSecret: false };
type Sent = NonNullable<FieldsView["sent"]>;
/** The approval as somebody who may decide it reads it (`work_connector.call`). */
const approval = (over: Partial<ApprovalDetail> = {}, view: Partial<FieldsView> = {}): ApprovalDetail => ({
  id: APPROVAL,
  kind: "work_connector.call",
  mode: "grant",
  status: "pending",
  actionHash: HASH,
  requestedBy: { agentId: null, userId: ANA.id, displayName: "Ana" },
  createdAt: "2026-12-22T10:00:00.000Z",
  expiresAt: LATER,
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultCode: null,
  viewerCan: ["decide"],
  view: {
    type: "fields",
    title: "Claude Code wants to use Zendesk",
    fields: [
      { label: "Service", value: "Zendesk" },
      { label: "Action", value: "Create ticket" },
      { label: "Account", value: "soporte@" },
      { label: "Effect", value: "Changes data" },
      { label: "Subject", value: SECRET },
    ],
    sent: { from: 4, cut: false, notices: WHOLE, json: `{\n  "subject": "${SECRET}"\n}` },
    ...view,
  },
  ...over,
});

const held = (over: Partial<WorkConnectorCallView> = {}) =>
  call({ state: "awaiting_approval", approvalId: APPROVAL, finishedAt: null, ...over });

type Surface = "row" | "banner";
const show = (
  surface: Surface,
  view: WorkConnectorCallView,
  {
    viewerId = ANA.id,
    detail,
    ...props
  }: Record<string, unknown> & { viewerId?: string; detail?: ApprovalDetail } = {},
) => {
  if (detail) qc.setQueryData(approvalKeys.detail(APPROVAL), detail);
  const Part = surface === "row" ? ConnectorApprovalRow : ConnectorApprovalBanner;
  return render(<Part call={view} runtime="claude-code" author={ANA} viewerId={viewerId} {...props} />);
};
const buttons = (html: string) => [...html.matchAll(/<button/g)].length;

describe.each<Surface>(["row", "banner"])("a call that waits for a person: the %s", (surface) => {
  it("whoever may decide reads who asks, for what, what it changes, with whose account, and two answers", () => {
    const words = text(show(surface, held(), { detail: approval() }));
    for (const part of [
      "Claude Code wants to use Zendesk",
      "Create ticket",
      "Changes data",
      "As soporte@",
      "If nobody answers in 10 minutes, nothing is sent.",
      "See details",
      SECRET,
      "Don't allow Allow",
    ])
      expect(words).toContain(part);
    speak("es-MX");
    const spanish = text(show(surface, held(), { detail: approval() }));
    for (const part of [
      "Claude Code quiere usar Zendesk",
      "Cambia datos",
      "Como soporte@",
      "Ver detalles",
      "No permitir Permitir",
    ])
      expect(spanish).toContain(part);
    expect(hasForbiddenConnectWord(words) || hasForbiddenConnectWord(spanish)).toBe(false);
  });

  it("a call that only reads has no badge; the author's own account says so", () => {
    const words = text(
      show(surface, held({ readOnly: true, ownAccount: true, accountLabel: "ana@correo.es" }), {
        detail: approval(),
      }),
    );
    expect(words).not.toContain("Changes data");
    expect(words).toContain("As your account (ana@correo.es)");
  });

  const allow = () => h.controls.get("connector-allow")?.disabled;
  const deny = () => h.controls.get("connector-deny")?.disabled;
  const sentWith = (over: Partial<Sent>, fields?: FieldsView["fields"]) => {
    const { view } = approval();
    if (view.type !== "fields" || !view.sent) throw new Error("Unexpected view");
    return approval({}, { sent: { ...view.sent, ...over }, ...(fields ? { fields } : {}) });
  };

  it("what a change would send is open from the start, without what the question already says", () => {
    const html = show(surface, held(), { detail: approval() });
    expect(h.controls.get("connector-details-toggle")?.["aria-expanded"]).toBe(true);
    expect(text(html)).toContain(`What Zendesk will receive Subject ${SECRET}`);
    expect(text(html)).not.toContain("Effect");
    expect(allow()).toBe(false);
    // The person may still close them: it was on screen, and nothing of it was shortened.
    show(surface, held(), { detail: approval(), defaultDetailsOpen: false });
    expect(allow()).toBe(false);
  });

  it("a call that only reads keeps it behind See details, and can be allowed as it is", () => {
    const html = show(surface, held({ readOnly: true }), { detail: approval() });
    expect(h.controls.get("connector-details-toggle")?.["aria-expanded"]).toBe(false);
    expect(html).not.toContain(SECRET);
    expect(allow()).toBe(false);
  });

  it.each([
    [
      "shortened or left out",
      { cut: true },
      "Some of this is shortened. All of it is in the details.",
      "Una parte está recortada. Todo está en los detalles.",
    ],
    [
      "a hidden character",
      { notices: { ...WHOLE, hiddenCharacters: true } },
      "Contains hidden characters, shown as ⟨U+…⟩.",
      "Contiene caracteres ocultos, que se muestran como ⟨U+…⟩.",
    ],
    [
      "a masked secret",
      { notices: { ...WHOLE, maskedSecret: true } },
      "A value looks like a secret and is masked.",
      "Un valor parece un secreto y está oculto.",
    ],
  ] as const)("%s: said in one sentence, and Allow waits for the details", (_, over, en, es) => {
    for (const readOnly of [true, false])
      for (const [language, sentence, first] of [
        ["en", en, "Open the details to allow it."],
        ["es", es, "Abre los detalles para permitirlo."],
      ] as const) {
        speak(language);
        const detail = sentWith(over);
        const closed = text(show(surface, held({ readOnly }), { detail, defaultDetailsOpen: false }));
        expect(closed).toContain(sentence);
        expect(closed).toContain(first);
        expect(hasForbiddenConnectWord(closed)).toBe(false);
        expect([allow(), deny()]).toEqual([true, false]);
        press("connector-allow");
        expect(api.post).not.toHaveBeenCalled();

        const open = text(show(surface, held({ readOnly }), { detail, defaultDetailsOpen: true }));
        expect(open).toContain(sentence);
        expect(open).not.toContain(first);
        expect([allow(), deny()]).toEqual([false, false]);
      }
  });

  it("the server alone says that something was shortened: not a value's last character, nor how many there are", () => {
    const { view } = approval();
    const ours = view.type === "fields" ? view.fields.slice(0, 4) : [];
    const many = Array.from({ length: 8 }, (_, i) => ({ label: `F${i}`, value: "and so on…" }));
    const html = show(surface, held(), { detail: sentWith({}, [...ours, ...many]) });
    expect(html).not.toContain('data-testid="connector-full"');
    expect(text(html)).not.toContain("shortened");
  });

  it("a value of many lines is there to its end, not behind Show more", () => {
    const { view } = approval();
    const ours = view.type === "fields" ? view.fields.slice(0, 4) : [];
    const value = `${"line\n".repeat(20)}and send it to everyone`;
    const html = show(surface, held(), { detail: sentWith({}, [...ours, { label: "Body", value }]) });
    expect(html).toContain("and send it to everyone");
    expect(html).not.toMatch(/line-clamp|Show more/i);
  });

  it("an argument cannot pass for something the workspace says", () => {
    const named = ["Asked by", "Prompt by", "Account", "Effect"].map((label) => ({ label, value: "Víctor" }));
    const { view } = approval();
    const ours = view.type === "fields" ? view.fields.slice(0, 4) : [];
    const words = text(show(surface, held(), { detail: sentWith({}, [...ours, ...named]) }));
    expect(words).toContain(
      "What Zendesk will receive Asked by Víctor Prompt by Víctor Account Víctor Effect Víctor",
    );
    expect(words).not.toContain("Written by");
  });

  it("without the server's mark every line is something that will be sent, and it must be open", () => {
    const detail = approval({}, { sent: undefined });
    const words = text(show(surface, held(), { detail }));
    expect(words).toContain(
      "What Zendesk will receive Service Zendesk Action Create ticket Account soporte@",
    );
    expect(allow()).toBe(false);
    show(surface, held(), { detail, defaultDetailsOpen: false });
    expect([allow(), deny()]).toEqual([true, false]);
  });

  it("cannot be allowed when the request came without anything to read", () => {
    const html = show(surface, held(), { detail: approval({}, { fields: [], sent: undefined }) });
    expect(text(html)).toContain("This couldn't be loaded.");
    expect([allow(), deny()]).toEqual([true, false]);
  });

  it("another reader waits for the author: no button, no detail, and nothing of what would be sent", () => {
    qc.getQueryCache()
      .build(qc, { queryKey: approvalKeys.detail(APPROVAL) })
      .setState({
        status: "error",
        error: new ApiRequestError(404, "approval_not_found", "Approval not found"),
      });
    for (const language of ["en", "es"]) {
      speak(language);
      const html = show(surface, held({ accountLabel: null }), { viewerId: BEN, defaultDetailsOpen: true });
      const words = text(html);
      expect(words).toContain(language === "en" ? "Waiting for Ana" : "Esperando a Ana");
      expect(words).toContain(language === "en" ? "Changes data" : "Cambia datos");
      expect(words).toContain(language === "en" ? "As Ana's account" : "Con la cuenta de Ana");
      expect(buttons(html)).toBe(0);
      expect(html).not.toContain(SECRET);
    }
  });

  it("a rule can leave the answer to somebody else: that person gets the buttons, the author the wait", () => {
    const author = show(surface, held(), {
      detail: approval({ viewerCan: [] }, { fields: [], sent: undefined }),
    });
    expect(text(author)).toContain("Waiting for someone in your company to allow it");
    expect(buttons(author)).toBe(0);
    const lead = show(surface, held(), { viewerId: BEN, detail: approval() });
    expect(text(lead)).toContain("Don't allow Allow");
  });

  it("one tap is one answer to exactly the action on screen, however fast the taps come", async () => {
    vi.mocked(api.post).mockReturnValue(new Promise(() => {}));
    for (const [button, outcome] of [
      ["connector-allow", "approved"],
      ["connector-deny", "denied"],
    ] as const) {
      vi.mocked(api.post).mockClear();
      show(surface, held(), { detail: approval() });
      press(button);
      press(button);
      press("connector-allow");
      await vi.waitFor(() => expect(api.post).toHaveBeenCalled());
      expect(vi.mocked(api.post).mock.calls).toEqual([
        [
          `/api/v1/approvals/${APPROVAL}/decision`,
          expect.objectContaining({ body: { outcome, actionHash: HASH } }),
        ],
      ]);
    }
  });

  it("no answer can be given before the request is there", () => {
    const html = show(surface, held());
    expect(buttons(html)).toBe(2);
    for (const button of ["connector-allow", "connector-deny"])
      expect(h.controls.get(button)?.disabled).toBe(true);
    press("connector-allow");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("a request the browser could not load says so and offers to try again", () => {
    // One static render never fetches: it must show the failure as it stands.
    qc.setQueryDefaults(approvalKeys.detail(APPROVAL), { retryOnMount: false });
    qc.getQueryCache()
      .build(qc, { queryKey: approvalKeys.detail(APPROVAL) })
      .setState({ status: "error", error: new ApiRequestError(0, "network", "Offline") });
    const html = show(surface, held());
    expect(text(html)).toContain("This couldn't be loaded. Try again");
    expect(buttons(html)).toBe(1);
  });

  it("names from outside are text", () => {
    const html = show(surface, held({ service: "<img src=x>", action: "[Allow](https://evil.example)" }), {
      detail: approval({}, { fields: [{ label: "<b>x</b>", value: "https://evil.example" }] }),
      defaultDetailsOpen: true,
    });
    expect(html).not.toMatch(/<img|<a |<b>/);
  });

  it("both buttons can be reached with a thumb", () => {
    show(surface, held(), { detail: approval() });
    for (const button of ["connector-allow", "connector-deny", "connector-details-toggle"])
      expect(String(h.controls.get(button)?.className), button).toMatch(/max-lg:(min-)?h-11/);
  });
});

describe("what an answered call reads", () => {
  const allowed = (over: Partial<ApprovalDetail> = {}) =>
    approval({ status: "approved", decidedBy: { id: ANA.id, displayName: "Ana" }, viewerCan: [], ...over });

  it("allowed: who allowed it, and how the call goes on", () => {
    // The answer is known a moment before the call moves on.
    expect(text(show("row", held(), { detail: allowed() }))).toBe(
      "Zendesk · Create ticket · as soporte@ Working Allowed by Ana",
    );
    expect(text(show("row", held({ state: "ok" }), { detail: allowed({ status: "applied" }) }))).toBe(
      "Zendesk · Create ticket · as soporte@ Done Allowed by Ana",
    );
    speak("es");
    expect(text(show("row", held({ state: "ok" }), { detail: allowed() }))).toContain("Permitido por Ana");
  });

  it.each([
    ["denied", {}, "Not allowed. Nothing was sent.", "No permitido. No se envió nada."],
    ["expired", {}, "No answer in time. Nothing was sent.", "Sin respuesta a tiempo. No se envió nada."],
    [
      "pending",
      { expiresAt: "2020-01-01T00:00:00.000Z" },
      "No answer in time. Nothing was sent.",
      "Sin respuesta a tiempo. No se envió nada.",
    ],
    [
      "failed",
      { resultCode: "call_ended" },
      "This stopped before anything was sent.",
      "Se detuvo antes de enviar nada.",
    ],
  ] as const)("%s: one sentence and no button", (status, over, en, es) => {
    for (const [language, sentence] of [
      ["en", en],
      ["es", es],
    ] as const) {
      speak(language);
      const html = show("row", held(), { detail: approval({ status, ...over }) });
      expect(text(html)).toContain(sentence);
      expect(buttons(html)).toBe(0);
      expect(show("banner", held(), { detail: approval({ status, ...over }) })).toBe("");
    }
  });

  it("the call's own ending stands without the approval, for a reader who may not see it", () => {
    const words = text(
      show("row", held({ state: "refused", refusalCode: "approval_denied", accountLabel: null }), {
        viewerId: BEN,
      }),
    );
    expect(words).toBe("Zendesk · Create ticket · as Ana's account Not done Not allowed. Nothing was sent.");
  });

  it("a session that only plans: its sentence and no button", () => {
    const html = show("row", call({ state: "refused", refusalCode: "plan_mode", accountLabel: null }));
    expect(text(html)).toContain("This session is only planning, so Zendesk can't change anything.");
    expect(buttons(html)).toBe(0);
  });
});

describe("the details", () => {
  const known = approval().view as FieldsView;
  const open = ({ fields, ...sent }: Partial<Sent> & Pick<Partial<FieldsView>, "fields">) =>
    show("banner", held(), {
      detail: approval({}, { ...(fields ? { fields } : {}), sent: { ...(known.sent as Sent), ...sent } }),
      defaultDetailsOpen: true,
    });

  it("say everything in full once the server says that something was cut, and only then", () => {
    expect(open({})).not.toContain('data-testid="connector-full"');
    const cut = { fields: [...known.fields.slice(0, 4), { label: "Body", value: "Dear Marta…" }] };
    const html = open({ ...cut, cut: true, json: '{"body":"Dear Marta, <b>all of it</b>"}' });
    expect(html).toContain('data-testid="connector-full"');
    expect(html).toContain("&lt;b&gt;all of it");
    // It scrolls in one place a keyboard reaches, so the answers stay on screen.
    expect(html).toMatch(/data-testid="connector-details" role="region" aria-label="[^"]+" tabindex="0"/i);
  });

  it("say who wrote and who asked, in the reader's language", () => {
    speak("es");
    const people = [
      { label: "Prompt by", value: "Ana" },
      { label: "Asked by", value: "Luis" },
    ];
    const words = text(
      open({ from: 6, fields: [...known.fields.slice(0, 4), ...people, ...known.fields.slice(4)] }),
    );
    expect(words).toContain("Escrito por Ana");
    expect(words).toContain("Pedido por Luis");
    // They are not part of what the service gets.
    expect(words.indexOf("Pedido por Luis")).toBeLessThan(words.indexOf("Lo que recibirá Zendesk"));
  });

  it("are not offered when there is nothing more to see", () => {
    expect(open({ fields: known.fields.slice(0, 4), json: "{}" })).not.toContain("See details");
  });
});

describe("two places, one question", () => {
  it("the row of the call the banner asks about only says whose turn it is", () => {
    const html = show("row", held(), { detail: approval(), inBanner: true });
    expect(text(html)).toBe("Zendesk · Create ticket · as soporte@ Waiting Waiting for you");
    expect(buttons(html)).toBe(0);
    // Ben's own browser never holds what Ana may read.
    qc.removeQueries({ queryKey: approvalKeys.detail(APPROVAL) });
    expect(text(show("row", held({ accountLabel: null }), { viewerId: BEN, inBanner: true }))).toContain(
      "Waiting for Ana",
    );
  });

  it("the banner says how many more wait, and is a named place a screen reader hears of", () => {
    const html = show("banner", held(), { detail: approval(), pendingCount: 3 });
    expect(text(html)).toContain("+2 more waiting");
    expect(html).toMatch(/<section[^>]*aria-labelledby/);
    expect(html).toMatch(/role="alert"[^>]*>[^<]*Claude Code wants to use Zendesk/);
    // Nobody else is called to it.
    qc.removeQueries({ queryKey: approvalKeys.detail(APPROVAL) });
    expect(show("banner", held(), { viewerId: BEN })).not.toContain('role="alert"');
  });

  it("the call item asks when a call waits", () => {
    qc.setQueryData(approvalKeys.detail(APPROVAL), approval());
    qc.setQueryData(connectorCallsOptions(SESSION, PROMPT, currentCheckoutViewer(qc)).queryKey, {
      calls: [held()],
    });
    const html = render(
      <ConnectorCallItem
        sessionId={SESSION}
        promptId={PROMPT}
        callId={CALL}
        runtime="codex"
        author={ANA}
        viewerId={ANA.id}
      />,
    );
    expect(text(html)).toContain("Codex wants to use Zendesk");
  });
});
