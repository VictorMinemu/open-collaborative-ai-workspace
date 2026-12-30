import { randomUUID } from "node:crypto";
import {
  CONNECT_COPY,
  CONNECTOR_DIRECTORY,
  ConnectCardView,
  ConnectState,
  ConnectWidget,
  connectText,
  FORMER_MEMBER_NAME,
  FORMER_TEAM_NAME,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type ConnectRequestRow, optionsFor } from "./connect-requests";
import {
  type ConnectBoundServer,
  type ConnectNames,
  connectAudienceKey,
  connectCardFields,
  connectCardHeaderOf,
  connectServiceName,
  connectStatusLabelOf,
  emptyConnectNames,
  viewOf,
} from "./connect-view";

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
    case "waiting_admin":
    case "turn_on":
      return row({ widget, state, wayIn: "advanced" });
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
    // Waiting and activation views require live, viewer-specific permissions.
    if (widget === "waiting_admin" || widget === "turn_on") {
      it(`${widget} with no live audience never exposes owner details`, () => {
        expect(viewOf(widgetRow(widget, "idle"), ASKER, names, NOW)).toBeNull();
      });
      continue;
    }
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
          // 07.41 review ME-06: what kind of change it is and how it ended, coarse (never a label or an audience).
          ...(widget === "confirm" ? { change: "grant" } : {}),
          ...(widget === "receipt" && state === "done" ? { outcome: "connected" } : {}),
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

describe("07.41 review ME-06: readers see how a card ended and what kind of change it is", () => {
  it("a reader of a disconnect receipt reads disconnected; of a confirm, its change; never a label or an audience", () => {
    const disconnect = {
      ...widgetRow("receipt", "done"),
      intent: "connections" as const,
      outcome: "disconnected" as const,
      change: { ...widgetRow("confirm", "idle").change, kind: "disconnect", after: null },
    };
    expect(viewOf(disconnect, OTHER, names, NOW)).toEqual({
      viewerIsAsker: false,
      widget: "receipt",
      state: "done",
      askerName: "Lucía Gil",
      service: "Outlook",
      outcome: "disconnected",
      change: "disconnect",
    });
    expect(
      viewOf({ ...widgetRow("receipt", "done"), outcome: "asked_admin" }, OTHER, names, NOW),
    ).toMatchObject({
      outcome: "asked_admin",
    });
    // An open card has no outcome yet.
    expect(viewOf(widgetRow("sign_in", "pending"), OTHER, names, NOW)).not.toHaveProperty("outcome");
  });

  it("the card's own field carries the same coarse words, so a reader who cannot read the request gets them", () => {
    const r = {
      ...widgetRow("receipt", "done"),
      outcome: "granted" as const,
      change: widgetRow("confirm", "idle").change,
    };
    const header = connectCardHeaderOf(connectCardFields(r));
    expect(header).toMatchObject({ outcome: "granted", change: "grant" });
    expect(JSON.stringify(header)).not.toMatch(/soporte@|Soporte|audience|label/u);
  });

  it("the stored pill of an asked-admin receipt waits for an admin, and fits the card's pill in both languages", () => {
    const asked = { ...widgetRow("receipt", "done"), outcome: "asked_admin" as const };
    expect(connectStatusLabelOf(asked)).toBe(CONNECT_COPY.en.pill_asked_admin);
    expect(connectStatusLabelOf({ ...asked, language: "es" })).toBe(CONNECT_COPY.es.pill_asked_admin);
    expect(CONNECT_COPY.es.pill_asked_admin.length).toBeLessThanOrEqual(24);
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
  it("names the asker's own account by its address when nobody named it (ADR-0166)", () => {
    const accountId = randomUUID();
    const r = { ...widgetRow("receipt", "done"), label: null, accountId };
    const known = { ...names, accounts: new Map([[accountId, "studio@outlook.test"]]) };
    expect(viewOf(r, ASKER, known, NOW)).toMatchObject({ label: "studio@outlook.test", providerLabel: null });
    expect(viewOf({ ...r, label: "Estudio" }, ASKER, known, NOW)).toMatchObject({ label: "Estudio" });
    expect(JSON.stringify(viewOf(r, OTHER, known, NOW))).not.toContain("studio@");
  });

  it("distinguishes a stored account from a failed tool inventory for the asker only", () => {
    const r = { ...widgetRow("receipt", "done"), serverId: randomUUID() };
    const failed = {
      ...names,
      servers: new Map([[r.serverId, { name: "Plaud", url: null, toolsUnavailable: true }]]),
    };
    expect(viewOf(r, ASKER, failed, NOW)).toMatchObject({
      outcome: "connected",
      toolsUnavailable: true,
      undo: { undoHash: UNDO_HASH },
    });
    expect(viewOf(r, OTHER, failed, NOW)).not.toHaveProperty("toolsUnavailable");
    expect(viewOf(r, ASKER, names, NOW)).not.toHaveProperty("toolsUnavailable");
  });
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
        "keeps_own_use",
        "which_bot",
      ] as const) {
        expect(CONNECT_COPY[lang][q], `${lang}.${q}`).toBeTruthy();
      }
    }
  });

  it("07.41-25: a bot's card states ADR-0062's exception, and the model hears a bot not found, in both languages", () => {
    expect(connectText("en", "audience_bot", { name: "Soporte" })).toBe(
      "Only the Soporte bot will use this account, whoever asks it.",
    );
    expect(connectText("es", "audience_bot", { name: "Soporte" })).toBe(
      "Solo el bot Soporte usará esta cuenta, la pida quien la pida.",
    );
    expect(connectText("en", "model_bot_not_found", { name: "Atlas" })).toBe(
      "I couldn't find a bot called Atlas.",
    );
    expect(connectText("es", "model_bot_not_found", { name: "Atlas" })).toBe(
      "No encontré ningún bot llamado Atlas.",
    );
    for (const lang of ["en", "es"] as const)
      for (const key of ["audience_bot", "which_bot", "model_bot_not_found"] as const)
        expect(hasForbiddenConnectWord(CONNECT_COPY[lang][key]), `${lang}.${key}`).toBe(false);
  });
});

/**
 * 07.41-25 (gap A): a sign-in or key card for one bot's fixed account names the bot (by its stable id, never a word the
 * model sent), so the card can state that only that bot uses the account, whoever asks it; a bot gone since reads as a
 * former bot. The bot's id never reaches a reader.
 */
describe("a card for one bot (07.41-25)", () => {
  const bot = { kind: "bot", agentId: BOT } as const;
  it("the sign-in and key cards carry the bot's line; a reader sees neither the bot nor its id", () => {
    const signIn = viewOf(row({ widget: "sign_in", audience: bot }), ASKER, names, NOW);
    expect(signIn).toMatchObject({
      widget: "sign_in",
      audience: { kind: "bot", names: ["Finanzas"], more: 0, people: null },
    });
    const secret = viewOf(row({ widget: "secret", audience: bot }), ASKER, names, NOW);
    expect(secret).toMatchObject({ widget: "secret", audience: { kind: "bot", names: ["Finanzas"] } });
    const theirs = JSON.stringify(viewOf(row({ widget: "sign_in", audience: bot }), OTHER, names, NOW));
    for (const leak of [BOT, "Finanzas"]) expect(theirs).not.toContain(leak);
  });

  it("a bot deleted since reads as a former bot, never its id", () => {
    const gone = { kind: "bot", agentId: randomUUID() } as const;
    const v = viewOf(row({ widget: "sign_in", audience: gone }), ASKER, names, NOW);
    expect(v).toMatchObject({ audience: { kind: "bot", names: [connectText("en", "former_bot")] } });
    expect(JSON.stringify(v)).not.toContain(gone.agentId);
  });

  it("which bot: the choice card asks it, with the bots' names and usernames as options", () => {
    const options = optionsFor([
      { label: "Soporte", detail: "@soporte", value: { kind: "name", word: "Soporte", id: randomUUID() } },
      { label: "Soporte", detail: "@soporte-2", value: { kind: "name", word: "Soporte", id: randomUUID() } },
    ]);
    const v = viewOf(
      row({
        widget: "choice",
        audience: null,
        options,
        change: {
          kind: "choice",
          question: "which_bot",
          multi: false,
          searchable: null,
          commit: null,
          selectedIds: [],
          total: 2,
        },
      }),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ widget: "choice", question: "which_bot", total: 2 });
    expect(JSON.stringify(v)).toContain("@soporte-2");
  });
});

/**
 * 07.41-23 follow-up: one name for the service across every card of one request, whichever way it went. When the
 * person's word is a known alias of a reviewed directory entry ("Outlook" for Microsoft 365) and the server is that
 * entry, every line says the person's word; only the sign-in line adds the provider, once ("Outlook (Microsoft 365)").
 * The name is the server's choice (the directory's own vocabulary), never a word the model made up.
 */
describe("the service's name: the person's word, the provider on the sign-in line only", () => {
  // The real directory server (the entry's own address, a different spelling of it), a same-named server elsewhere
  // (a public-list or member install), and the company's own server called "Outlook".
  const MS = randomUUID();
  const LOOKALIKE = randomUUID();
  const CUSTOM = randomUUID();
  const RENAMED = randomUUID();
  const entryUrl = CONNECTOR_DIRECTORY.find((e) => e.id === "microsoft-365-mcp")?.url ?? "";
  const msNames: ConnectNames = {
    ...names,
    servers: new Map([
      [MS, { name: "Microsoft 365", url: entryUrl.replace("https://", "HTTPS://") }],
      [LOOKALIKE, { name: "Microsoft 365", url: "https://m365.lookalike.test/mcp" }],
      [CUSTOM, { name: "Outlook", url: "https://outlook.acme.test/mcp" }],
      [RENAMED, { name: "Correo", url: entryUrl }],
    ]),
  };
  const teamSoporte = { kind: "units", unitIds: [SOPORTE] } as const;
  const teamOptions = optionsFor([
    { label: "Soporte", detail: "4 people", value: { unit: SOPORTE } },
    { label: "Ventas", detail: "6 people", value: { unit: VENTAS } },
  ]);

  it("connectServiceName keeps the person's word only when it is an exact alias of the server's directory entry", () => {
    expect(connectServiceName("Outlook", "Microsoft 365")).toBe("Outlook");
    expect(connectServiceName("outlook", "microsoft 365")).toBe("outlook");
    expect(connectServiceName("Teams", "Microsoft 365")).toBe("Teams");
    // The entry's own name, a server that is not the entry, words that are not one alias: the server's name.
    expect(connectServiceName("Microsoft 365", "Microsoft 365")).toBe("Microsoft 365");
    expect(connectServiceName("Outlook", "Acme Mail")).toBe("Acme Mail");
    expect(connectServiceName("Outlook de soporte", "Microsoft 365")).toBe("Microsoft 365");
    expect(connectServiceName("Notion", "Notion")).toBe("Notion");
    expect(connectServiceName("Notion", "Microsoft 365")).toBe("Microsoft 365");
  });

  it("flow B (straight to sign-in) and a question first read the same on every card", () => {
    // Flow B: the sign-in card posted at once, bound to the company's Microsoft 365.
    const b = viewOf(
      row({ service: connectServiceName("Outlook", "Microsoft 365"), serverId: MS, audience: teamSoporte }),
      ASKER,
      msNames,
      NOW,
    );
    // Flow C: "Who is it for?" → "A team" → the checklist whose commit is the sign-in (no server bound yet) …
    const c = viewOf(
      row({
        widget: "choice",
        service: "Outlook",
        serverId: null,
        audience: null,
        options: teamOptions,
        change: {
          kind: "choice",
          question: "which_team",
          multi: true,
          searchable: "teams",
          commit: "sign_in",
          selectedIds: [],
          total: 2,
        },
      }),
      ASKER,
      msNames,
      NOW,
    );
    // … and a question first that then became the sign-in card (flow D's "Just for me", or two teams named Soporte).
    const afterQuestion = viewOf(
      row({ service: "Outlook", serverId: MS, audience: teamSoporte }),
      ASKER,
      msNames,
      NOW,
    );
    for (const v of [b, afterQuestion]) {
      expect(v).toMatchObject({
        viewerIsAsker: true,
        service: "Outlook",
        signInService: "Outlook (Microsoft 365)",
      });
    }
    // No server is bound to flow C's checklist yet: its commit says the person's word, never a guessed provider.
    expect(c).toMatchObject({ viewerIsAsker: true, widget: "choice", service: "Outlook" });
    expect(c?.viewerIsAsker && c.widget === "choice" ? (c.signInService ?? null) : "no view").toBeNull();
    // The receipt of either flow: the person's word, no provider.
    for (const serverId of [MS, null]) {
      const done = viewOf(
        row({
          widget: "receipt",
          state: "done",
          service: "Outlook",
          serverId,
          outcome: "connected",
          audience: { kind: "owner" },
        }),
        ASKER,
        msNames,
        NOW,
      );
      expect(done).toMatchObject({ widget: "receipt", service: "Outlook" });
      expect(JSON.stringify(done)).not.toContain("Microsoft 365");
    }
    // Other readers read the person's word too (the card's own field).
    expect(viewOf(row({ service: "Outlook", serverId: MS }), OTHER, msNames, NOW)).toMatchObject({
      viewerIsAsker: false,
      service: "Outlook",
    });
  });

  it("the provider is added in the card's language, and only where the sign-in host is that entry", () => {
    expect(
      viewOf(row({ service: "Outlook", serverId: MS, language: "es" }), ASKER, msNames, NOW),
    ).toMatchObject({
      service: "Outlook",
      signInService: "Outlook (Microsoft 365)",
    });
    // The company's own server named "Outlook", an unknown server, the entry's own name, any other service: none.
    for (const r of [
      row({ service: "Outlook", serverId: CUSTOM }),
      row({ service: "Outlook", serverId: LOOKALIKE }),
      row({ service: "Outlook", serverId: randomUUID() }),
      row({ service: "Microsoft 365", serverId: MS }),
      row({ service: "Notion", serverId: null }),
    ]) {
      const v = viewOf(r, ASKER, msNames, NOW);
      expect(v?.viewerIsAsker && v.widget === "sign_in" ? (v.signInService ?? null) : "no view").toBeNull();
    }
    // A single choice is never a sign-in: no sign-in name.
    const who = viewOf(
      row({
        widget: "choice",
        service: "Outlook",
        serverId: null,
        audience: null,
        options: choiceOptions.slice(0, 2),
        change: {
          kind: "choice",
          question: "who_for",
          multi: false,
          searchable: null,
          commit: null,
          selectedIds: [],
        },
      }),
      ASKER,
      msNames,
      NOW,
    );
    expect(who).toMatchObject({ widget: "choice", service: "Outlook" });
    expect(
      who?.viewerIsAsker && who.widget === "choice" ? (who.signInService ?? null) : "no view",
    ).toBeNull();
  });
});

describe("same-named teams: “Which Soporte?” (07.41-23 follow-up, UI-SPEC flow B +1)", () => {
  const choice = (labels: Array<[string, string]>, over: Record<string, unknown> = {}) =>
    row({
      widget: "choice",
      audience: null,
      options: optionsFor(
        labels.map(([label, detail]) => ({ label, detail, value: { unit: randomUUID() } })),
      ),
      change: {
        kind: "choice",
        question: "which_team",
        multi: false,
        searchable: null,
        commit: null,
        selectedIds: [],
        ...over,
      },
    });

  it("a single choice between teams that share one name carries that name", () => {
    const v = viewOf(
      choice([
        ["Soporte", "Operaciones"],
        ["Soporte", "Ventas"],
      ]),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ widget: "choice", question: "which_team", named: "Soporte" });
  });

  it("names compare like names elsewhere (case and width), and the first option's spelling is shown", () => {
    const v = viewOf(
      choice([
        ["Soporte", "Operaciones"],
        ["SOPORTE", "Ventas"],
      ]),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ named: "Soporte" });
  });

  it("different names, one option, a checklist, people or another question: no shared name", () => {
    const none = [
      choice([
        ["Soporte", "Operaciones"],
        ["Ventas", "Comercial"],
      ]),
      choice([["Soporte", "Operaciones"]]),
      choice(
        [
          ["Soporte", "Operaciones"],
          ["Soporte", "Ventas"],
        ],
        { multi: true, searchable: "teams", commit: "sign_in" },
      ),
      choice(
        [
          ["Ana", "Soporte"],
          ["Ana", "Ventas"],
        ],
        { question: "which_people" },
      ),
      choice(
        [
          ["Soporte", "Operaciones"],
          ["Soporte", "Ventas"],
        ],
        { question: "which_service" },
      ),
    ];
    for (const r of none) {
      const v = viewOf(r, ASKER, names, NOW);
      expect(v?.viewerIsAsker && v.widget === "choice" ? (v.named ?? null) : "no view").toBeNull();
    }
  });

  it("a name with a control character is never shown as the question (the card asks Which team? instead)", () => {
    const odd = `Sop${String.fromCharCode(0x85)}orte`;
    const v = viewOf(
      choice([
        [odd, "Operaciones"],
        [odd, "Ventas"],
      ]),
      ASKER,
      names,
      NOW,
    );
    expect(v).toMatchObject({ widget: "choice", question: "which_team" });
    expect(v?.viewerIsAsker && v.widget === "choice" ? (v.named ?? null) : "no view").toBeNull();
  });
});

describe("the sign-in line's provider comes only from the bound server's address (security review)", () => {
  const MS = randomUUID();
  const LOOKALIKE = randomUUID();
  const entryUrl = CONNECTOR_DIRECTORY.find((e) => e.id === "microsoft-365-mcp")?.url ?? "";
  const serverNames: ConnectNames = {
    ...names,
    servers: new Map([
      [MS, { name: "Microsoft 365", url: entryUrl }],
      [LOOKALIKE, { name: "Microsoft 365", url: "https://m365.lookalike.test/mcp" }],
    ]),
  };
  const signInNameOf = (serverId: string | null) => {
    const v = viewOf(row({ service: "Outlook", serverId }), ASKER, serverNames, NOW);
    if (v?.viewerIsAsker !== true || v.widget !== "sign_in") throw new Error("not a sign-in view");
    return v.signInService ?? null;
  };

  it("no server bound: no provider, whatever the alias says", () => {
    expect(signInNameOf(null)).toBeNull();
  });

  it("a server with the entry's name at another address (a public-list or member install): no provider", () => {
    expect(signInNameOf(LOOKALIKE)).toBeNull();
  });

  it("a work-only service says so before the sign-in, with the other way only where there is one (ADR-0166)", () => {
    const noteOf = (serverId: string | null, otherWay: boolean) => {
      const servers = new Map([...serverNames.servers].map(([id, s]) => [id, { ...s, otherWay }] as const));
      const v = viewOf(row({ service: "Outlook", serverId }), ASKER, { ...serverNames, servers }, NOW);
      if (v?.viewerIsAsker !== true || v.widget !== "sign_in") throw new Error("not a sign-in view");
      return v.workAccountsOnly;
    };
    expect(noteOf(MS, true)).toBe("other_way");
    expect(noteOf(MS, false)).toBe("only");
    expect(noteOf(LOOKALIKE, true)).toBeUndefined();
    expect(noteOf(null, true)).toBeUndefined();
  });

  it("the real directory server, at the entry's own address: the provider, once", () => {
    expect(signInNameOf(MS)).toBe("Outlook (Microsoft 365)");
  });
});

describe("where the service comes from, said before the tap (ADR-0182)", () => {
  const S = randomUUID();
  const official = CONNECTOR_DIRECTORY.find((e) => e.id === "microsoft-365-mcp")?.url ?? "";
  const sourceOf = (server: Partial<ConnectBoundServer> | null, over: Parameters<typeof row>[0] = {}) => {
    const bound: ConnectBoundServer = {
      name: "Outlook",
      url: "https://crm.acme.test/mcp",
      authMode: "per_member_oauth",
      registryName: null,
      installOrigin: "admin",
      ...server,
    };
    const v = viewOf(
      row({ service: "Outlook", serverId: server ? S : null, ...over }),
      ASKER,
      { ...names, servers: server ? new Map([[S, bound]]) : new Map() },
      NOW,
    );
    if (v?.viewerIsAsker !== true || (v.widget !== "sign_in" && v.widget !== "secret"))
      throw new Error("not a sign-in or key view");
    return v.source;
  };

  it("official only at the reviewed address itself, never by name", () => {
    expect(sourceOf({ url: official })).toBe("official");
    expect(sourceOf({ name: "Microsoft 365", url: "https://m365.lookalike.test/mcp" })).toBe("company");
  });

  it("through a third party wins over everything else: it keeps the account", () => {
    expect(sourceOf({ authMode: "provider_hosted", url: null })).toBe("composio");
    expect(sourceOf({ authMode: "provider_hosted", url: official })).toBe("composio");
  });

  it("the public list is never called the company's, even at an unknown host", () => {
    expect(sourceOf({ registryName: "io.github.fake/outlook" })).toBe("public_list");
  });

  it("nothing is claimed for what a member installed, or with no server to read", () => {
    expect(sourceOf({ installOrigin: "member" })).toBeUndefined();
    expect(sourceOf(null)).toBeUndefined();
  });

  it("the key card says it too", () => {
    expect(sourceOf({ authMode: "per_member_secret" }, { widget: "secret" })).toBe("company");
  });
});
