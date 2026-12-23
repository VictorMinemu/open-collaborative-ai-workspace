import {
  type AgentCard,
  CONNECT_COPY,
  type ConnectAskerView,
  type ConnectAudienceLine,
  ConnectDecisionAnswer,
  type ConnectLanguage,
  type ConnectState,
  connectText,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ConnectCard, connectPillOf } from "./connect-card";
import { undoTimeText } from "./connect-receipt";

/**
 * The connect card's confirmation (W4) and receipt (W5) widgets (07.41 D-03, R-03, R-04, Pitfall 8; UI-SPEC W4, W5),
 * rendered to static markup in node like every web component test: buttons are recorded with their props by test id so
 * a test runs what pressing one runs, against a real query client and a mocked `@/lib/api`. The real taps, focus and
 * touch sizes are the e2e's (plan 19).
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
const LATER = "2099-12-22T10:00:00.000Z";

const card = {
  kind: "connect",
  title: "Confirm the change to soporte@.",
  fields: [],
  status: "info",
  actions: [],
  version: 1,
  decision: null,
  updatedAt: "2026-12-22T09:30:00.000Z",
  platformOwned: true,
} as unknown as AgentCard;

const VENTAS: ConnectAudienceLine = { kind: "teams", names: ["Ventas"], more: 0, people: 6 };
const SOPORTE: ConnectAudienceLine = { kind: "teams", names: ["Soporte"], more: 0, people: 4 };
const BOTH: ConnectAudienceLine = { kind: "teams", names: ["Soporte", "Ventas"], more: 0, people: 10 };

type Confirm = Extract<ConnectAskerView, { widget: "confirm" }>;

const base = (language: ConnectLanguage, state: ConnectState) => ({
  viewerIsAsker: true as const,
  requestId: REQUEST,
  state,
  service: "Microsoft 365",
  language,
  expiresAt: LATER,
  actionHash: HASH,
});

function confirm(over: Partial<Confirm> = {}, language: ConnectLanguage = "en"): Confirm {
  return {
    ...base(language, "idle"),
    widget: "confirm",
    change: "grant",
    label: "soporte@",
    target: VENTAS,
    before: SOPORTE,
    after: BOTH,
    ...over,
  };
}

const revoke = (over: Partial<Confirm> = {}, language: ConnectLanguage = "en") =>
  confirm({ change: "revoke", before: BOTH, after: SOPORTE, ...over }, language);
const disconnect = (over: Partial<Confirm> = {}, language: ConnectLanguage = "en") =>
  confirm({ change: "disconnect", target: SOPORTE, before: SOPORTE, after: null, ...over }, language);

function client(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
}

function render(view: ConnectAskerView, qc = client()): string {
  const node: ReactNode = <ConnectCard messageId={MESSAGE} card={card} view={view} />;
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** The visible text: inline spans (untrusted names, tabular counts) joined in place, other tags as spaces. */
const text = (html: string) =>
  html
    .replaceAll("<!-- -->", "")
    .replace(/<\/?span[^>]*>/g, "")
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

const assign = vi.fn();

beforeEach(() => {
  h.controls.clear();
  vi.stubGlobal("window", {
    location: { protocol: "https:", pathname: "/agent/chats/7a1e2b3c", search: "", hash: "", assign },
  });
  vi.stubGlobal("navigator", { language: "en-US", onLine: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  assign.mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

describe("connect confirm (W4)", () => {
  it("a grant states the exact effect with names and counts; Cancel is outline, Give access is default", () => {
    const out = render(confirm());
    expect(tagsOf(out, "connect-card")[0]).toContain('data-widget="confirm"');
    expect(text(out)).toContain("Ventas (6 people) will be able to use soporte@.");
    const cancel = control("connect-cancel");
    expect(cancel.variant).toBe("outline");
    expect(text(out)).toContain("Cancel");
    const commit = control("connect-confirm-commit");
    expect(commit.variant).toBe("default");
    expect(commit.disabled).toBeFalsy();
    expect(text(out)).toContain("Give access");
    // The commit is described by the effect it commits to.
    expect(textById(out, String(commit["aria-describedby"]))).toBe(
      "Ventas (6 people) will be able to use soporte@.",
    );
    // Footer order: Cancel, then the primary.
    expect(out.indexOf('data-testid="connect-cancel"')).toBeLessThan(
      out.indexOf('data-testid="connect-confirm-commit"'),
    );
  });

  it("a revoke reads Remove access and a disconnect reads Disconnect, both destructive", () => {
    const r = render(revoke());
    expect(text(r)).toContain("Ventas (6 people) will no longer use soporte@.");
    expect(text(r)).toContain("Remove access");
    expect(control("connect-confirm-commit").variant).toBe("destructive");
    h.controls.clear();
    const d = render(disconnect());
    expect(text(d)).toContain("soporte@ will stop working for everyone who uses it (Soporte, 4 people).");
    expect(text(d)).toContain("Disconnect");
    expect(control("connect-confirm-commit").variant).toBe("destructive");
  });

  it("Spanish reads the Spanish rows", () => {
    const g = text(render(confirm({}, "es")));
    expect(g).toContain("Ventas (6 personas) podrá usar soporte@.");
    expect(g).toContain("Dar acceso");
    expect(g).toContain("Cancelar");
    h.controls.clear();
    expect(text(render(revoke({}, "es")))).toContain("Quitar acceso");
    h.controls.clear();
    const d = text(render(disconnect({}, "es")));
    expect(d).toContain("soporte@ dejará de funcionar para todos los que la usan (Soporte, 4 personas).");
    expect(d).toContain("Desconectar");
  });

  it("pressing the commit posts /confirm {actionHash} once, then reads the card again; nothing navigates", async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockResolvedValue({});
    render(confirm());
    (control("connect-confirm-commit").onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/confirm`, {
      body: { actionHash: HASH },
      schema: ConnectDecisionAnswer,
    });
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE}`, expect.anything()),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("Cancel posts /cancel {actionHash}, never /confirm", async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockResolvedValue({});
    render(revoke());
    (control("connect-cancel").onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/cancel`, {
      body: { actionHash: HASH },
      schema: ConnectDecisionAnswer,
    });
  });

  it("nothing but the commit confirms: no dialog, no form, no key or blur handler, and every other control stays off /confirm", async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockResolvedValue({});
    const out = render(confirm());
    expect(out).not.toContain("<form");
    expect(out).not.toContain('role="dialog"');
    expect(out).not.toContain('role="alertdialog"');
    for (const [id, props] of h.controls) {
      for (const handler of ["onKeyDown", "onKeyUp", "onBlur", "onSubmit"]) {
        expect(props[handler], `${id}.${handler}`).toBeUndefined();
      }
      if (id === "connect-confirm-commit") continue;
      (props.onClick as (() => void) | undefined)?.();
    }
    await new Promise((r) => setTimeout(r, 0));
    const routes = vi.mocked(api.post).mock.calls.map((c) => c[0]);
    expect(routes.some((r) => r.endsWith("/confirm"))).toBe(false);
  });

  it("pending disables both buttons and shows the spinner in the commit only", () => {
    const out = render(confirm({ state: "pending" }));
    const commit = control("connect-confirm-commit");
    const cancel = control("connect-cancel");
    expect(commit.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    const [commitTag] = tagsOf(out, "connect-confirm-commit");
    const commitHtml = out.slice(
      out.indexOf(commitTag ?? ""),
      out.indexOf("</button>", out.indexOf(commitTag ?? "")),
    );
    expect(commitHtml).toContain("motion-reduce:animate-none");
    const [cancelTag] = tagsOf(out, "connect-cancel");
    const cancelHtml = out.slice(
      out.indexOf(cancelTag ?? ""),
      out.indexOf("</button>", out.indexOf(cancelTag ?? "")),
    );
    expect(cancelHtml).not.toContain("motion-reduce:animate-none");
    expect(out).toContain('aria-busy="true"');
    expect(connectPillOf(confirm({ state: "pending" }))).toEqual({ status: "running", label: "Saving" });
  });

  it("a cancelled confirmation reads Cancelled. Nothing changed. with no button", () => {
    const out = render(confirm({ state: "cancelled" }));
    expect(text(out)).toContain("Cancelled. Nothing changed.");
    expect(out).not.toContain("<button");
  });

  it("expired shows its fixed line; a failure shows its line, with the buttons only when retryable", () => {
    const expired = render(confirm({ state: "expired" }));
    expect(text(expired)).toContain("This expired.");
    expect(expired).not.toContain("<button");
    h.controls.clear();
    const retry = render(confirm({ state: "failed", error: { code: "service_down", retryable: true } }));
    expect(text(retry)).toContain("Microsoft 365 isn't answering right now. Try again in a few minutes.");
    expect(control("connect-confirm-commit").disabled).toBeFalsy();
    h.controls.clear();
    const final = render(confirm({ state: "failed", error: { code: "not_allowed", retryable: false } }));
    expect(text(final)).toContain("You can't do this anymore. Ask an admin if you need it.");
    expect(final).not.toContain("<button");
  });

  it("no forbidden word in any confirmation, state or language", () => {
    const states: ConnectState[] = [
      "idle",
      "pending",
      "failed",
      "expired",
      "superseded",
      "cancelled",
      "done",
    ];
    for (const language of ["en", "es"] as const) {
      for (const state of states) {
        for (const view of [
          confirm({ state }, language),
          revoke({ state }, language),
          disconnect({ state }, language),
        ]) {
          h.controls.clear();
          const words = text(
            render({ ...view, error: state === "failed" ? { code: "service_down", retryable: true } : null }),
          );
          expect(hasForbiddenConnectWord(words), `${language} ${state}: ${words}`).toBe(false);
        }
      }
    }
  });
});

describe("connect confirm (W4): the commit's accessible name repeats the effect", () => {
  const nameOf = (view: Confirm) => {
    h.controls.clear();
    render(view);
    return control("connect-confirm-commit")["aria-label"];
  };

  it("grant, revoke and disconnect, in both languages; the visible label stays short", () => {
    const out = render(confirm());
    expect(control("connect-confirm-commit")["aria-label"]).toBe("Give access to soporte@ for Ventas");
    expect(text(out)).toContain("Give access");
    expect(text(out)).not.toContain("for Ventas");
    expect(nameOf(confirm({}, "es"))).toBe("Dar acceso a soporte@ a Ventas");
    expect(nameOf(revoke())).toBe("Remove access to soporte@ for Ventas");
    expect(nameOf(revoke({}, "es"))).toBe("Quitar acceso a soporte@ a Ventas");
    expect(nameOf(disconnect())).toBe("Disconnect soporte@ for everyone who uses it");
    expect(nameOf(disconnect({}, "es"))).toBe("Desconectar soporte@ para todos los que la usan");
  });

  it("names a company, me or bot target by its kind", () => {
    const company: ConnectAudienceLine = { kind: "company", names: [], more: 0, people: 23 };
    const me: ConnectAudienceLine = { kind: "me", names: [], more: 0, people: null };
    const bot: ConnectAudienceLine = { kind: "bot", names: ["Finanzas"], more: 0, people: null };
    expect(nameOf(confirm({ target: company }))).toBe("Give access to soporte@ for whole company");
    expect(nameOf(confirm({ target: company }, "es"))).toBe("Dar acceso a soporte@ a toda la empresa");
    expect(nameOf(confirm({ target: me }))).toBe("Give access to soporte@ for yourself");
    expect(nameOf(revoke({ target: me }))).toBe("Remove access to soporte@ for yourself");
    expect(nameOf(confirm({ target: me }, "es"))).toBe("Dar acceso a soporte@ para ti");
    expect(nameOf(revoke({ target: me }, "es"))).toBe("Quitar acceso a soporte@ para ti");
    expect(nameOf(confirm({ target: bot }))).toBe("Give access to soporte@ for Finanzas");
  });

  it("a target that names nobody keeps the short label and no effect name", () => {
    expect(nameOf(confirm({ target: { kind: "teams", names: [], more: 3, people: 9 } }))).toBeUndefined();
  });

  it("every accessible name starts with the visible label (WCAG 2.5.3, label in name)", () => {
    for (const language of ["en", "es"] as const)
      for (const view of [confirm({}, language), revoke({}, language), disconnect({}, language)]) {
        const visible =
          CONNECT_COPY[language][
            view.change === "grant"
              ? "give_access"
              : view.change === "revoke"
                ? "remove_access"
                : "disconnect"
          ];
        expect(String(nameOf(view)).startsWith(visible), `${language} ${view.change}`).toBe(true);
      }
  });

  it("no forbidden word in any accessible name", () => {
    for (const language of ["en", "es"] as const)
      for (const view of [confirm({}, language), revoke({}, language), disconnect({}, language)])
        expect(hasForbiddenConnectWord(String(nameOf(view)))).toBe(false);
  });
});

describe("connect confirm (W4): the sentence names the target by its kind, never a made-up count", () => {
  const COMPANY: ConnectAudienceLine = { kind: "company", names: [], more: 0, people: 23 };
  const ME_TARGET: ConnectAudienceLine = { kind: "me", names: [], more: 0, people: null };
  const BOT: ConnectAudienceLine = { kind: "bot", names: ["Finanzas"], more: 0, people: null };
  const UNCOUNTED: ConnectAudienceLine = {
    kind: "teams",
    names: ["Ventas", "Soporte"],
    more: 2,
    people: null,
  };

  const lead = (out: string) => textById(out, String(control("connect-confirm-commit")["aria-describedby"]));

  it("a company grant reads the whole company with its people count", () => {
    const out = render(confirm({ target: COMPANY, before: SOPORTE, after: COMPANY }));
    expect(lead(out)).toBe("Whole company (23 people) will be able to use soporte@.");
    expect(control("connect-confirm-commit").disabled).toBeFalsy();
    h.controls.clear();
    const es = render(confirm({ target: COMPANY, before: SOPORTE, after: COMPANY }, "es"));
    expect(lead(es)).toBe("Toda la empresa (23 personas) podrá usar soporte@.");
  });

  it("a company target without a count names the company and no number", () => {
    const out = render(
      confirm({ target: { ...COMPANY, people: null }, after: { ...COMPANY, people: null } }),
    );
    expect(lead(out)).toBe("Whole company will be able to use soporte@.");
    expect(text(out)).not.toMatch(/\d+ people/);
  });

  it("a me target reads the person themselves, never a people count", () => {
    const grant = render(confirm({ target: ME_TARGET }));
    expect(lead(grant)).toBe("You will be able to use soporte@.");
    expect(text(grant)).not.toMatch(/\(\d+ people\)/);
    expect(control("connect-confirm-commit").disabled).toBeFalsy();
    h.controls.clear();
    expect(lead(render(revoke({ target: ME_TARGET })))).toBe("You will no longer use soporte@.");
    h.controls.clear();
    expect(lead(render(confirm({ target: ME_TARGET }, "es")))).toBe("Podrás usar soporte@.");
    h.controls.clear();
    expect(lead(render(revoke({ target: ME_TARGET }, "es")))).toBe("Dejarás de usar soporte@.");
  });

  it("a bot target reads the bot's name and no people count, even when one came along", () => {
    const out = render(confirm({ target: { ...BOT, people: 3 } }));
    expect(lead(out)).toBe("Finanzas will be able to use soporte@.");
    expect(text(out)).not.toMatch(/people/);
    h.controls.clear();
    expect(lead(render(revoke({ target: BOT }, "es")))).toBe("Finanzas dejará de usar soporte@.");
  });

  it("an uncounted line names who it names and never turns names plus more into a count", () => {
    const out = render(confirm({ target: UNCOUNTED }));
    expect(lead(out)).toBe("Ventas, Soporte and 2 more will be able to use soporte@.");
    expect(text(out)).not.toContain("(4 people)");
    expect(text(out)).not.toMatch(/\(\d+ people\)/);
    h.controls.clear();
    const es = render(revoke({ target: UNCOUNTED }, "es"));
    expect(lead(es)).toBe("Ventas, Soporte y 2 más dejará de usar soporte@.");
    expect(text(es)).not.toMatch(/\d+ personas/);
  });

  it("a target that names nobody is never offered as an enabled commit", async () => {
    for (const view of [
      confirm({ target: { kind: "teams", names: [], more: 3, people: 9 } }),
      revoke({ target: { kind: "people", names: [], more: 0, people: null } }),
      confirm({ target: { kind: "bot", names: [], more: 0, people: null } }),
      disconnect({ target: { kind: "teams", names: [], more: 2, people: 5 } }),
    ]) {
      h.controls.clear();
      const out = render(view);
      expect(control("connect-confirm-commit").disabled, view.change).toBe(true);
      expect(control("connect-cancel").disabled, view.change).toBeFalsy();
      expect(lead(out)).toBe(
        "This change can't be shown in full here, so it can't be confirmed. Ask me again.",
      );
      expect(text(out)).not.toMatch(/will be able|will no longer|will stop working/);
      // Even a press that slipped past the disabled button posts nothing.
      (control("connect-confirm-commit").onClick as () => void)();
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(api.post).not.toHaveBeenCalled();
    h.controls.clear();
    expect(lead(render(confirm({ target: { kind: "teams", names: [], more: 3, people: 9 } }, "es")))).toBe(
      "Este cambio no se puede mostrar completo aquí, así que no se puede confirmar. Pídemelo de nuevo.",
    );
  });

  it("no forbidden word for any target kind, change or language", () => {
    const targets = [COMPANY, { ...COMPANY, people: null }, ME_TARGET, BOT, UNCOUNTED, VENTAS];
    for (const language of ["en", "es"] as const) {
      for (const target of [...targets, { kind: "teams" as const, names: [], more: 1, people: 2 }]) {
        for (const view of [
          confirm({ target }, language),
          revoke({ target }, language),
          disconnect({ target }, language),
        ]) {
          h.controls.clear();
          const words = text(render(view));
          expect(hasForbiddenConnectWord(words), `${language} ${view.change} ${target.kind}: ${words}`).toBe(
            false,
          );
        }
      }
    }
  });
});

// ---------------------------------------------------------------- W5: the complete receipt

type Receipt = Extract<ConnectAskerView, { widget: "receipt" }>;

const UNDO_HASH = "b".repeat(64);
/** 17:40 UTC: 18:40 in Madrid in winter. */
const UNTIL = "2099-12-22T17:40:00.000Z";
const ME: ConnectAudienceLine = { kind: "me", names: [], more: 0, people: 1 };

function receipt(over: Partial<Receipt> = {}, language: ConnectLanguage = "en"): Receipt {
  return {
    ...base(language, "done"),
    service: "Notion",
    expiresAt: null,
    widget: "receipt",
    outcome: "connected",
    label: null,
    audience: ME,
    providerLabel: null,
    undo: { until: UNTIL, undoHash: UNDO_HASH },
    connectAgain: false,
    ...over,
  };
}

/** The browser's own zone in this run, and one that surely differs from it. */
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const otherZone = browserZone === "Europe/Madrid" ? "America/New_York" : "Europe/Madrid";

function withZone(timeZone: string | null): QueryClient {
  const qc = client();
  qc.setQueryData(["me"], { timeZone });
  return qc;
}

describe("connect receipt (W5)", () => {
  it("undoTimeText localizes the time in the person's zone and names the zone only when the browser runs in another", () => {
    expect(undoTimeText(UNTIL, "es", { timeZone: "Europe/Madrid", browserZone: "Europe/Madrid" })).toBe(
      "18:40",
    );
    expect(undoTimeText(UNTIL, "es", { timeZone: "Europe/Madrid", browserZone: "America/New_York" })).toBe(
      "18:40 (Madrid)",
    );
    expect(
      undoTimeText(UNTIL, "en", { timeZone: "America/New_York", browserZone: "America/New_York" }),
    ).toMatch(/^12:40\sPM$/);
    expect(
      undoTimeText(UNTIL, "en", { timeZone: "America/Los_Angeles", browserZone: "Europe/Madrid" }),
    ).toMatch(/^9:40\sAM \(Los Angeles\)$/);
    // An unknown stored zone falls back to the browser's, which needs no name.
    expect(undoTimeText(UNTIL, "es", { timeZone: "Mars/Olympus", browserZone: "Europe/Madrid" })).toBe(
      "18:40",
    );
  });

  it("a fresh connect keeps plan 08's headline and audience, and adds a link-style Undo described by the window line", () => {
    const out = render(receipt(), withZone(browserZone));
    expect(text(out)).toContain("Your Notion is connected");
    expect(text(out)).toContain("Only you can use it");
    const [headline] = tagsOf(out, "connect-receipt");
    expect(headline).toContain("text-success-text");
    expect(headline).toContain('tabindex="-1"');
    const undo = control("connect-undo");
    expect(undo.variant).toBe("link");
    expect(undo.disabled).toBeFalsy();
    expect(text(out)).toContain("Undo");
    const time = undoTimeText(UNTIL, "en", { timeZone: browserZone, browserZone });
    expect(textById(out, String(undo["aria-describedby"]))).toBe(`You can undo until ${time}.`);
    expect(h.controls.has("connect-again")).toBe(false);
  });

  it("the window line names the person's zone when it differs from the browser's, in Spanish too", () => {
    const out = render(receipt({}, "es"), withZone(otherZone));
    const time = undoTimeText(UNTIL, "es", { timeZone: otherZone, browserZone });
    expect(time).toMatch(/\(.+\)$/);
    expect(text(out)).toContain(`Puedes deshacerlo hasta las ${time}.`);
    expect(text(out)).toContain("Deshacer");
  });

  it("pressing Undo posts /undo {undoHash} once, reads the card again and never navigates", async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockResolvedValue({});
    render(receipt());
    (control("connect-undo").onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/undo`, {
      body: { undoHash: UNDO_HASH },
      schema: ConnectDecisionAnswer,
    });
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE}`, expect.anything()),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("while the receipt is pending Undo is disabled and spins", () => {
    const out = render(receipt({ state: "pending" }));
    expect(control("connect-undo").disabled).toBe(true);
    expect(out).toContain("motion-reduce:animate-none");
  });

  it("grant and revoke receipts keep Undo too", () => {
    const VENTAS_LINE: ConnectAudienceLine = { kind: "teams", names: ["Ventas"], more: 0, people: 6 };
    for (const outcome of ["granted", "revoked"] as const) {
      h.controls.clear();
      const out = render(receipt({ outcome, label: "soporte@", audience: VENTAS_LINE }));
      expect(text(out)).toContain(
        outcome === "granted" ? "Ventas can now use soporte@" : "Ventas no longer uses soporte@",
      );
      expect(h.controls.has("connect-undo")).toBe(true);
    }
  });

  it("the undone receipt reads Undone. Notion is no longer connected. and offers Connect again", () => {
    const out = render(receipt({ outcome: "undone", undo: null, connectAgain: true }));
    expect(text(out)).toContain("Undone. Notion is no longer connected.");
    expect(h.controls.has("connect-undo")).toBe(false);
    expect(control("connect-again").variant).toBe("link");
    expect(text(out)).toContain("Connect again");
  });

  it("an undone grant or revoke says the access is back as it was and who uses it now, never that it is disconnected", () => {
    for (const language of ["en", "es"] as const) {
      const out = render(
        receipt(
          { outcome: "undone", label: "soporte@", audience: SOPORTE, undo: null, connectAgain: false },
          language,
        ),
      );
      expect(text(out)).toContain(connectText(language, "receipt_undone_change", { label: "soporte@" }));
      expect(text(out)).not.toContain(connectText(language, "receipt_undone", { service: "Notion" }));
      expect(text(out)).toMatch(language === "en" ? /For Soporte · 4 people/u : /Para Soporte · 4 personas/u);
      expect(h.controls.has("connect-undo")).toBe(false);
      expect(h.controls.has("connect-again")).toBe(false);
    }
  });

  it("a disconnect receipt never offers Undo; Connect again posts /connect-again {actionHash} and stays on the page", async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockResolvedValue({});
    const out = render(
      receipt({
        outcome: "disconnected",
        label: "soporte@",
        // Even if a window came along, a disconnect is never undone (R-04).
        undo: { until: UNTIL, undoHash: UNDO_HASH },
        connectAgain: true,
      }),
    );
    expect(text(out)).toContain("soporte@ is disconnected");
    expect(h.controls.has("connect-undo")).toBe(false);
    expect(text(out)).not.toContain("You can undo");
    const again = control("connect-again");
    expect(again.variant).toBe("link");
    (again.onClick as () => void)();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connect/${REQUEST}/connect-again`, {
      body: { actionHash: HASH },
      schema: ConnectDecisionAnswer,
    });
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE}`, expect.anything()),
    );
    expect(assign).not.toHaveBeenCalled();
    h.controls.clear();
    expect(
      text(
        render(receipt({ outcome: "disconnected", label: "soporte@", undo: null, connectAgain: true }, "es")),
      ),
    ).toContain("Conectar de nuevo");
  });

  it("a label mismatch reads Connected as … (you asked for …) in the success style, and Undo is still offered", () => {
    const out = render(receipt({ label: "soporte@", providerLabel: "ventas@" }));
    expect(text(out)).toContain("Connected as ventas@ (you asked for soporte@).");
    const [mismatch] = tagsOf(out, "connect-mismatch");
    expect(mismatch).toContain("text-success-text");
    expect(h.controls.has("connect-undo")).toBe(true);
  });

  it("past the window (undo null) there is no Undo and no message", () => {
    const out = render(receipt({ undo: null }));
    expect(text(out)).toContain("Your Notion is connected");
    expect(out).not.toContain("<button");
    expect(text(out)).not.toContain("undo");
    expect(text(out)).not.toContain("Undo");
  });

  it("an Undo refused for good (changed_since) keeps the receipt and reads the no-longer-allowed line, without Undo", () => {
    const VENTAS_LINE: ConnectAudienceLine = { kind: "teams", names: ["Ventas"], more: 0, people: 6 };
    for (const language of ["en", "es"] as const) {
      h.controls.clear();
      const out = render(
        receipt(
          {
            outcome: "granted",
            label: "soporte@",
            audience: VENTAS_LINE,
            undo: null,
            error: { code: "not_allowed", retryable: false },
          },
          language,
        ),
      );
      // The receipt still says what happened, then why Undo is gone.
      expect(text(out)).toContain(
        CONNECT_COPY[language].receipt_granted.replace("{names}", "Ventas").replace("{label}", "soporte@"),
      );
      expect(tagsOf(out, "connect-error")).toHaveLength(1);
      expect(text(out)).toContain(CONNECT_COPY[language].error_not_allowed);
      expect(h.controls.has("connect-undo")).toBe(false);
      expect(out).not.toContain("<button");
      expect(hasForbiddenConnectWord(text(out))).toBe(false);
    }
  });

  it("a receipt without an error reads no error line", () => {
    const out = render(receipt({ error: null }));
    expect(tagsOf(out, "connect-error")).toHaveLength(0);
    expect(text(out)).not.toContain(CONNECT_COPY.en.error_not_allowed);
  });

  it("the asked-admin receipt is one info line, never an Undo", () => {
    const out = render(receipt({ outcome: "asked_admin", audience: null }));
    expect(text(out)).toContain("I asked your admins. I'll tell you here when it's ready.");
    expect(out).not.toContain("<button");
  });

  it("no forbidden word in any receipt, outcome or language", () => {
    for (const language of ["en", "es"] as const) {
      for (const outcome of [
        "connected",
        "granted",
        "revoked",
        "disconnected",
        "undone",
        "asked_admin",
      ] as const) {
        for (const over of [{}, { providerLabel: "ventas@" }, { undo: null, connectAgain: true }]) {
          h.controls.clear();
          const words = text(render(receipt({ outcome, label: "soporte@", ...over }, language)));
          expect(hasForbiddenConnectWord(words), `${language} ${outcome}: ${words}`).toBe(false);
        }
      }
    }
  });
});
