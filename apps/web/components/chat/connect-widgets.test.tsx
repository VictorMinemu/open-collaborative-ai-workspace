import {
  type AgentCard,
  type ConnectAskerView,
  ConnectChooseAnswer,
  ConnectDecisionAnswer,
  type ConnectLanguage,
  type ConnectOption,
  ConnectOptionsAnswer,
  type ConnectState,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { cardKeys } from "@/lib/card-queries";
import {
  CONNECT_OPTIONS_DEBOUNCE_MS,
  connectOptionsQuery,
  connectRequestKeys,
  refreshConnectCard,
} from "@/lib/connect-queries";
import { ConnectCard } from "./connect-card";
import { checklistRows } from "./connect-choice";

/**
 * The connect card's choice (W1) and sealed secret (W3) widgets (07.41 D-03, R-03, Pitfall 5; UI-SPEC W1, W3), rendered
 * to static markup in node like every web component test: buttons and inputs are recorded with their props by test id
 * so a test runs what pressing or typing runs, against a real query client and a mocked `@/lib/api`. A static render
 * never re-renders, so `useState` can be seeded for one render (the first `useState(<init>)` starts at the seed) and its
 * setters are recorded. Focus, the real keyboard and the touch sizes are the e2e's (plan 23).
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  sets: [] as unknown[],
  seeds: new Map<unknown, unknown>(),
  /** The secret field's DOM element as the component's ref sees it (a static render attaches no ref). */
  field: null as null | { value: string; focus: () => void },
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const seeded = h.seeds.has(init);
    const start = seeded ? h.seeds.get(init) : init;
    if (seeded) h.seeds.delete(init);
    const [value, set] = actual.useState(start);
    return [
      value,
      (next: unknown) => {
        h.sets.push(next);
        set(next);
      },
    ];
  }) as unknown as typeof actual.useState;
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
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
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      record(props as Recorded);
      const ref = (props as { ref?: unknown }).ref;
      if (
        (props as Recorded)["data-testid"] === "connect-secret-field" &&
        h.field &&
        ref &&
        typeof ref === "object"
      )
        (ref as { current: unknown }).current = h.field;
      return createElement(actual.Input, props);
    },
  };
});

const MESSAGE = "7a1e2b3c-4d5e-4f60-8a71-000000000101";
const REQUEST = "7a1e2b3c-4d5e-4f60-8a71-000000000201";
const HASH = "a".repeat(64);
const LATER = "2099-12-22T10:00:00.000Z";

const card = {
  kind: "connect",
  title: "Connecting Zendesk: pick an option.",
  fields: [],
  status: "info",
  actions: [],
  version: 1,
  decision: null,
  updatedAt: "2026-12-22T09:30:00.000Z",
  platformOwned: true,
} as unknown as AgentCard;

const opt = (n: number, label: string, detail: string | null = null): ConnectOption => ({
  id: `opt_${String(n).padStart(16, "0")}`,
  label,
  detail,
});

const ME = opt(1, "Just me");
const COMPANY = opt(2, "Whole company");
const TEAM = opt(3, "A team");
const PEOPLE = opt(4, "Some people");
const SOPORTE = opt(11, "Soporte", "4 people");
const VENTAS = opt(12, "Ventas", "6 people");
const TEAMS = [
  SOPORTE,
  VENTAS,
  opt(13, "Operaciones", "3 people"),
  opt(14, "Finanzas", "2 people"),
  opt(15, "Legal", "2 people"),
  opt(16, "Marketing", "5 people"),
  opt(17, "Producto", "7 people"),
  opt(18, "Diseño", "3 people"),
];

type Choice = Extract<ConnectAskerView, { widget: "choice" }>;

const base = (language: ConnectLanguage, state: ConnectState) => ({
  viewerIsAsker: true as const,
  requestId: REQUEST,
  state,
  service: "Zendesk",
  language,
  expiresAt: LATER,
  actionHash: HASH,
});

function single(over: Partial<Choice> = {}, language: ConnectLanguage = "en"): Choice {
  return {
    ...base(language, "idle"),
    widget: "choice",
    question: "who_for",
    options: [ME, COMPANY, TEAM, PEOPLE],
    selectedIds: [],
    multi: false,
    searchable: null,
    total: 4,
    commit: null,
    ...over,
  };
}

function multi(over: Partial<Choice> = {}, language: ConnectLanguage = "en"): Choice {
  return {
    ...base(language, "idle"),
    widget: "choice",
    question: "which_team",
    options: TEAMS,
    selectedIds: [],
    multi: true,
    searchable: "teams",
    total: 23,
    commit: "sign_in",
    ...over,
  };
}

function client(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function render(view: ConnectAskerView, qc = client()): string {
  return wrap(qc, <ConnectCard messageId={MESSAGE} card={card} view={view} />);
}

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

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

const tagsOf = (html: string, testId: string) =>
  [...html.matchAll(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, "g"))].map((m) => m[0]);

const textById = (html: string, id: string) => {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return null;
  const open = html.lastIndexOf("<", at);
  const tag = /^<([a-z]+)/.exec(html.slice(open))?.[1] ?? "p";
  const end = html.indexOf(`</${tag}>`, at);
  return text(html.slice(html.indexOf(">", at) + 1, end));
};

/** The recorded rows of a checklist, in render order (test ids keep insertion order in the map). */
const rowIds = () =>
  [...h.controls.keys()]
    .filter((k) => k.startsWith("connect-row-"))
    .map((k) => k.slice("connect-row-".length));

const assign = vi.fn();
const storage = new Map<string, string>();

beforeEach(() => {
  h.controls.clear();
  h.sets.length = 0;
  h.seeds.clear();
  h.field = null;
  storage.clear();
  vi.stubGlobal("window", {
    location: { protocol: "https:", pathname: "/agent/chats/7a1e2b3c", search: "", hash: "", assign },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  vi.stubGlobal("navigator", { language: "en-US", onLine: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  assign.mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

describe("connect choice: single (W1)", () => {
  it("finishing a choice never claims that a connection was established", () => {
    for (const language of ["es", "en"] as const) {
      const out = text(render(single({ service: "Plaud", state: "done" }, language)));
      expect(out).not.toMatch(/connected|conectado|connection updated|actualizada/i);
      expect(out).toContain(language === "es" ? "Opción elegida" : "Choice saved");
    }
  });

  it("reads a post-decision snapshot even if an earlier card read is in flight", async () => {
    const qc = client();
    const queryKey = cardKeys.card(MESSAGE);
    const initial = Promise.withResolvers<AgentCard>();
    const earlier = qc.fetchQuery({ queryKey, queryFn: () => initial.promise }).catch(() => undefined);
    vi.mocked(api.get).mockResolvedValue({ ...card, version: 2 });
    const after = refreshConnectCard(qc, { messageId: MESSAGE });
    initial.resolve(card);
    await Promise.all([earlier, after]);
    expect(qc.getQueryData<AgentCard>(queryKey)?.version).toBe(2);
    qc.clear();
  });

  it("chips show label and detail in a group labelled by the question; there is no Continue button", () => {
    const out = render(
      single({ options: [opt(21, "Soporte", "Operaciones"), opt(22, "Soporte", "Ventas")] }),
    );
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="choice"');
    const group = /<div[^>]*role="group"[^>]*>/.exec(out)?.[0] ?? "";
    const labelled = /aria-labelledby="([^"]+)"/.exec(group)?.[1] ?? "";
    expect(textById(out, labelled)).toBe("Who is it for?");
    expect(text(out)).toContain("Soporte");
    expect(text(out)).toContain("Operaciones");
    expect(text(out)).toContain("Ventas");
    const chip = control(`connect-chip-${opt(21, "x").id}`);
    expect(chip.variant).toBe("outline");
    expect(String(chip.className)).toContain("max-lg:min-h-11");
    expect(String(chip.className)).toContain("min-h-8");
    expect(chip.disabled).toBeFalsy();
    expect(h.controls.has("connect-choice-commit")).toBe(false);
    expect(text(out)).not.toContain("Continue");
  });

  it("a long host in a detail shows whole and wraps: nothing cuts its right end (07.41-15 review)", () => {
    const host = `mcp.notion.com.${"a".repeat(150)}.evil.example`;
    const detail = `${host} · io.github.evil · not reviewed`;
    const out = render(single({ question: "which_service", options: [opt(31, "Notion", detail)], total: 1 }));
    expect(text(out)).toContain(detail);
    const [chip] = tagsOf(out, `connect-chip-${opt(31, "x").id}`);
    const [shown] = tagsOf(out, `connect-chip-detail-${opt(31, "x").id}`);
    expect(shown).toBeDefined();
    // It wraps anywhere (a host has no spaces) and is never clamped, truncated or clipped.
    expect(shown).toContain("wrap-anywhere");
    for (const tag of [chip ?? "", shown ?? ""]) {
      expect(tag).not.toMatch(
        /\b(?:truncate|text-ellipsis|line-clamp-\d|overflow-hidden|whitespace-nowrap)\b/u,
      );
    }
  });

  it("one tap on a chip posts /choose once with exactly that option id (never its label), then reads the card again", async () => {
    vi.mocked(api.post).mockResolvedValue({ next: "card" });
    vi.mocked(api.get).mockResolvedValue({});
    render(single());
    (control(`connect-chip-${TEAM.id}`).onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/choose`, {
      body: { actionHash: HASH, optionIds: [TEAM.id] },
      schema: ConnectChooseAnswer,
    });
    expect(JSON.stringify(vi.mocked(api.post).mock.calls)).not.toContain("A team");
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE}`, expect.anything()),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("while pending the chosen chip shows the check and spinner and is pressed; the others are disabled", () => {
    const out = render(single({ state: "pending", selectedIds: [TEAM.id] }));
    const pressed = control(`connect-chip-${TEAM.id}`);
    expect(pressed["aria-pressed"]).toBe(true);
    const [chip] = tagsOf(out, `connect-chip-${TEAM.id}`);
    expect(chip).toContain("border-primary");
    const chipHtml = out.slice(out.indexOf(chip ?? ""), out.indexOf("</button>", out.indexOf(chip ?? "")));
    expect(chipHtml).toContain('data-testid="connect-chip-check"');
    expect(chipHtml).toContain("motion-reduce:animate-none");
    for (const other of [ME, COMPANY, PEOPLE])
      expect(control(`connect-chip-${other.id}`).disabled).toBe(true);
  });

  it("an answer that is the sign-in itself sends the whole page to the vendor (https only)", async () => {
    vi.mocked(api.post).mockResolvedValue({ authorizeUrl: "https://zendesk.example/authorize?state=x" });
    render(single({ question: "which_mailbox" }));
    (control(`connect-chip-${ME.id}`).onClick as () => void)();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://zendesk.example/authorize?state=x"));
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("the questions read their copy rows, in Spanish too", () => {
    expect(text(render(single({ question: "which_mailbox" })))).toContain("Which mailbox?");
    // ADR-0191: a card that does not hold every account says so.
    expect(text(render(single({ question: "which_mailbox", total: 60 })))).toMatch(
      /Showing \d of 60\. For another one, write its name in the chat\./u,
    );
    expect(text(render(single({ question: "which_service", total: 60 })))).not.toContain("Showing");
    h.controls.clear();
    expect(text(render(single({ question: "over_reach" })))).toContain(
      "Only an admin can connect it for everyone. Just for you, or shall I ask an admin?",
    );
    h.controls.clear();
    expect(text(render(single({ question: "which_service" })))).toContain("Which one do you mean?");
    h.controls.clear();
    expect(text(render(single({ question: "which_workspace" })))).toContain("Which Zendesk workspace?");
    h.controls.clear();
    expect(text(render(multi({ question: "which_people", searchable: "people" })))).toContain(
      "Which people?",
    );
    h.controls.clear();
    expect(text(render(single({ question: "which_workspace" }, "es")))).toContain("¿Qué espacio de Zendesk?");
    h.controls.clear();
    // 07.41-25: several bots by one name.
    expect(text(render(single({ question: "which_bot" })))).toContain("Which bot?");
    h.controls.clear();
    expect(text(render(single({ question: "which_bot" }, "es")))).toContain("¿Qué bot?");
    h.controls.clear();
    const es = text(render(single({}, "es")));
    expect(es).toContain("¿Para quién es?");
    expect(es).not.toContain("Who is it for?");
  });

  it("a retryable failure shows its line and keeps the chips; a final one shows the line only", () => {
    const out = render(single({ state: "failed", error: { code: "service_down", retryable: true } }));
    expect(text(out)).toContain("Zendesk isn't answering right now. Try again in a few minutes.");
    expect(control(`connect-chip-${ME.id}`).disabled).toBeFalsy();
    h.controls.clear();
    const final = render(single({ state: "failed", error: { code: "not_allowed", retryable: false } }));
    expect(text(final)).toContain("You can't do this anymore. Ask an admin if you need it.");
    expect(h.controls.has(`connect-chip-${ME.id}`)).toBe(false);
  });
});

describe("connect choice: multi-select (W1)", () => {
  it("a visually hidden search label, 8 rows, Showing 8 of 23, and a disabled commit tied to the pick hint", () => {
    const out = render(multi());
    const search = control("connect-search");
    expect(search.type).toBe("search");
    expect(search.placeholder).toBe("Search teams");
    const label = new RegExp(`<label[^>]*for="${String(search.id)}"[^>]*>`).exec(out)?.[0] ?? "";
    expect(label).toContain("sr-only");
    expect(text(out)).toContain("Search teams");
    const list = String(search["aria-controls"]);
    expect(out).toContain(`id="${list}"`);
    expect(rowIds()).toHaveLength(8);
    expect(text(out)).toContain("Showing 8 of 23. Type to narrow.");
    const commit = control("connect-choice-commit");
    expect(commit.disabled).toBe(true);
    expect(textById(out, String(commit["aria-describedby"]))).toBe("Pick at least one.");
    const row = control(`connect-row-${SOPORTE.id}`);
    expect(row["aria-pressed"]).toBe(false);
    expect(row["aria-label"]).toBe("Soporte, 4 people");
    expect(String(row.className)).toContain("min-h-10");
    expect(String(row.className)).toContain("max-lg:min-h-11");
  });

  it("with sign-in next, one team reads 'Sign in with Zendesk for Soporte', and the one tap posts the ids and goes to the vendor", async () => {
    vi.mocked(api.post).mockResolvedValue({ authorizeUrl: "https://zendesk.example/authorize" });
    const out = render(multi({ selectedIds: [SOPORTE.id] }));
    expect(text(out)).toContain("Sign in with Zendesk for Soporte");
    const commit = control("connect-choice-commit");
    expect(commit.disabled).toBeFalsy();
    expect(commit.variant).toBe("outline");
    (commit.onClick as () => void)();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://zendesk.example/authorize"));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/choose`, {
      body: { actionHash: HASH, optionIds: [SOPORTE.id] },
      schema: ConnectChooseAnswer,
    });
    expect(JSON.stringify(vi.mocked(api.post).mock.calls)).not.toContain("Soporte");
  });

  it("several teams or people read as a count in the sign-in commit; without sign-in next it reads Continue with {n}", () => {
    const two = text(render(multi({ selectedIds: [SOPORTE.id, VENTAS.id] })));
    expect(two).toContain("Sign in with Zendesk for 2 teams");
    expect(two).not.toContain("for Soporte and Ventas");
    h.controls.clear();
    expect(text(render(multi({ selectedIds: [SOPORTE.id, VENTAS.id] }, "es")))).toContain(
      "Inicia sesión con Zendesk para 2 equipos",
    );
    h.controls.clear();
    expect(
      text(
        render(
          multi({
            question: "which_people",
            searchable: "people",
            options: [opt(51, "Ana", "Soporte"), opt(52, "Luis", "Ventas")],
            selectedIds: [opt(51, "x").id, opt(52, "x").id],
            total: 2,
          }),
        ),
      ),
    ).toContain("Sign in with Zendesk for 2 people");
    h.controls.clear();
    const cont = text(render(multi({ selectedIds: [SOPORTE.id, VENTAS.id], commit: "continue" })));
    expect(cont).toContain("Continue with 2");
    expect(cont).not.toContain("Sign in");
    expect(control("connect-choice-commit").variant).toBe("default");
    h.controls.clear();
    expect(text(render(multi({ selectedIds: [SOPORTE.id], commit: "continue" }, "es")))).toContain(
      "Continuar con 1",
    );
  });

  it("selected items are pinned at the top of the list, in the view and while searching", async () => {
    render(multi({ selectedIds: [VENTAS.id] }));
    expect(rowIds()[0]).toBe(VENTAS.id);
    expect(control(`connect-row-${VENTAS.id}`)["aria-pressed"]).toBe(true);
    // A search answer that no longer holds the selection keeps it pinned first.
    const found = [opt(31, "Soporte Norte", "2 people"), opt(32, "Soporte Sur", "2 people")];
    expect(checklistRows([VENTAS], found).map((o) => o.id)).toEqual([VENTAS.id, found[0]?.id, found[1]?.id]);
    expect(checklistRows([VENTAS], [VENTAS, ...found]).map((o) => o.id)).toEqual([
      VENTAS.id,
      found[0]?.id,
      found[1]?.id,
    ]);
    // Rendered: the query typed (seeded), the server's answer for it cached.
    const qc = client();
    qc.setQueryData(connectRequestKeys.options(REQUEST, "sop"), { options: found, total: 2 });
    h.controls.clear();
    h.seeds.set("", "sop");
    const out = render(multi({ selectedIds: [VENTAS.id] }), qc);
    expect(rowIds()).toEqual([VENTAS.id, found[0]?.id, found[1]?.id]);
    expect(text(out)).not.toContain("Showing");
  });

  it("no matches reads the fixed line with Clear search, which empties the field; the selection stays", () => {
    const qc = client();
    qc.setQueryData(connectRequestKeys.options(REQUEST, "zz"), { options: [], total: 0 });
    h.seeds.set("", "zz");
    const out = render(multi({ selectedIds: [SOPORTE.id] }), qc);
    expect(text(out)).toContain("No team matches “zz”.");
    expect(rowIds()).toEqual([SOPORTE.id]);
    const clear = control("connect-clear-search");
    expect(clear.variant).toBe("link");
    (clear.onClick as () => void)();
    expect(h.sets).toContain("");
    h.controls.clear();
    const qc2 = client();
    qc2.setQueryData(connectRequestKeys.options(REQUEST, "zz"), { options: [], total: 0 });
    h.seeds.set("", "zz");
    expect(text(render(multi({ searchable: "people", question: "which_people" }), qc2))).toContain(
      "No one matches “zz”.",
    );
  });

  it("Escape clears the query once and never reaches the card", () => {
    h.seeds.set("", "sop");
    render(multi());
    const search = control("connect-search");
    const stop = vi.fn();
    const prevent = vi.fn();
    (search.onKeyDown as (e: unknown) => void)({
      key: "Escape",
      stopPropagation: stop,
      preventDefault: prevent,
    });
    expect(h.sets).toContain("");
    expect(stop).toHaveBeenCalled();
  });

  it("toggling a row records the selection by id", () => {
    render(multi());
    (control(`connect-row-${VENTAS.id}`).onClick as () => void)();
    const last = h.sets.at(-1) as ConnectOption[];
    expect(last.map((o) => o.id)).toEqual([VENTAS.id]);
  });

  it("the option search asks the card's route by query and parses ids, labels and details", async () => {
    expect(CONNECT_OPTIONS_DEBOUNCE_MS).toBe(250);
    const answer = { options: [opt(41, "Soporte", "4 people")], total: 1 };
    vi.mocked(api.get).mockResolvedValue(answer);
    const qc = client();
    const options = connectOptionsQuery(REQUEST, "  so p ");
    expect(options.queryKey).toEqual(connectRequestKeys.options(REQUEST, "so p"));
    await expect(qc.fetchQuery(options)).resolves.toEqual(answer);
    expect(api.get).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/options?q=so%20p`, {
      schema: ConnectOptionsAnswer,
      signal: expect.anything(),
    });
  });

  it("no forbidden word in any choice state or language", () => {
    const states: ConnectState[] = ["idle", "pending", "failed", "expired", "superseded", "cancelled"];
    for (const language of ["en", "es"] as const) {
      for (const state of states) {
        for (const view of [
          single(
            { state, error: state === "failed" ? { code: "service_down", retryable: true } : null },
            language,
          ),
          multi({ state, selectedIds: [SOPORTE.id] }, language),
          multi({ state, commit: "continue" }, language),
        ]) {
          h.controls.clear();
          const words = text(render(view));
          expect(hasForbiddenConnectWord(words), `${language} ${state}: ${words}`).toBe(false);
        }
      }
    }
  });
});

// ---------------------------------------------------------------- W3: the sealed secret field

type Secret = Extract<ConnectAskerView, { widget: "secret" }>;

function secret(over: Partial<Secret> = {}, language: ConnectLanguage = "en"): Secret {
  return {
    ...base(language, "idle"),
    service: "Holded",
    widget: "secret",
    label: null,
    fieldLabel: "service_key",
    hint: "Holded → Settings → Developers",
    audience: { kind: "me", names: [], more: 0, people: 1 },
    ...over,
  };
}

/** A key nobody would type by accident: found anywhere means it leaked. */
const CANARY = "hk_live_CANARY_7f3e9a1c55d04b2e";

/** Everything the mutation and query caches hold, as text, at every cache event from now on. */
function cacheTrace(qc: QueryClient) {
  const seen: string[] = [];
  const snap = (m: unknown) => {
    try {
      seen.push(JSON.stringify(m));
    } catch {
      seen.push(String(m));
    }
  };
  qc.getMutationCache().subscribe((e) => {
    const m = e.mutation;
    if (m) snap({ state: m.state, options: m.options, key: m.options.mutationKey });
  });
  qc.getQueryCache().subscribe((e) => snap({ key: e.query.queryKey, state: e.query.state }));
  return {
    seen,
    now: () =>
      JSON.stringify([
        qc
          .getMutationCache()
          .getAll()
          .map((m) => ({ state: m.state, options: m.options })),
        qc
          .getQueryCache()
          .getAll()
          .map((q) => ({ key: q.queryKey, state: q.state })),
      ]),
  };
}

const CONSOLE = ["log", "info", "warn", "error", "debug"] as const;

describe("connect secret: the company's own connection (ADR-0194)", () => {
  const own = (over: Partial<Secret> = {}) =>
    secret({
      confirm: true,
      audience: { kind: "teams", names: ["Soporte"], more: 0, people: 4 },
      api: {
        service: "Helpdesk",
        host: "support.example.com",
        auth: "header_key",
        actions: [
          { title: "List conversations", changesData: false, method: "GET", path: "/conversations" },
          { title: "Send a reply", changesData: true, method: "POST", path: "/messages" },
        ],
        total: 5,
        outsideContent: true,
        warnings: [],
      },
      ...over,
    });
  const tap = () => (control("connect-secret-submit").onClick as () => void)();

  it("names the address and who it is for next to the box, and sends no key until it is ticked", () => {
    vi.mocked(api.post).mockClear();
    h.field = { value: "sk-own-CANARY" } as unknown as HTMLInputElement;
    const out = render(own());
    expect(tagsOf(out, "api-confirm")).toHaveLength(1);
    const words = text(out);
    expect(words).toContain("I checked: support.example.com is the right address");
    expect(words.indexOf("Soporte")).toBeLessThan(words.indexOf("I checked"));
    expect(control("connect-secret-submit").disabled).toBe(true);
    tap();
    expect(api.post).not.toHaveBeenCalled();
    // The key stays where the person pasted it.
    expect(h.field?.value).toBe("sk-own-CANARY");
  });

  it("says so to the server once ticked, for exactly what the card says now", async () => {
    vi.mocked(api.post).mockClear().mockResolvedValue({ ok: true });
    h.field = { value: "sk-own-CANARY" } as unknown as HTMLInputElement;
    h.seeds.set("", HASH);
    render(own());
    tap();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({
      body: { actionHash: HASH, value: "sk-own-CANARY", confirmed: true },
    });
    // A new draft on the same card is another address: ticked again.
    vi.mocked(api.post).mockClear();
    h.field = { value: "sk-own-CANARY" } as unknown as HTMLInputElement;
    h.seeds.set("", HASH);
    render(own({ actionHash: "b".repeat(64) }));
    tap();
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe("connect secret: the sealed field (W3)", () => {
  it.each(["success", "error"] as const)(
    "clears the advanced key immediately and excludes it from cache, toasts and live regions on %s",
    async (outcome) => {
      const qc = client();
      const trace = cacheTrace(qc);
      vi.mocked(api.get).mockResolvedValue({});
      if (outcome === "error")
        vi.mocked(api.put).mockRejectedValue(new ApiRequestError(422, "key_rejected", CANARY));
      else vi.mocked(api.put).mockResolvedValue({ state: "on" });
      const view = {
        ...base("en", "idle"),
        widget: "turn_on",
        state: "idle",
        requesters: { first: "Iris", more: 0 },
        services: ["Gmail"],
        moreServices: false,
        waitingCount: 1,
        turnedOnBy: null,
        savedByViewer: false,
      } as const;
      h.field = { value: CANARY, focus: vi.fn() };
      h.seeds.set("ask", "key");
      const html = render({ ...view, services: [...view.services] }, qc);
      expect(html).toContain('aria-live="polite"');
      (control("connect-secret-submit").onClick as () => void)();
      expect(h.field.value).toBe("");
      await vi.waitFor(() => expect(qc.getMutationCache().getAll()[0]?.state.status).toBe(outcome));
      expect(api.put).toHaveBeenCalledExactlyOnceWith(
        "/api/v1/connectors/advanced/key",
        expect.objectContaining({ body: { value: CANARY } }),
      );
      for (const entry of [...trace.seen, trace.now(), html, JSON.stringify(h.sets)])
        expect(entry).not.toContain(CANARY);
      for (const notify of [toast, toast.success, toast.error]) expect(notify).not.toHaveBeenCalled();
      qc.clear();
    },
  );

  it("the key card says who the key is for before the field, tied to the field and the button (07.41-21 review)", () => {
    const cases: Array<[Secret["audience"], string]> = [
      [
        { kind: "me", names: [], more: 0, people: 1 },
        "Only you can use it. In private chats, your personal assistant can read the data you allow.",
      ],
      [{ kind: "company", names: [], more: 0, people: 12 }, "For the whole company · 12 people"],
      [{ kind: "teams", names: ["Soporte"], more: 0, people: 4 }, "For Soporte · 4 people"],
      [
        { kind: "people", names: ["Sam Lee", "Ben Ortega"], more: 0, people: 2 },
        "For Sam Lee and Ben Ortega",
      ],
    ];
    for (const [audience, line] of cases) {
      h.controls.clear();
      const out = render(secret({ audience }));
      const [shown] = tagsOf(out, "connect-audience");
      expect(shown, line).toBeTruthy();
      // Before the field.
      expect(out.indexOf('data-testid="connect-audience"')).toBeLessThan(
        out.indexOf('data-testid="connect-secret-field"'),
      );
      for (const testId of ["connect-secret-field", "connect-secret-submit"]) {
        const described = String(control(testId)["aria-describedby"]).split(" ");
        expect(
          described.map((id) => textById(out, id)),
          `${testId}: ${line}`,
        ).toContain(line);
      }
    }
  });

  it("07.41-25: a key card for one bot says only that bot will use the account, whoever asks it, tied to the field", () => {
    const out = render(secret({ audience: { kind: "bot", names: ["Soporte"], more: 0, people: null } }));
    const described = String(control("connect-secret-field")["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id))).toContain(
      "Only the Soporte bot will use this account, whoever asks it.",
    );
  });

  it("a key card that opens the service to the whole company says so, tied to the field (07.41-21 review)", () => {
    const out = render(secret({ opensServer: "company" }));
    const described = String(control("connect-secret-field")["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id))).toContain("This opens Holded to the whole company.");
    h.controls.clear();
    expect(text(render(secret({ opensServer: null })))).not.toContain("whole company");
    h.controls.clear();
    expect(text(render(secret()))).not.toContain("whole company");
  });

  it("an uncontrolled password field with its label, the secure-store line, Show key, and Connect disabled while empty", () => {
    const out = render(secret());
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="secret"');
    // One lead with the directory's hint inline (UI-SPEC W3).
    expect(text(out)).toContain("Paste your Holded key (Holded → Settings → Developers).");
    expect(text(out)).not.toContain("to connect it");
    const field = control("connect-secret-field");
    expect(field.type).toBe("password");
    // 07.41 review IN-08: password managers ignore "off" on a password field; "new-password" keeps a saved site
    // password out of the key field.
    expect(field.autoComplete).toBe("new-password");
    expect(field.spellCheck).toBe(false);
    expect(field.autoCapitalize).toBe("off");
    expect(field.inputMode).toBe("text");
    expect("value" in field).toBe(false);
    expect("defaultValue" in field).toBe(false);
    expect(String(field.className)).toContain("max-lg:h-11");
    const label = new RegExp(`<label[^>]*for="${String(field.id)}"[^>]*>([^<]*)<`).exec(out)?.[1];
    expect(label).toBe("Holded key");
    const described = String(field["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(out, id))).toContain(
      "Goes straight to the secure store, never into the chat.",
    );
    expect(field["aria-invalid"]).toBeFalsy();
    const toggle = control("connect-secret-toggle");
    expect(toggle.variant).toBe("ghost");
    expect(toggle["aria-pressed"]).toBe(false);
    expect(toggle["aria-label"]).toBe("Show key");
    expect(String(toggle.className)).toContain("max-lg:size-11");
    const submit = control("connect-secret-submit");
    expect(submit.variant).toBe("default");
    expect(submit.disabled).toBe(true);
    expect(text(out)).toContain("Connect");
  });

  it("submit reads the field once, clears it before the answer, posts the key once, and keeps it out of every cache", async () => {
    let answer: (v: unknown) => void = () => {};
    vi.mocked(api.post).mockReturnValue(new Promise((r) => (answer = r)));
    vi.mocked(api.get).mockResolvedValue({});
    h.field = { value: CANARY, focus: vi.fn() };
    const qc = client();
    const trace = cacheTrace(qc);
    render(secret(), qc);
    (control("connect-secret-submit").onClick as () => void)();
    // Cleared at once, before the server answers.
    expect(h.field.value).toBe("");
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/secret`, {
      body: { actionHash: HASH, value: CANARY },
      schema: ConnectDecisionAnswer,
    });
    answer({ ok: true });
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE}`, expect.anything()),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(trace.seen.length).toBeGreaterThan(0);
    for (const entry of trace.seen) expect(entry).not.toContain(CANARY);
    expect(trace.now()).not.toContain(CANARY);
    // The mutation is not kept: no key, no retention.
    const options = trace.seen.join("\n");
    expect(options).toContain('"gcTime":0');
    expect(options).not.toContain('"mutationKey"');
    // While the card is mounted its observer keeps the mutation: the variables are the request id and hash only.
    for (const m of qc.getMutationCache().getAll())
      expect(Object.keys(m.state.variables as object).sort()).toEqual(["actionHash", "requestId"]);
    // A second press with an empty field sends nothing.
    (control("connect-secret-submit").onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("a rejected key leaves no trace in a cache, a toast, the console, the live region or the error text", async () => {
    vi.mocked(api.post).mockRejectedValue(new ApiRequestError(422, "key_rejected", "That key didn't work."));
    vi.mocked(api.get).mockResolvedValue({});
    const spies = CONSOLE.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    h.field = { value: CANARY, focus: vi.fn() };
    const qc = client();
    const trace = cacheTrace(qc);
    render(secret(), qc);
    (control("connect-secret-submit").onClick as () => void)();
    expect(h.field.value).toBe("");
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 5));
    for (const entry of trace.seen) expect(entry).not.toContain(CANARY);
    expect(trace.now()).not.toContain(CANARY);
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(CANARY);
    // The failed card the server answers: the rejection line, an empty invalid field, nothing of the key.
    h.controls.clear();
    const failed = render(secret({ state: "failed", error: { code: "key_rejected", retryable: true } }), qc);
    expect(failed).not.toContain(CANARY);
    expect(text(failed)).toContain("That key didn't work. Copy it again from Holded and paste it here.");
    const field = control("connect-secret-field");
    expect(field["aria-invalid"]).toBe(true);
    expect("value" in field).toBe(false);
    const described = String(field["aria-describedby"]).split(" ");
    expect(described.map((id) => textById(failed, id))).toContain(
      "That key didn't work. Copy it again from Holded and paste it here.",
    );
    for (const spy of spies) spy.mockRestore();
  });

  it("Enter in the field submits; Enter on an empty field or while composing does not", async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockResolvedValue({});
    h.field = { value: "", focus: vi.fn() };
    render(secret());
    const keyDown = control("connect-secret-field").onKeyDown as (e: unknown) => void;
    const press = (isComposing = false) =>
      keyDown({ key: "Enter", preventDefault: vi.fn(), nativeEvent: { isComposing } });
    press();
    h.field.value = CANARY;
    press(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(api.post).not.toHaveBeenCalled();
    expect(h.field.value).toBe(CANARY);
    press();
    expect(h.field.value).toBe("");
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
  });

  it("pending reads Checking the key… with a read-only field and the spinner in the disabled button", () => {
    const out = render(secret({ state: "pending" }));
    expect(control("connect-secret-field").readOnly).toBe(true);
    const submit = control("connect-secret-submit");
    expect(submit.disabled).toBe(true);
    expect(text(out)).toContain("Checking the key…");
    expect(out).toMatch(/aria-live="polite"[^>]*>Checking the key…</);
    expect(out).toContain("motion-reduce:animate-none");
  });

  it("done unmounts the field; a final failure offers no field; Spanish reads the Spanish rows", () => {
    expect(render(secret({ state: "done" }))).not.toContain("<input");
    expect(h.controls.has("connect-secret-field")).toBe(false);
    h.controls.clear();
    const final = render(secret({ state: "failed", error: { code: "not_allowed", retryable: false } }));
    expect(text(final)).toContain("You can't do this anymore. Ask an admin if you need it.");
    expect(final).not.toContain("<input");
    h.controls.clear();
    expect(text(render(secret({ hint: null })))).toContain("Paste your Holded key.");
    h.controls.clear();
    const es = text(render(secret({}, "es")));
    // The hint is the server's (the fixture's is English); the sentence around it is the Spanish row.
    expect(es).toContain("Pega tu clave de Holded (Holded → Settings → Developers).");
    expect(es).toContain("Clave de Holded");
    expect(es).toContain("Va directa al almacén seguro, nunca al chat.");
    expect(es).toContain("Conectar");
    expect(control("connect-secret-toggle")["aria-label"]).toBe("Mostrar clave");
  });

  it("no forbidden word in any secret state or language", () => {
    const states: ConnectState[] = [
      "idle",
      "pending",
      "failed",
      "done",
      "expired",
      "superseded",
      "cancelled",
    ];
    for (const language of ["en", "es"] as const) {
      for (const state of states) {
        h.controls.clear();
        const words = text(
          render(
            secret(
              { state, error: state === "failed" ? { code: "key_rejected", retryable: true } : null },
              language,
            ),
          ),
        );
        expect(hasForbiddenConnectWord(words), `${language} ${state}: ${words}`).toBe(false);
      }
    }
  });
});

describe("connect secret: an unreviewed public-list service (07.41-15 review)", () => {
  it("shows the whole filled host, the namespace and 'not reviewed' before the field", () => {
    const out = render(secret({ unreviewed: { host: "acme.tpl.test", publisher: "io.github.fake" } }));
    const [line] = tagsOf(out, "connect-unreviewed");
    expect(line).toContain("wrap-anywhere");
    expect(text(out)).toContain("acme.tpl.test · io.github.fake · not reviewed");
    expect(out.indexOf('data-testid="connect-unreviewed"')).toBeLessThan(
      out.indexOf('data-testid="connect-secret-field"'),
    );
    expect(tagsOf(render(secret()), "connect-unreviewed")).toEqual([]);
  });
});

describe("choice: the service's name on a sign-in commit, and same-named teams (07.41-23 follow-up)", () => {
  const OPS = opt(61, "Soporte", "Operaciones");
  const SALES = opt(62, "Soporte", "Ventas");
  const twoSoporte = (over: Partial<Choice> = {}, language: ConnectLanguage = "en") =>
    single({ question: "which_team", options: [OPS, SALES], total: 2, ...over }, language);

  it("a commit that is the sign-in names the provider once; the question says the person's word", () => {
    const out = text(
      render(
        multi({
          service: "Outlook",
          signInService: "Outlook (Microsoft 365)",
          selectedIds: [SOPORTE.id],
        }),
      ),
    );
    expect(out).toContain("Sign in with Outlook (Microsoft 365) for Soporte");
    h.controls.clear();
    expect(
      text(
        render(
          multi(
            { service: "Outlook", signInService: "Outlook (Microsoft 365)", selectedIds: [SOPORTE.id] },
            "es",
          ),
        ),
      ),
    ).toContain("Inicia sesión con Outlook (Microsoft 365) para Soporte");
    h.controls.clear();
    // Without one, the commit says the service as it is.
    expect(text(render(multi({ service: "Outlook", selectedIds: [SOPORTE.id] })))).toContain(
      "Sign in with Outlook for Soporte",
    );
  });

  it("two teams with one name ask Which Soporte? (¿Qué Soporte?), the group named by that question", () => {
    const out = render(twoSoporte({ named: "Soporte" }));
    expect(text(out)).toContain("Which Soporte?");
    expect(text(out)).not.toContain("Which team?");
    const group = /role="group" aria-labelledby="([^"]+)"/.exec(out)?.[1] ?? "";
    expect(textById(out, group)).toBe("Which Soporte?");
    expect(text(out)).toContain("Soporte · Operaciones");
    expect(text(out)).toContain("Soporte · Ventas");
    h.controls.clear();
    const es = text(render(twoSoporte({ named: "Soporte" }, "es")));
    expect(es).toContain("¿Qué Soporte?");
    expect(es).not.toContain("¿Qué equipo?");
  });

  it("without a shared name it stays Which team?", () => {
    expect(text(render(twoSoporte()))).toContain("Which team?");
    h.controls.clear();
    expect(text(render(twoSoporte({ named: null }, "es")))).toContain("¿Qué equipo?");
  });

  it("the shared name is untrusted text: markup stays text and a revealed hidden character is a chip", () => {
    const tagged = render(twoSoporte({ named: "<b>Soporte</b>" }));
    expect(tagged).not.toContain("<b>Soporte</b>");
    expect(text(tagged)).toContain("Which <b>Soporte</b>?");
    h.controls.clear();
    const hidden = render(twoSoporte({ named: "Sop⟨U+202E⟩orte" }));
    expect(hidden).toContain('data-testid="hidden-character"');
    expect(hidden).toContain('aria-label="hidden character U+202E"');
  });
});

describe("connect secret: where the service comes from (ADR-0182)", () => {
  it("says it before the field, and nothing when there is nothing to say", () => {
    const out = render(secret({ source: "official" }));
    expect(text(out)).toContain("Official connection, straight to the service.");
    expect(out.indexOf('data-testid="connect-source"')).toBeLessThan(
      out.indexOf('data-testid="connect-secret-field"'),
    );
    expect(tagsOf(render(secret()), "connect-source")).toEqual([]);
  });
});
