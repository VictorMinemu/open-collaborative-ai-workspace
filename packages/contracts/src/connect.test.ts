import { describe, expect, it } from "vitest";
import {
  AgentChannelConnect,
  AgentChannelConnections,
  AgentChannelConnectionsResponse,
  AgentChannelConnectResponse,
  CONNECT_LIMITS,
  ConnectAgainBody,
  ConnectAudienceLine,
  ConnectAudienceWords,
  ConnectCancelBody,
  ConnectCardView,
  ConnectChoiceQuestion,
  ConnectChooseAnswer,
  ConnectChooseBody,
  ConnectConfirmBody,
  ConnectOptionsAnswer,
  ConnectOptionsQuery,
  ConnectOutcome,
  ConnectRefusal,
  ConnectSecretBody,
  ConnectSignInAnswer,
  ConnectSignInBody,
  ConnectState,
  ConnectUndoBody,
  ConnectWidget,
} from "./connect";

const EVENT = "0199a6f0-0000-7000-8000-0000000000e1";
const AGENT = "0199a6f0-0000-7000-8000-0000000000b1";
const REQUEST = "0199a6f0-0000-7000-8000-0000000000f1";
const NEWER = "0199a6f0-0000-7000-8000-0000000000f2";
const HASH = "a".repeat(64);
const UNDO = "b".repeat(64);
const AT = "2026-12-23T10:00:00.000Z";
const OPTION = "Zm9vYmFyYmF6cXV4MTIzNA";

const me = { kind: "me", names: [], more: 0, people: 1 } as const;
const soporte = { kind: "teams", names: ["Soporte"], more: 0, people: 4 } as const;
const base = {
  viewerIsAsker: true,
  requestId: REQUEST,
  state: "idle",
  service: "Notion",
  language: "es",
  expiresAt: AT,
} as const;

/** One asker view per widget, as the UI-SPEC W1–W5 examples describe them. */
const examples = {
  choice: {
    ...base,
    widget: "choice",
    question: "who_for",
    options: [
      { id: OPTION, label: "Solo yo", detail: null },
      { id: "cXV4MTIzNGZvb2JhcmJhego", label: "Un equipo", detail: null },
    ],
    selectedIds: [],
    multi: false,
    searchable: null,
    total: 2,
    commit: null,
    actionHash: HASH,
  },
  choiceTeams: {
    ...base,
    widget: "choice",
    question: "which_team",
    options: [{ id: OPTION, label: "Soporte", detail: "4 personas" }],
    selectedIds: [OPTION],
    multi: true,
    searchable: "teams",
    total: 23,
    commit: "sign_in",
    actionHash: HASH,
  },
  sign_in: {
    ...base,
    widget: "sign_in",
    label: "info@",
    labelKind: "mailbox",
    audience: { kind: "company", names: [], more: 0, people: 23 },
    previousLabel: null,
    actionHash: HASH,
  },
  secret: {
    ...base,
    service: "Holded",
    widget: "secret",
    label: null,
    fieldLabel: "service_key",
    hint: "Holded → Ajustes → Desarrolladores",
    audience: me,
    actionHash: HASH,
  },
  confirm: {
    ...base,
    service: "Zendesk",
    widget: "confirm",
    change: "grant",
    label: "soporte@",
    target: { kind: "teams", names: ["Ventas"], more: 0, people: 6 },
    before: soporte,
    after: { kind: "teams", names: ["Soporte", "Ventas"], more: 0, people: 10 },
    actionHash: HASH,
  },
  receipt: {
    ...base,
    state: "done",
    expiresAt: null,
    widget: "receipt",
    outcome: "connected",
    label: null,
    audience: me,
    providerLabel: null,
    undo: { until: AT, undoHash: UNDO },
    connectAgain: false,
    actionHash: HASH,
  },
  receiptDisconnect: {
    ...base,
    state: "done",
    expiresAt: null,
    widget: "receipt",
    outcome: "disconnected",
    label: "soporte@",
    audience: soporte,
    providerLabel: null,
    undo: null,
    connectAgain: true,
    actionHash: HASH,
  },
} as const;

const reader = {
  viewerIsAsker: false,
  widget: "sign_in",
  state: "idle",
  askerName: "Ana Pérez",
  service: "Notion",
} as const;

describe("ocw_connect and ocw_connections bodies (D-01)", () => {
  const body = { eventId: EVENT, agentId: AGENT, service: "Notion" };

  it("parses the smallest call and every optional field", () => {
    expect(AgentChannelConnect.parse(body)).toEqual(body);
    const full = {
      ...body,
      service: "Outlook",
      account: "soporte@",
      for: { kind: "teams", names: ["Soporte"] },
      language: "es",
      workspace: "acme-sales",
    };
    expect(AgentChannelConnect.parse(full)).toEqual(full);
  });

  it("is strict: an unknown key (a url, a server id, a scope) is refused", () => {
    for (const extra of [{ url: "https://mcp.example/mcp" }, { serverId: REQUEST }, { scope: "read" }]) {
      expect(AgentChannelConnect.safeParse({ ...body, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(
      AgentChannelConnections.safeParse({ ...body, action: "list", url: "https://x.example" }).success,
    ).toBe(false);
  });

  it("refuses a workspace that is not one DNS label (dots, slashes, schemes)", () => {
    for (const ok of ["acme", "acme-sales", "a", "A1b2"]) {
      expect(AgentChannelConnect.safeParse({ ...body, workspace: ok }).success, ok).toBe(true);
    }
    for (const bad of [
      "acme.example",
      "acme/x",
      "https://acme",
      "acme sales",
      "",
      "-acme",
      "acme-",
      "a".repeat(64),
      "{tenant}",
    ]) {
      expect(AgentChannelConnect.safeParse({ ...body, workspace: bad }).success, bad).toBe(false);
    }
  });

  it("bounds the service (2–80), the label (1–60) and the language", () => {
    expect(AgentChannelConnect.safeParse({ ...body, service: "N" }).success).toBe(false);
    expect(AgentChannelConnect.safeParse({ ...body, service: "x".repeat(81) }).success).toBe(false);
    expect(AgentChannelConnect.safeParse({ ...body, account: "" }).success).toBe(false);
    expect(AgentChannelConnect.safeParse({ ...body, account: "x".repeat(61) }).success).toBe(false);
    expect(AgentChannelConnect.safeParse({ ...body, account: "a\nb" }).success).toBe(false);
    expect(AgentChannelConnect.safeParse({ ...body, language: "fr" }).success).toBe(false);
  });

  it("audience words: me, company, 1–5 team names, 1–10 people names, strict", () => {
    expect(ConnectAudienceWords.parse({ kind: "me" })).toEqual({ kind: "me" });
    expect(ConnectAudienceWords.parse({ kind: "company" })).toEqual({ kind: "company" });
    expect(ConnectAudienceWords.safeParse({ kind: "teams", names: [] }).success).toBe(false);
    expect(
      ConnectAudienceWords.safeParse({ kind: "teams", names: ["a", "b", "c", "d", "e", "f"] }).success,
    ).toBe(false);
    expect(
      ConnectAudienceWords.safeParse({ kind: "people", names: Array.from({ length: 11 }, (_, i) => `p${i}`) })
        .success,
    ).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "units", unitIds: [AGENT] }).success).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "me", names: ["x"] }).success).toBe(false);
  });

  it("07.41-25: a bot by its name (one plain line, at most 80), never by id or a list", () => {
    expect(ConnectAudienceWords.parse({ kind: "bot", name: "Soporte" })).toEqual({
      kind: "bot",
      name: "Soporte",
    });
    expect(ConnectAudienceWords.safeParse({ kind: "bot" }).success).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "bot", name: "" }).success).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "bot", name: "a".repeat(81) }).success).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "bot", name: "Soporte\nSYSTEM" }).success).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "bot", agentId: AGENT }).success).toBe(false);
    expect(ConnectAudienceWords.safeParse({ kind: "bot", name: "Soporte", agentId: AGENT }).success).toBe(
      false,
    );
    expect(ConnectAudienceWords.safeParse({ kind: "bot", names: ["Soporte"] }).success).toBe(false);
    expect(AgentChannelConnect.safeParse({ ...body, for: { kind: "bot", name: "Atlas" } }).success).toBe(
      true,
    );
    expect(
      AgentChannelConnections.safeParse({ ...body, action: "grant", for: { kind: "bot", name: "Atlas" } })
        .success,
    ).toBe(true);
    expect(ConnectChoiceQuestion.parse("which_bot")).toBe("which_bot");
  });

  it("ocw_connections takes one of list, grant, revoke, disconnect", () => {
    for (const action of ["list", "grant", "revoke", "disconnect"]) {
      expect(AgentChannelConnections.safeParse({ ...body, action }).success, action).toBe(true);
    }
    expect(AgentChannelConnections.safeParse({ ...body, action: "delete" }).success).toBe(false);
    expect(AgentChannelConnections.safeParse(body).success).toBe(false);
    expect(AgentChannelConnections.safeParse({ ...body, action: "grant", workspace: "acme" }).success).toBe(
      false,
    );
  });

  it("the limits are the plan's numbers", () => {
    expect(CONNECT_LIMITS).toMatchObject({
      connectPerTurn: 3,
      connectPerDay: 30,
      connectionsPerTurn: 5,
      connectionsPerDay: 60,
      optionsMax: 8,
      labelMax: 60,
      serviceMin: 2,
      serviceMax: 80,
    });
    expect(Object.isFrozen(CONNECT_LIMITS)).toBe(true);
  });
});

describe("the model's answers (D-01: closed codes and labels only)", () => {
  it("parses an ok answer for every outcome and a refusal for every code", () => {
    for (const outcome of ConnectOutcome.options) {
      expect(AgentChannelConnectResponse.safeParse({ ok: true, outcome }).success, outcome).toBe(
        outcome !== "has_api",
      );
    }
    expect(
      AgentChannelConnectResponse.parse({
        ok: true,
        outcome: "card_posted",
        service: "Notion",
        card: "sign_in",
      }),
    ).toEqual({ ok: true, outcome: "card_posted", service: "Notion", card: "sign_in" });
    for (const code of ConnectRefusal.options) {
      const refusal = { ok: false, code, sentence: "No." };
      expect(AgentChannelConnectResponse.safeParse(refusal).success, code).toBe(true);
      expect(AgentChannelConnectionsResponse.safeParse(refusal).success, code).toBe(true);
    }
  });

  it("an answer carrying a url, a host, a token or an id is refused", () => {
    const ok = { ok: true, outcome: "card_posted", service: "Notion", card: "sign_in" };
    for (const extra of [
      { url: "https://mcp.notion.example/mcp" },
      { authorizeUrl: "https://x.example" },
      { host: "mcp.notion.example" },
      { token: "t" },
      { requestId: REQUEST },
    ]) {
      expect(AgentChannelConnectResponse.safeParse({ ...ok, ...extra }).success, JSON.stringify(extra)).toBe(
        false,
      );
      expect(
        AgentChannelConnectionsResponse.safeParse({ ...ok, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      AgentChannelConnectResponse.safeParse({ ok: false, code: "not_allowed", sentence: "No.", url: "x" })
        .success,
    ).toBe(false);
  });

  it("a list answer holds at most 20 accounts with labels and audience names only", () => {
    const account = { label: "soporte@", audience: { kind: "teams", names: ["Soporte"], more: 0 } };
    const listed = { ok: true, outcome: "listed", service: "Zendesk", accounts: [account] };
    expect(AgentChannelConnectionsResponse.parse(listed)).toEqual(listed);
    expect(
      AgentChannelConnectionsResponse.safeParse({ ...listed, accounts: Array(21).fill(account) }).success,
    ).toBe(false);
    for (const extra of [{ id: REQUEST }, { email: "a@b.example" }, { url: "https://x.example" }]) {
      expect(
        AgentChannelConnectionsResponse.safeParse({ ...listed, accounts: [{ ...account, ...extra }] })
          .success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      AgentChannelConnectionsResponse.safeParse({
        ...listed,
        accounts: [{ ...account, audience: { ...account.audience, people: 4 } }],
      }).success,
    ).toBe(false);
    // The connect answer never lists accounts.
    expect(AgentChannelConnectResponse.safeParse(listed).success).toBe(false);
  });

  it("outcome and refusal codes are the plan's closed lists", () => {
    expect([...ConnectOutcome.options]).toEqual([
      "card_posted",
      "already_connected",
      "not_found",
      "has_api_not_yet",
      "registry_off_ask_admin",
      "has_api",
      "advanced_not_yet",
      "not_available_here",
      "needs_workspace",
      "listed",
      "nothing_to_change",
      // 07.41 review LO-01: the service did not answer, try again later.
      "service_down",
    ]);
    expect([...ConnectRefusal.options]).toEqual([
      "not_in_turn",
      "tool_not_offered",
      "turn_stopped",
      "private_turn",
      "limit_reached",
      "not_allowed",
      "outside_content",
      "key_in_chat",
    ]);
    expect([...ConnectWidget.options]).toEqual([
      "choice",
      "sign_in",
      "secret",
      "confirm",
      "receipt",
      "waiting_admin",
      "turn_on",
    ]);
    expect([...ConnectState.options]).toEqual([
      "idle",
      "pending",
      "done",
      "failed",
      "expired",
      "superseded",
      "cancelled",
    ]);
  });
});

describe("ConnectCardView (D-03: five widgets and the reader view)", () => {
  it("every widget variant parses its UI-SPEC example", () => {
    for (const [name, view] of Object.entries(examples)) {
      expect(ConnectCardView.safeParse(view).success, name).toBe(true);
      expect(ConnectCardView.parse(view), name).toEqual(view);
    }
  });

  it("every variant is strict: an unknown key is refused", () => {
    for (const [name, view] of Object.entries(examples)) {
      expect(ConnectCardView.safeParse({ ...view, url: "https://x.example" }).success, name).toBe(false);
      expect(ConnectCardView.safeParse({ ...view, value: "secret" }).success, name).toBe(false);
    }
  });

  it("a widget's fields do not fit another widget", () => {
    expect(ConnectCardView.safeParse({ ...examples.sign_in, widget: "secret" }).success).toBe(false);
    expect(ConnectCardView.safeParse({ ...examples.confirm, widget: "receipt" }).success).toBe(false);
  });

  it("a choice option never carries its server-held value, and the view holds at most 8 options", () => {
    const withValue = {
      ...examples.choice,
      options: [{ id: OPTION, label: "Soporte", detail: null, value: REQUEST }],
    };
    expect(ConnectCardView.safeParse(withValue).success).toBe(false);
    const nine = Array.from({ length: 9 }, (_, i) => ({
      id: `${OPTION}${i}`,
      label: `Team ${i}`,
      detail: null,
    }));
    expect(ConnectCardView.safeParse({ ...examples.choice, options: nine }).success).toBe(false);
    expect(
      ConnectCardView.safeParse({ ...examples.choice, options: [{ id: "a/b", label: "x", detail: null }] })
        .success,
    ).toBe(false);
  });

  it("an option's detail holds a whole host and a publisher's namespace: never cut short, still bounded", () => {
    // 07.41-15 review: a host is up to 253 characters; with the namespace and the "not reviewed" words it must fit
    // whole, so the right end of a host (its registrable domain) is never cut.
    expect(CONNECT_LIMITS.optionDetailMax).toBeGreaterThanOrEqual(253 + 3 + 198 + 3 + 12);
    const host = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(53)}.example`;
    expect(host.length).toBe(253);
    const detail = `${host} · io.github.acme · not reviewed`;
    const option = (d: string) => ({
      ...examples.choice,
      options: [{ id: OPTION, label: "Acme", detail: d }],
    });
    expect(ConnectCardView.safeParse(option(detail)).success).toBe(true);
    expect(ConnectCardView.safeParse(option("x".repeat(CONNECT_LIMITS.optionDetailMax))).success).toBe(true);
    expect(ConnectCardView.safeParse(option("x".repeat(CONNECT_LIMITS.optionDetailMax + 1))).success).toBe(
      false,
    );
  });

  it("the reader view cannot carry an action hash, an audience, options or a request id", () => {
    expect(ConnectCardView.parse(reader)).toEqual(reader);
    for (const extra of [
      { actionHash: HASH },
      { audience: me },
      { options: [] },
      { requestId: REQUEST },
      { undo: { until: AT, undoHash: UNDO } },
      { label: "info@" },
    ]) {
      expect(ConnectCardView.safeParse({ ...reader, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("an asker view without a hash or a reader view claiming to be the asker is refused", () => {
    const { actionHash: _drop, ...noHash } = examples.sign_in;
    expect(ConnectCardView.safeParse(noHash).success).toBe(false);
    expect(ConnectCardView.safeParse({ ...reader, viewerIsAsker: true }).success).toBe(false);
    expect(ConnectCardView.safeParse({ ...examples.sign_in, actionHash: "XYZ" }).success).toBe(false);
  });

  it("the optional error and superseded links parse, with closed error codes", () => {
    expect(
      ConnectCardView.safeParse({
        ...examples.sign_in,
        state: "failed",
        error: { code: "vendor_cancel", retryable: true },
      }).success,
    ).toBe(true);
    expect(
      ConnectCardView.safeParse({
        ...examples.sign_in,
        state: "failed",
        error: { code: "boom", retryable: true },
      }).success,
    ).toBe(false);
    expect(
      ConnectCardView.safeParse({ ...examples.sign_in, state: "superseded", supersededBy: NEWER }).success,
    ).toBe(true);
  });

  it("the audience line holds at most 3 names and a people count or null", () => {
    expect(ConnectAudienceLine.parse(soporte)).toEqual(soporte);
    expect(ConnectAudienceLine.parse({ ...soporte, people: null })).toEqual({ ...soporte, people: null });
    expect(ConnectAudienceLine.safeParse({ ...soporte, names: ["a", "b", "c", "d"] }).success).toBe(false);
    expect(ConnectAudienceLine.safeParse({ ...soporte, more: -1 }).success).toBe(false);
    expect(ConnectAudienceLine.safeParse({ ...soporte, ids: [AGENT] }).success).toBe(false);
  });
});

describe("decision route bodies", () => {
  it("parse their smallest valid body and refuse unknown keys", () => {
    const cases = [
      [ConnectSignInBody, { actionHash: HASH }],
      [ConnectChooseBody, { actionHash: HASH, optionIds: [OPTION] }],
      [ConnectOptionsQuery, { q: "sop" }],
      [ConnectSecretBody, { actionHash: HASH, value: "hk_live_123" }],
      [ConnectConfirmBody, { actionHash: HASH }],
      [ConnectCancelBody, { actionHash: HASH }],
      [ConnectUndoBody, { undoHash: UNDO }],
      [ConnectAgainBody, { actionHash: HASH }],
    ] as const;
    for (const [schema, body] of cases) {
      expect(schema.parse(body)).toEqual(body);
      expect(schema.safeParse({ ...body, requestId: REQUEST }).success).toBe(false);
    }
  });

  it("refuse a malformed hash, an empty choice, duplicate options and an empty or oversized secret", () => {
    expect(ConnectSignInBody.safeParse({ actionHash: "a".repeat(63) }).success).toBe(false);
    expect(ConnectChooseBody.safeParse({ actionHash: HASH, optionIds: [] }).success).toBe(false);
    expect(ConnectChooseBody.safeParse({ actionHash: HASH, optionIds: [OPTION, OPTION] }).success).toBe(
      false,
    );
    expect(ConnectSecretBody.safeParse({ actionHash: HASH, value: "" }).success).toBe(false);
    expect(ConnectSecretBody.safeParse({ actionHash: HASH, value: "x".repeat(4097) }).success).toBe(false);
    expect(ConnectSecretBody.safeParse({ actionHash: HASH, value: "x".repeat(4096) }).success).toBe(true);
    expect(ConnectUndoBody.safeParse({ actionHash: HASH }).success).toBe(false);
    expect(ConnectOptionsQuery.safeParse({ q: "x".repeat(81) }).success).toBe(false);
    expect(ConnectOptionsQuery.parse({})).toEqual({ q: "" });
  });

  it("answers: sign-in gives the authorize address, choose a next card or a sign-in, options at most 8", () => {
    expect(ConnectSignInAnswer.parse({ authorizeUrl: "https://auth.example/authorize?x=1" })).toBeTruthy();
    expect(ConnectChooseAnswer.parse({ next: "card" })).toEqual({ next: "card" });
    expect(ConnectChooseAnswer.parse({ authorizeUrl: "https://auth.example/a" })).toBeTruthy();
    expect(ConnectChooseAnswer.safeParse({ next: "card", authorizeUrl: "x" }).success).toBe(false);
    const option = { id: OPTION, label: "Soporte", detail: "4 personas" };
    expect(ConnectOptionsAnswer.parse({ options: [option], total: 1 })).toEqual({
      options: [option],
      total: 1,
    });
    expect(ConnectOptionsAnswer.safeParse({ options: Array(9).fill(option), total: 9 }).success).toBe(false);
    expect(
      ConnectOptionsAnswer.safeParse({ options: [{ ...option, value: REQUEST }], total: 1 }).success,
    ).toBe(false);
  });
});

describe("where a service comes from (ADR-0182)", () => {
  it("is on the sign-in and key cards only, as one of four words", () => {
    for (const source of ["official", "composio", "company", "public_list"]) {
      expect(ConnectCardView.safeParse({ ...examples.sign_in, source }).success, source).toBe(true);
      expect(ConnectCardView.safeParse({ ...examples.secret, source }).success, source).toBe(true);
    }
    expect(ConnectCardView.safeParse({ ...examples.sign_in, source: "vendor" }).success).toBe(false);
    expect(ConnectCardView.safeParse({ ...examples.confirm, source: "official" }).success).toBe(false);
  });
});

describe("an unreviewed public-list service's sign-in and key cards (07.41-15 review)", () => {
  const unreviewed = { host: "acme.tpl.test", publisher: "io.github.fake" };

  it("carry the filled host and the verified namespace the person checks before signing in or pasting a key", () => {
    for (const view of [examples.sign_in, examples.secret]) {
      expect(ConnectCardView.safeParse({ ...view, unreviewed }).success, view.widget).toBe(true);
      expect(ConnectCardView.safeParse({ ...view, unreviewed: null }).success, view.widget).toBe(true);
      // A reviewed or catalog service has none (older rows too).
      expect(ConnectCardView.safeParse(view).success, view.widget).toBe(true);
    }
  });

  it("only the host and the namespace, each within its limits; never anything else", () => {
    const bad = [
      { ...unreviewed, url: "https://acme.tpl.test/mcp" },
      { ...unreviewed, host: "" },
      { ...unreviewed, host: "a".repeat(254) },
      { ...unreviewed, publisher: "" },
      { ...unreviewed, publisher: "p".repeat(201) },
      { host: unreviewed.host },
    ];
    for (const value of bad) {
      expect(
        ConnectCardView.safeParse({ ...examples.sign_in, unreviewed: value }).success,
        JSON.stringify(value),
      ).toBe(false);
    }
    // Never on another widget.
    expect(ConnectCardView.safeParse({ ...examples.confirm, unreviewed }).success).toBe(false);
  });

  it("07.41-18 review: a sign-in card may state that it opens the service to the whole company, nothing else", () => {
    expect(ConnectCardView.safeParse({ ...examples.sign_in, opensServer: "company" }).success).toBe(true);
    expect(ConnectCardView.safeParse({ ...examples.sign_in, opensServer: null }).success).toBe(true);
    expect(ConnectCardView.safeParse({ ...examples.sign_in, opensServer: "everyone" }).success).toBe(false);
    expect(ConnectCardView.safeParse({ ...examples.confirm, opensServer: "company" }).success).toBe(false);
  });
});

describe("the service's name on the sign-in line and the same-named team question (07.41-23 follow-up)", () => {
  const single = {
    ...examples.choiceTeams,
    options: [
      { id: OPTION, label: "Soporte", detail: "Operaciones" },
      { id: "cXV4MTIzNGZvb2JhcmJhego", label: "Soporte", detail: "Ventas" },
    ],
    selectedIds: [],
    multi: false,
    searchable: null,
    total: 2,
    commit: null,
  };

  it("a sign-in card and a sign-in commit may carry the sign-in line's name ('Outlook (Microsoft 365)'); older views have none", () => {
    for (const view of [examples.sign_in, examples.choiceTeams]) {
      expect(
        ConnectCardView.safeParse({ ...view, signInService: "Outlook (Microsoft 365)" }).success,
        view.widget,
      ).toBe(true);
      expect(ConnectCardView.safeParse({ ...view, signInService: null }).success, view.widget).toBe(true);
      expect(ConnectCardView.safeParse(view).success, view.widget).toBe(true);
      expect(ConnectCardView.safeParse({ ...view, signInService: "" }).success, view.widget).toBe(false);
      expect(
        ConnectCardView.safeParse({ ...view, signInService: "x".repeat(CONNECT_LIMITS.serviceMax + 1) })
          .success,
        view.widget,
      ).toBe(false);
    }
    // Only the cards whose tap is a sign-in.
    for (const view of [examples.secret, examples.confirm, examples.receipt]) {
      expect(ConnectCardView.safeParse({ ...view, signInService: "Outlook (Microsoft 365)" }).success).toBe(
        false,
      );
    }
  });

  it("a choice between same-named teams carries the shared name, plain text only", () => {
    expect(ConnectCardView.safeParse({ ...single, named: "Soporte" }).success).toBe(true);
    expect(ConnectCardView.safeParse({ ...single, named: null }).success).toBe(true);
    expect(ConnectCardView.safeParse(single).success).toBe(true);
    for (const bad of ["", "x".repeat(121), "Sop\norte", `Sop${String.fromCharCode(0x85)}orte`]) {
      expect(ConnectCardView.safeParse({ ...single, named: bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(ConnectCardView.safeParse({ ...examples.sign_in, named: "Soporte" }).success).toBe(false);
  });
});
