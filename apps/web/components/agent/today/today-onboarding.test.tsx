import type { CoordinationCase, MeResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NoAgent } from "@/components/agent/onboarding/onboarding-hero";
import { heroLaterKey } from "@/components/agent/onboarding/onboarding-hero";
import { permissionKeys } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { Today } from "./today";

/**
 * Phase 33-07 (D-01, UI-SPEC § 1.1 to § 1.3): Today with no personal agent renders the onboarding panel around its
 * existing blocks, and with an agent renders exactly as before. Rendered to static markup in node with a seeded `me`;
 * requests never settle, so every block shows its first render. Buttons are recorded by test id so a test runs what a
 * press runs.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({ controls: new Map<string, Record<string, unknown>>() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => "/agent",
}));
vi.mock("@/lib/realtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/realtime")>();
  return { ...actual, useTopic: () => {} };
});
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  const never = () => new Promise<never>(() => {});
  return {
    ...actual,
    api: { get: vi.fn(never), post: vi.fn(never), patch: vi.fn(never), put: vi.fn(never), del: vi.fn(never) },
  };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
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

const ORG = "org-1";
const USER = "user-1";

function seeded() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  qc.setQueryData(queryKeys.me, {
    user: { id: USER, name: "Ana López" },
    organization: { id: ORG },
    sessionId: "session",
    timeZone: "Europe/Madrid",
  } as unknown as MeResponse);
  return qc;
}

const render = (props: Parameters<typeof Today>[0], qc = seeded()) =>
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <Today {...props} />
    </QueryClientProvider>,
  );

/** A member who reads Today's inbox, with one open team request whose dates clash (Today's date constraint). */
function withClashingRequest() {
  const qc = seeded();
  qc.setQueryData(permissionKeys.mine, { permissions: ["member.read", "channel.read"] });
  const now = new Date().toISOString();
  const request: CoordinationCase = {
    id: "case-1",
    senderId: "user-2",
    recipientId: USER,
    subject: "La entrega es el viernes y el montaje del jueves",
    kind: "request",
    state: "requested",
    version: 1,
    events: [],
    createdAt: now,
    updatedAt: now,
    dueAt: null,
  } as unknown as CoordinationCase;
  qc.setQueryData(["coordination", `${ORG}/${USER}`], {
    pages: [{ cases: [request], more: false }],
    pageParams: [0],
  });
  return qc;
}

const noAgent = (over: Partial<NoAgent> = {}): NoAgent => ({
  case: "create",
  status: "idle",
  start: vi.fn(),
  ...over,
});

/** The opening tag of the element with `testId`. */
const tagOf = (html: string, testId: string) => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(">", start) + 1);
};

/** The composer bar: the sticky wrapper under the column. */
const composerBar = (html: string) => {
  const at = html.indexOf("sticky bottom-0");
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
};

const OLD_PROMPTS = [
  "Todavía no tienes agente personal",
  "You don’t have a personal agent yet",
  "también puedo crear tu agente personal",
  "I can also set up your personal agent.",
  "What would you like to get done today?",
  "¿Qué quieres resolver hoy?",
];

beforeEach(() => h.controls.clear());
afterEach(() => vi.unstubAllGlobals());

describe("Today with no personal agent", () => {
  it("renders the onboarding panel around the dialogue and drops the old prompt", () => {
    const html = render({ noAgent: noAgent() });
    expect(html).toContain('data-testid="agent-today"');
    const hero = html.slice(html.indexOf('data-testid="onboarding-hero"'), html.indexOf("</section>"));
    expect(tagOf(html, "onboarding-hero")).toContain('data-case="create"');
    expect(hero).toContain('data-testid="onboarding-start"');
    expect(hero).toContain('role="log"');
    expect(html).toContain("Hello, Ana");
    for (const old of OLD_PROMPTS) expect(html).not.toContain(old);
    // IN-06: the bar is never transparent over the fog: the panel surface, faded in over its top padding.
    expect(composerBar(html)).not.toContain("bg-transparent");
    expect(composerBar(html)).toContain("bg-(--fog-panel)");
    expect(composerBar(html)).toContain("[mask-image:linear-gradient(to_bottom,transparent,black_1rem)]");
    expect(composerBar(html)).not.toContain("bg-background");
    expect(tagOf(html, "agent-today")).toMatch(/class="[^"]*px-4 py-8 sm:px-7 sm:py-10[^"]*"/);
  });

  it("starts with one press and never asks the typed confirmation", () => {
    const start = vi.fn();
    const html = render({ noAgent: noAgent({ start }) });
    const press = h.controls.get("onboarding-start")?.onClick as (() => void) | undefined;
    if (!press) throw new Error("no onboarding-start control");
    press();
    expect(start).toHaveBeenCalledTimes(1);
    expect(typeof start.mock.calls[0]?.[0]).toBe("function");
    expect(html).not.toContain("Shall I create it?");
    expect(html).not.toContain("¿Lo creo?");
  });

  it("shows the cap sentence and no action when the organization is at its limit", () => {
    const html = render({ noAgent: noAgent({ case: "cap" }) });
    expect(tagOf(html, "onboarding-hero")).toContain('data-case="cap"');
    expect(html).toContain("Your organization has reached its limit of personal agents.");
    expect(html).not.toContain('data-testid="onboarding-start"');
  });

  it("WR-06: the date constraint sits on the panel surface, never directly on the fog", () => {
    const html = render({ noAgent: noAgent() }, withClashingRequest());
    const constraint = Math.max(html.indexOf("Check the dates"), html.indexOf("Comprueba las fechas"));
    expect(constraint, "the constraint renders").toBeGreaterThan(-1);
    expect(constraint).toBeGreaterThan(html.indexOf('data-testid="onboarding-panel"'));
    expect(constraint).toBeLessThan(html.indexOf("sticky bottom-0"));
    // With an agent it stays where it was, above the greeting.
    const withAgent = render(
      { agent: { id: "agent-1", name: "Nova", avatarUrl: null, status: "ready" } },
      withClashingRequest(),
    );
    const at = Math.max(withAgent.indexOf("Check the dates"), withAgent.indexOf("Comprueba las fechas"));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(withAgent.indexOf("Hello, Ana"));
  });

  it("renders the compact form after a recent 'Not now' for this organization and person", () => {
    const stored = new Map([
      [heroLaterKey(`${ORG}/${USER}`), new Date(Date.now() - 86_400_000).toISOString()],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
    });
    const html = render({ noAgent: noAgent() });
    expect(html).toContain('data-testid="onboarding-start-compact"');
    expect(html).not.toContain('data-testid="onboarding-start"');
  });
});

describe("Today with an agent", () => {
  it("renders as before: no fog, no panel, avatar and greeting, opaque composer bar", () => {
    const html = render({ agent: { id: "agent-1", name: "Nova", avatarUrl: null, status: "ready" } });
    expect(html).not.toContain("onboarding-hero");
    expect(html).not.toContain("fog-background");
    expect(composerBar(html)).toContain("bg-background");
    expect(composerBar(html)).not.toContain("bg-transparent");
    expect(html).toContain("Hello, Ana");
    expect(tagOf(html, "agent-today")).toContain(
      'class="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-7 px-5 py-10 sm:px-7"',
    );
    expect(html).toContain('data-slot="bot-avatar"');
    expect(html).not.toContain("ocw-fog-orb");
  });
});
