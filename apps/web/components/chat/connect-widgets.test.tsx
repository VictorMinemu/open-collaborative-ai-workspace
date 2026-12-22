import {
  type AgentCard,
  type ConnectAskerView,
  ConnectChooseAnswer,
  type ConnectLanguage,
  type ConnectOption,
  ConnectOptionsAnswer,
  type ConnectState,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { CONNECT_OPTIONS_DEBOUNCE_MS, connectOptionsQuery, connectRequestKeys } from "@/lib/connect-queries";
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
    h.controls.clear();
    expect(text(render(single({ question: "over_reach" })))).toContain(
      "Only an admin can connect it for everyone. Just for you, or shall I ask an admin?",
    );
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

  it("several teams name the selection in the sign-in commit; without sign-in next it reads Continue with {n}", () => {
    const two = text(render(multi({ selectedIds: [SOPORTE.id, VENTAS.id] })));
    expect(two).toContain("Sign in with Zendesk for Soporte and Ventas");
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
