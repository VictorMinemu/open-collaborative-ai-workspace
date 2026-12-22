import { randomUUID } from "node:crypto";
import {
  CONNECT_COPY,
  ConnectCardView,
  ConnectState,
  ConnectWidget,
  FORMER_MEMBER_NAME,
  FORMER_TEAM_NAME,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type ConnectRequestRow, optionsFor } from "./connect-requests";
import { type ConnectNames, connectAudienceKey, emptyConnectNames, viewOf } from "./connect-view";

/**
 * 07.41-06 (D-03, D-05, R-04, R-07; T-07.41-06-01, -02, -05): one server-composed view per widget and state. The asker
 * gets the widget's full state; every other viewer gets the reader view (who is connecting what, where it stands) and
 * never a hash, an audience, a label or options. Audience lines carry names and counts, never ids.
 */

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const HASH = "a".repeat(64);
const UNDO_HASH = "b".repeat(64);
const ASKER = randomUUID();
const OTHER = randomUUID();
const SOPORTE = randomUUID();
const VENTAS = randomUUID();
const GONE_UNIT = randomUUID();
const ANA = randomUUID();
const LUIS = randomUUID();
const MARTA = randomUUID();
const PEPE = randomUUID();
const GONE_USER = randomUUID();
const NEWER = randomUUID();
const NEWER_CARD = randomUUID();
const BOT = randomUUID();

const later = (ms: number) => new Date(NOW + ms).toISOString();
const HOUR = 60 * 60 * 1000;

function row(over: Partial<ConnectRequestRow> = {}): ConnectRequestRow {
  return {
    id: randomUUID(),
    organizationId: randomUUID(),
    askerUserId: ASKER,
    agentId: randomUUID(),
    turnEventId: randomUUID(),
    conversationId: randomUUID(),
    threadRootId: null,
    cardMessageId: randomUUID(),
    intent: "connect",
    station: 6,
    widget: "sign_in",
    state: "idle",
    service: "Outlook",
    serverId: randomUUID(),
    candidate: null,
    label: null,
    audience: { kind: "owner" },
    wayIn: "direct",
    options: [],
    change: null,
    outcome: null,
    actionHash: HASH,
    undoHash: null,
    undoUntil: null,
    accountId: null,
    providerLabel: null,
    tainted: false,
    language: "en",
    resultCode: null,
    supersededBy: null,
    expiresAt: later(24 * HOUR),
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...over,
  };
}

const names: ConnectNames = {
  ...emptyConnectNames(),
  units: new Map([
    [SOPORTE, "Soporte"],
    [VENTAS, "Ventas"],
  ]),
  people: new Map([
    [ASKER, "Lucía Gil"],
    [ANA, "Ana"],
    [LUIS, "Luis"],
    [MARTA, "Marta"],
    [PEPE, "Pepe"],
  ]),
  bots: new Map([[BOT, "Finanzas"]]),
  counts: new Map([
    [connectAudienceKey({ kind: "company" }), 23],
    [connectAudienceKey({ kind: "units", unitIds: [SOPORTE] }), 4],
    [connectAudienceKey({ kind: "units", unitIds: [SOPORTE, VENTAS] }), 9],
    [connectAudienceKey({ kind: "units", unitIds: [VENTAS] }), 6],
    [connectAudienceKey({ kind: "units", unitIds: [SOPORTE, VENTAS, GONE_UNIT] }), 9],
    [connectAudienceKey({ kind: "people", userIds: [ANA, LUIS, MARTA, PEPE] }), 4],
    [connectAudienceKey({ kind: "people", userIds: [ANA, GONE_USER] }), 1],
  ]),
  cards: new Map([[NEWER, NEWER_CARD]]),
};

const choiceOptions = optionsFor([
  { label: "Just me", detail: null, value: "me" },
  { label: "Whole company", detail: null, value: "company" },
  ...Array.from({ length: 10 }, (_, i) => ({
    label: `Team ${i}`,
    detail: `${i + 1} people`,
    value: { unit: randomUUID() },
  })),
]);

/** A contract-valid row for each widget (its server-held detail filled in). */
function widgetRow(widget: ConnectWidget, state: ConnectState): ConnectRequestRow {
  switch (widget) {
    case "choice":
      return row({
        widget,
        state,
        options: choiceOptions,
        change: {
          kind: "choice",
          question: "which_team",
          multi: true,
          searchable: "teams",
          commit: "sign_in",
          selectedIds: [choiceOptions[11]?.id],
          total: 23,
        },
      });
    case "sign_in":
      return row({ widget, state, label: "soporte@", audience: { kind: "units", unitIds: [SOPORTE] } });
    case "secret":
      return row({
        widget,
        state,
        service: "Holded",
        wayIn: "key",
        candidate: { keyHint: "Holded → Settings → Developers" },
      });
    case "confirm":
      return row({
        widget,
        state,
        intent: "connections",
        label: "soporte@",
        expiresAt: later(30 * 60 * 1000),
        change: {
          kind: "grant",
          target: { kind: "units", unitIds: [VENTAS] },
          before: { kind: "units", unitIds: [SOPORTE] },
          after: { kind: "units", unitIds: [SOPORTE, VENTAS] },
        },
      });
    case "receipt":
      return row({
        widget,
        state,
        outcome: "connected",
        label: "soporte@",
        audience: { kind: "units", unitIds: [SOPORTE] },
        expiresAt: null,
        undoHash: UNDO_HASH,
        undoUntil: later(24 * HOUR),
      });
  }
}

describe("viewOf: every widget × state (D-03)", () => {
  for (const widget of ConnectWidget.options) {
    for (const state of ConnectState.options) {
      it(`${widget} · ${state}: a contract-valid asker view and a bare reader view`, () => {
        const r = widgetRow(widget, state);
        const mine = viewOf(r, ASKER, names, NOW);
        expect(mine, `${widget}:${state}`).not.toBeNull();
        const parsed = ConnectCardView.parse(mine);
        expect(parsed).toMatchObject({
          viewerIsAsker: true,
          widget,
          state,
          requestId: r.id,
          actionHash: HASH,
        });

        const theirs = viewOf(r, OTHER, names, NOW);
        expect(ConnectCardView.parse(theirs)).toEqual({
          viewerIsAsker: false,
          widget,
          state,
          askerName: "Lucía Gil",
          service: r.service,
        });
        const text = JSON.stringify(theirs);
        for (const leak of [HASH, UNDO_HASH, r.id, "soporte@", "Soporte", SOPORTE, "options", "audience"])
          expect(text).not.toContain(leak);
      });
    }
  }

  it("a row without its hash, a receipt without an outcome or a confirm without its change has no asker view", () => {
    expect(viewOf(row({ actionHash: null }), ASKER, names, NOW)).toBeNull();
    expect(viewOf(row({ widget: "receipt", state: "done", outcome: null }), ASKER, names, NOW)).toBeNull();
    expect(viewOf(row({ widget: "confirm", label: "x@", change: null }), ASKER, names, NOW)).toBeNull();
    expect(
      viewOf(
        row({ widget: "confirm", label: null, change: widgetRow("confirm", "idle").change }),
        ASKER,
        names,
        NOW,
      ),
    ).toBeNull();
    expect(
      viewOf(row({ widget: "choice", change: null, options: choiceOptions }), ASKER, names, NOW),
    ).toBeNull();
  });

  it("an idle or pending card past its expiry reads expired, for the asker and every reader", () => {
    const r = row({ expiresAt: later(-1) });
    expect(viewOf(r, ASKER, names, NOW)).toMatchObject({ state: "expired" });
    expect(viewOf(r, OTHER, names, NOW)).toMatchObject({ state: "expired" });
    expect(viewOf(row({ state: "pending", expiresAt: later(-1) }), ASKER, names, NOW)).toMatchObject({
      state: "expired",
    });
    expect(viewOf(row({ state: "failed", expiresAt: later(-1) }), ASKER, names, NOW)).toMatchObject({
      state: "failed",
    });
  });

  it("a gone asker reads Former member to other readers", () => {
    const r = row({ askerUserId: GONE_USER });
    expect(viewOf(r, OTHER, names, NOW)).toMatchObject({ askerName: FORMER_MEMBER_NAME });
  });
});

describe("choice (W1)", () => {
  it("at most 8 options, selected pinned first, the total, multi, searchable and the commit", () => {
    const r = widgetRow("choice", "idle");
    const v = viewOf(r, ASKER, names, NOW);
    if (v?.viewerIsAsker !== true || v.widget !== "choice") throw new Error("not a choice view");
    expect(v.options).toHaveLength(8);
    expect(v.options[0]).toEqual({ id: choiceOptions[11]?.id, label: "Team 9", detail: "10 people" });
    expect(v.options.slice(1).map((o) => o.label)).toEqual([
      "Just me",
      "Whole company",
      "Team 0",
      "Team 1",
      "Team 2",
      "Team 3",
      "Team 4",
    ]);
    for (const o of v.options) expect(Object.keys(o).sort()).toEqual(["detail", "id", "label"]);
    expect(JSON.stringify(v)).not.toContain('"value"');
    expect(v).toMatchObject({
      question: "which_team",
      selectedIds: [choiceOptions[11]?.id],
      multi: true,
      searchable: "teams",
      total: 23,
      commit: "sign_in",
    });
  });

  it("a single choice has no commit; total defaults to the stored options; unknown selections are dropped", () => {
    const opts = choiceOptions.slice(0, 4);
    const v = viewOf(
      row({
        widget: "choice",
        options: opts,
        change: {
          kind: "choice",
          question: "who_for",
          multi: false,
          searchable: null,
          commit: null,
          selectedIds: ["AAAAAAAAAAAAAAAAAAAAAA"],
        },
      }),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ commit: null, multi: false, searchable: null, total: 4, selectedIds: [] });
  });
});

describe("secret (W3)", () => {
  it("names the field and the directory hint; never a value", () => {
    const v = viewOf(widgetRow("secret", "idle"), ASKER, names, NOW);
    expect(v).toMatchObject({
      widget: "secret",
      fieldLabel: "service_key",
      hint: "Holded → Settings → Developers",
      audience: { kind: "me", names: [], more: 0, people: null },
      actionHash: HASH,
    });
    expect(Object.keys(v ?? {})).not.toContain("value");
    expect(viewOf(row({ widget: "secret", candidate: null }), ASKER, names, NOW)).toMatchObject({
      hint: null,
    });
  });

  it("a key card for named people that opens the service to everyone says so, like the sign-in card (07.41-21 review)", () => {
    const people = { kind: "people", userIds: [LUIS] } as const;
    const opens = viewOf(
      row({
        widget: "secret",
        audience: people,
        change: { kind: "server_audience", to: { kind: "everyone" } },
      }),
      ASKER,
      names,
      NOW,
    );
    expect(opens).toMatchObject({ widget: "secret", opensServer: "company" });
    const covered = viewOf(row({ widget: "secret", audience: people, change: null }), ASKER, names, NOW);
    expect(covered).toMatchObject({ widget: "secret", opensServer: null });
    expect(viewOf(widgetRow("secret", "idle"), ASKER, names, NOW)).toMatchObject({ opensServer: null });
  });

  it("a failed key check carries its closed error, retryable", () => {
    const v = viewOf(
      row({ widget: "secret", state: "failed", resultCode: "key_rejected" }),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ error: { code: "key_rejected", retryable: true } });
    expect(viewOf(row({ state: "failed", resultCode: "not_allowed" }), ASKER, names, NOW)).toMatchObject({
      error: { code: "not_allowed", retryable: false },
    });
    // A code outside the closed list is never shown.
    expect(viewOf(row({ state: "failed", resultCode: "weird" }), ASKER, names, NOW)).toMatchObject({
      error: null,
    });
  });
});

describe("confirm (W4)", () => {
  it("the change, its target and the before and after lines with names and counts", () => {
    const v = viewOf(widgetRow("confirm", "idle"), ASKER, names, NOW);
    expect(v).toMatchObject({
      widget: "confirm",
      change: "grant",
      label: "soporte@",
      target: { kind: "teams", names: ["Ventas"], more: 0, people: 6 },
      before: { kind: "teams", names: ["Soporte"], more: 0, people: 4 },
      after: { kind: "teams", names: ["Soporte", "Ventas"], more: 0, people: 9 },
      expiresAt: later(30 * 60 * 1000),
    });
  });

  it("a disconnect has no after line", () => {
    const v = viewOf(
      row({
        widget: "confirm",
        label: "soporte@",
        change: {
          kind: "disconnect",
          target: { kind: "units", unitIds: [SOPORTE] },
          before: { kind: "units", unitIds: [SOPORTE] },
          after: null,
        },
      }),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ change: "disconnect", after: null });
  });
});

describe("confirm (W4): every target kind carries what the card needs to name it truthfully (CWE-451)", () => {
  const confirmOf = (change: Record<string, unknown>, viewNames: ConnectNames = names) => {
    const v = viewOf(row({ widget: "confirm", label: "soporte@", change }), ASKER, viewNames, NOW);
    if (v?.viewerIsAsker !== true || v.widget !== "confirm") throw new Error("not a confirm view");
    return v;
  };

  it("a company grant: the company kind with the server's people count, never names", () => {
    const v = confirmOf({
      kind: "grant",
      target: { kind: "company" },
      before: { kind: "units", unitIds: [SOPORTE] },
      after: { kind: "company" },
    });
    expect(v.target).toEqual({ kind: "company", names: [], more: 0, people: 23 });
  });

  it("a grant to me names the asker as a person (planConnectionsChange), counted by the server or not at all", () => {
    const change = {
      kind: "grant",
      target: { kind: "people", userIds: [ASKER] },
      before: { kind: "people", userIds: [ANA] },
      after: { kind: "people", userIds: [ANA, ASKER] },
    };
    expect(confirmOf(change).target).toEqual({ kind: "people", names: ["Lucía Gil"], more: 0, people: null });
    const counted: ConnectNames = {
      ...names,
      counts: new Map([...names.counts, [connectAudienceKey({ kind: "people", userIds: [ASKER] }), 1]]),
    };
    expect(confirmOf(change, counted).target).toEqual({
      kind: "people",
      names: ["Lucía Gil"],
      more: 0,
      people: 1,
    });
  });

  it("a disconnect of the asker's own account is the me kind; of a bot's, the bot's name and no count", () => {
    const own = { kind: "owner" };
    expect(confirmOf({ kind: "disconnect", target: own, before: own, after: null }).target).toEqual({
      kind: "me",
      names: [],
      more: 0,
      people: null,
    });
    const bot = { kind: "bot", agentId: BOT };
    expect(confirmOf({ kind: "disconnect", target: bot, before: bot, after: null }).target).toEqual({
      kind: "bot",
      names: ["Finanzas"],
      more: 0,
      people: null,
    });
  });
});

describe("receipt (W5)", () => {
  it("the outcome, the audience and Undo while its window is open", () => {
    const v = viewOf(widgetRow("receipt", "done"), ASKER, names, NOW);
    expect(v).toMatchObject({
      widget: "receipt",
      outcome: "connected",
      label: "soporte@",
      audience: { kind: "teams", names: ["Soporte"], people: 4 },
      providerLabel: null,
      undo: { until: later(24 * HOUR), undoHash: UNDO_HASH },
      connectAgain: false,
      expiresAt: null,
    });
  });

  it("no Undo once the window passed", () => {
    const v = viewOf(row({ ...widgetRow("receipt", "done"), undoUntil: later(-1) }), ASKER, names, NOW);
    expect(v).toMatchObject({ undo: null });
  });

  it("the provider's account name only when it differs from the requested label (Pitfall 8)", () => {
    const base = widgetRow("receipt", "done");
    expect(viewOf({ ...base, providerLabel: "ventas@" }, ASKER, names, NOW)).toMatchObject({
      providerLabel: "ventas@",
    });
    expect(viewOf({ ...base, providerLabel: "Soporte@" }, ASKER, names, NOW)).toMatchObject({
      providerLabel: null,
    });
    expect(viewOf({ ...base, label: null, providerLabel: "x@" }, ASKER, names, NOW)).toMatchObject({
      providerLabel: null,
    });
  });

  it("a disconnect offers Connect again and never Undo (R-04); an undone connect offers Connect again", () => {
    const base = widgetRow("receipt", "done");
    expect(viewOf({ ...base, outcome: "disconnected" }, ASKER, names, NOW)).toMatchObject({
      connectAgain: true,
      undo: null,
    });
    expect(viewOf({ ...base, outcome: "undone" }, ASKER, names, NOW)).toMatchObject({
      connectAgain: true,
      undo: null,
    });
    expect(viewOf({ ...base, intent: "connections", outcome: "undone" }, ASKER, names, NOW)).toMatchObject({
      connectAgain: false,
    });
    expect(viewOf({ ...base, outcome: "asked_admin" }, ASKER, names, NOW)).toMatchObject({
      audience: null,
      undo: null,
      connectAgain: false,
    });
  });

  it("a grant or revoke receipt names who was added or removed (the change's target), never the whole audience after", () => {
    const after = { kind: "units" as const, unitIds: [SOPORTE, VENTAS] };
    const granted = row({
      ...widgetRow("receipt", "done"),
      intent: "connections",
      outcome: "granted",
      audience: after,
      change: {
        kind: "grant",
        target: { kind: "units", unitIds: [VENTAS] },
        before: { kind: "units", unitIds: [SOPORTE] },
        after,
      },
    });
    expect(viewOf(granted, ASKER, names, NOW)).toMatchObject({
      outcome: "granted",
      audience: { kind: "teams", names: ["Ventas"] },
    });
    const revoked = row({
      ...granted,
      outcome: "revoked",
      audience: { kind: "units", unitIds: [SOPORTE] },
      change: {
        kind: "revoke",
        target: { kind: "units", unitIds: [VENTAS] },
        before: after,
        after: { kind: "units", unitIds: [SOPORTE] },
      },
    });
    expect(viewOf(revoked, ASKER, names, NOW)).toMatchObject({
      outcome: "revoked",
      audience: { kind: "teams", names: ["Ventas"] },
    });
    // An undone change reads who uses it now (the stored audience), as before.
    expect(viewOf({ ...revoked, outcome: "undone" }, ASKER, names, NOW)).toMatchObject({
      audience: { kind: "teams", names: ["Soporte"] },
    });
  });

  it("an Undo refused for good (changed_since) shows the asker the not-allowed line, without Undo; never a reader", () => {
    // 07.41-16 dropUndo: the receipt stays done, without its Undo hash or window, and records not_allowed.
    const refused = row({
      ...widgetRow("receipt", "done"),
      outcome: "granted",
      undoHash: null,
      undoUntil: null,
      resultCode: "not_allowed",
    });
    expect(viewOf(refused, ASKER, names, NOW)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "granted",
      undo: null,
      error: { code: "not_allowed", retryable: false },
    });
    const reader = viewOf(refused, OTHER, names, NOW);
    expect(reader).toMatchObject({ viewerIsAsker: false, widget: "receipt", state: "done" });
    expect(Object.keys(reader ?? {})).not.toContain("error");
    // A plain receipt reads no error; a done receipt never shows a code it cannot carry (only not_allowed).
    expect(viewOf(widgetRow("receipt", "done"), ASKER, names, NOW)).toMatchObject({ error: null });
    expect(
      viewOf({ ...widgetRow("receipt", "done"), resultCode: "vendor_cancel" }, ASKER, names, NOW),
    ).toMatchObject({ error: null });
    expect(viewOf({ ...widgetRow("receipt", "done"), resultCode: "weird" }, ASKER, names, NOW)).toMatchObject(
      {
        error: null,
      },
    );
  });

  it("a superseded card points at the newer card, when the asker can see it", () => {
    expect(viewOf(row({ state: "superseded", supersededBy: NEWER }), ASKER, names, NOW)).toMatchObject({
      supersededBy: NEWER_CARD,
    });
    expect(viewOf(row({ state: "superseded", supersededBy: randomUUID() }), ASKER, names, NOW)).toMatchObject(
      { supersededBy: null },
    );
  });
});

describe("audience lines (R-04; T-07.41-06-02)", () => {
  const line = (audience: unknown, language: "en" | "es" = "en") => {
    const v = viewOf(row({ audience: audience as Record<string, unknown>, language }), ASKER, names, NOW);
    if (v?.viewerIsAsker !== true || v.widget !== "sign_in") throw new Error("not a sign-in view");
    return v.audience;
  };

  it("owner, company with the people count, one team, several teams, people", () => {
    expect(line({ kind: "owner" })).toEqual({ kind: "me", names: [], more: 0, people: null });
    expect(line(null)).toEqual({ kind: "me", names: [], more: 0, people: null });
    expect(line({ kind: "company" })).toEqual({ kind: "company", names: [], more: 0, people: 23 });
    expect(line({ kind: "units", unitIds: [SOPORTE] })).toEqual({
      kind: "teams",
      names: ["Soporte"],
      more: 0,
      people: 4,
    });
    expect(line({ kind: "units", unitIds: [VENTAS, SOPORTE] })).toEqual({
      kind: "teams",
      names: ["Soporte", "Ventas"],
      more: 0,
      people: 9,
    });
    expect(line({ kind: "people", userIds: [PEPE, MARTA, LUIS, ANA] })).toEqual({
      kind: "people",
      names: ["Ana", "Luis"],
      more: 2,
      people: 4,
    });
    expect(line({ kind: "bot", agentId: BOT })).toEqual({
      kind: "bot",
      names: ["Finanzas"],
      more: 0,
      people: null,
    });
  });

  it("a gone team reads Former team and a gone member Former member, in the card's language", () => {
    expect(line({ kind: "units", unitIds: [GONE_UNIT, SOPORTE, VENTAS] })).toEqual({
      kind: "teams",
      names: ["Soporte", "Ventas", FORMER_TEAM_NAME],
      more: 0,
      people: 9,
    });
    expect(line({ kind: "people", userIds: [GONE_USER, ANA] })).toEqual({
      kind: "people",
      names: ["Ana", FORMER_MEMBER_NAME],
      more: 0,
      people: 1,
    });
    expect(line({ kind: "people", userIds: [GONE_USER, ANA] }, "es")).toMatchObject({
      names: ["Ana", CONNECT_COPY.es.former_member],
    });
  });

  it("never an id", () => {
    const text = JSON.stringify(line({ kind: "units", unitIds: [GONE_UNIT, SOPORTE, VENTAS] }));
    for (const id of [GONE_UNIT, SOPORTE, VENTAS]) expect(text).not.toContain(id);
  });
});

describe("the 07.41 copy table (D-05, R-07)", () => {
  it("holds the rows the widgets and the model read, in both languages", () => {
    expect(CONNECT_COPY.en.registry_off_ask_admin).toBe(
      "Your company asks an admin to add new services. Shall I ask one?",
    );
    expect(CONNECT_COPY.es.registry_off_ask_admin).toBe(
      "Tu empresa pide que un administrador añada servicios nuevos. ¿Se lo pido?",
    );
    expect(CONNECT_COPY.en.former_team).toBe(FORMER_TEAM_NAME);
    expect(CONNECT_COPY.en.former_member).toBe(FORMER_MEMBER_NAME);
    for (const key of [
      "which_people",
      "which_service",
      "which_workspace",
      "which_named",
      "cta_n_teams",
      "cta_n_people",
      "secret_lead",
      "secret_lead_hint",
      "former_team",
      "former_member",
      "former_bot",
      "registry_off_ask_admin",
      "model_advanced_not_yet",
      "model_has_api_not_yet",
      "model_needs_workspace",
    ] as const) {
      for (const lang of ["en", "es"] as const) {
        expect(CONNECT_COPY[lang][key], `${lang}.${key}`).toBeTruthy();
        expect(hasForbiddenConnectWord(CONNECT_COPY[lang][key]), `${lang}.${key}`).toBe(false);
      }
    }
    expect(CONNECT_COPY.es.secret_lead_hint).toBe("Pega tu clave de {service} ({hint}).");
    expect(CONNECT_COPY.en.secret_lead_hint).toBe("Paste your {service} key ({hint}).");
  });

  it("every choice question has its sentence", () => {
    for (const lang of ["en", "es"] as const) {
      for (const q of [
        "who_for",
        "which_team",
        "which_people",
        "which_mailbox",
        "which_account",
        "which_service",
        "which_workspace",
        "over_reach",
        "nothing_selectable",
      ] as const) {
        expect(CONNECT_COPY[lang][q], `${lang}.${q}`).toBeTruthy();
      }
    }
  });
});
