import {
  type AgentCard,
  type ConnectAskerView,
  type ConnectAudienceLine,
  ConnectDecisionAnswer,
  type ConnectLanguage,
  type ConnectState,
  hasForbiddenConnectWord,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ConnectCard, connectPillOf } from "./connect-card";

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
