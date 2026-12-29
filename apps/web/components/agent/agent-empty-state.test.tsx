import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { AgentHome, createStatus } from "./agent-empty-state";
import type { NoAgent } from "./onboarding/onboarding-hero";
import { language } from "./today/language";

/**
 * Phase 33-07 (D-01, UI-SPEC § 1.1, § 1.4): AgentHome is the fog stage and hands Today the case, the create's status
 * and one `start`. Rendered to static markup in node; Today is a stub that records its props, so a test runs what the
 * hero's button runs and then the create mutation's own handlers.
 */

type Perms = { isPending: boolean; isError: boolean; data?: { permissions: string[] } };
type MutateOptions = {
  onSuccess: (res: unknown) => Promise<void>;
  onError: (err: unknown) => void;
  onSettled?: () => void;
};

const h = vi.hoisted(() => ({
  today: [] as Array<Record<string, unknown>>,
  perms: { isPending: false, isError: false } as Perms,
  mutate: vi.fn(),
  pending: false,
  push: vi.fn(),
  refusal: vi.fn(),
}));

vi.mock("./today/today", () => ({
  Today: (props: Record<string, unknown>) => {
    h.today.push(props);
    return createElement("div", { "data-testid": "today-stub" });
  },
}));
vi.mock("@/lib/permissions", () => ({ usePermissions: () => h.perms }));
vi.mock("@/lib/bots-queries", () => ({
  useCreatePersonalBot: () => ({ mutate: h.mutate, isPending: h.pending }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }), useParams: () => ({}) }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("./model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model")>();
  return {
    ...actual,
    createRefusal: (err: unknown) => {
      h.refusal(err);
      return actual.createRefusal(err);
    },
  };
});

const granted = (): Perms => ({
  isPending: false,
  isError: false,
  data: { permissions: ["bot.create_personal"] },
});

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function render(qc = client(), max = 1) {
  h.today.length = 0;
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentHome max={max} wide />
    </QueryClientProvider>,
  );
  return { html, qc };
}

/** The `noAgent` Today received on the last render. */
function noAgent(): NoAgent {
  const props = h.today.at(-1);
  if (!props?.noAgent) throw new Error("Today got no noAgent");
  return props.noAgent as NoAgent;
}

/** The opening tag of the element with `testId`. */
const tagOf = (html: string, testId: string) => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(">", start) + 1);
};

beforeEach(() => {
  h.perms = granted();
  h.pending = false;
  h.mutate.mockReset();
  h.push.mockReset();
  h.refusal.mockReset();
  vi.mocked(toast.success).mockReset();
});

describe("AgentHome as the fog stage", () => {
  it("renders the create case over a moving hero fog and hands Today the idle case", () => {
    const { html } = render();
    const root = tagOf(html, "agent-empty");
    expect(root).toContain('data-case="create"');
    expect(root).toContain('data-fog-stage=""');
    expect(root).toMatch(/class="[^"]*\brelative\b[^"]*"/);
    expect(root).toMatch(/class="[^"]*\bisolate\b[^"]*"/);
    expect(root).toMatch(/class="[^"]*\boverflow-hidden\b[^"]*"/);
    expect(root).toMatch(/class="[^"]*\bflex-1\b[^"]*"/);
    // The fog is the stage's first child, behind the content.
    const after = html.slice(html.indexOf(root) + root.length);
    expect(after.startsWith("<div")).toBe(true);
    const fog = tagOf(html, "fog-background");
    expect(after.startsWith(fog)).toBe(true);
    expect(fog).toContain('data-variant="hero"');
    expect(fog).toContain('data-motion="on"');
    expect(fog).toMatch(/class="[^"]*absolute inset-0 -z-10[^"]*"/);
    expect(noAgent().case).toBe("create");
    expect(noAgent().status).toBe("idle");
    // The old English-only status lines are gone.
    expect(html).not.toContain("Creating your agent");
    expect(html).not.toContain("Couldn't create your agent");
  });

  it("shows the skeleton and no fog while permissions load", () => {
    h.perms = { isPending: true, isError: false };
    const { html } = render();
    expect(html).toContain('data-testid="agent-loading"');
    expect(html).not.toContain("fog-background");
    expect(h.today).toHaveLength(0);
  });

  it("freezes the fog for the denied and off cases", () => {
    h.perms = { isPending: false, isError: false, data: { permissions: [] } };
    let { html } = render();
    expect(tagOf(html, "agent-empty")).toContain('data-case="denied"');
    expect(tagOf(html, "fog-background")).toContain('data-motion="off"');
    expect(noAgent().case).toBe("denied");

    h.perms = granted();
    ({ html } = render(client(), 0));
    expect(tagOf(html, "agent-empty")).toContain('data-case="off"');
    expect(tagOf(html, "fog-background")).toContain('data-motion="off"');
    expect(noAgent().case).toBe("off");
  });

  it("passes the creating status while the create call runs", () => {
    h.pending = true;
    render();
    expect(noAgent().status).toBe("creating");
  });
});

describe("noAgent.start", () => {
  for (const spanish of [true, false]) {
    it(`creates once, refreshes and opens the stage with no toast (${spanish ? "Spanish" : "English"})`, async () => {
      const { qc } = render();
      const refetch = vi.spyOn(qc, "refetchQueries").mockResolvedValue(undefined);
      const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue(undefined);
      noAgent().start(language(spanish));
      expect(h.mutate).toHaveBeenCalledTimes(1);
      const [body, options] = h.mutate.mock.calls[0] as [unknown, MutateOptions];
      expect(body).toEqual({});
      await options.onSuccess({ agent: { id: "agent-1", name: "Nova" }, dmId: "dm-1" });
      expect(refetch).toHaveBeenCalledWith({ queryKey: agentKeys.personal });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.me });
      // Phase 35 (D-05, UI-SPEC § 3.1): the stage itself is the confirmation, so the "is ready" toast is gone.
      expect(toast.success).not.toHaveBeenCalled();
      expect(h.push).toHaveBeenCalledTimes(1);
      expect(h.push).toHaveBeenCalledWith("/agent/agent-1/welcome");
    });
  }

  it("IN-03: one create at a time, from the button or the typed path (a stale start included), until it settles", () => {
    render();
    const start = noAgent().start;
    start(language(false));
    // The typed path's confirmation holds an older `start`; a second press while the first is in flight sends nothing.
    start(language(true));
    noAgent().start(language(false));
    expect(h.mutate).toHaveBeenCalledTimes(1);
    const [, options] = h.mutate.mock.calls[0] as [unknown, MutateOptions];
    options.onSettled?.();
    start(language(false));
    expect(h.mutate).toHaveBeenCalledTimes(2);
  });

  it("decides a refused create through createRefusal", () => {
    render();
    noAgent().start(language(false));
    const [, options] = h.mutate.mock.calls[0] as [unknown, MutateOptions];
    const cap = new ApiRequestError(409, "personal_bot_limit", "limit");
    const denied = new ApiRequestError(403, "forbidden", "no");
    options.onError(cap);
    options.onError(denied);
    expect(h.refusal).toHaveBeenNthCalledWith(1, cap);
    expect(h.refusal).toHaveBeenNthCalledWith(2, denied);
    expect(h.push).not.toHaveBeenCalled();
  });
});

describe("createStatus", () => {
  it("maps the create call's state to the hero's status", () => {
    expect(createStatus({ pending: false, error: null })).toBe("idle");
    expect(createStatus({ pending: true, error: null })).toBe("creating");
    expect(createStatus({ pending: true, error: new Error("x") })).toBe("creating");
    expect(createStatus({ pending: false, error: new ApiRequestError(0, "network", "down") })).toBe(
      "offline",
    );
    expect(createStatus({ pending: false, error: new ApiRequestError(500, "internal", "boom") })).toBe(
      "failed",
    );
    expect(createStatus({ pending: false, error: new Error("x") })).toBe("failed");
  });
});
