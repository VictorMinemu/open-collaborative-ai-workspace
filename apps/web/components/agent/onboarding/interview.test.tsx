import type { OnboardingActionRequest, OnboardingState } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { interviewStripFor, onboardingKeys, onboardingQuery } from "@/lib/onboarding-queries";
import { InterviewOffer } from "./interview-offer";
import { InterviewStrip } from "./interview-strip";

/**
 * 07.26-18 (D-01, D-60, UI-SPEC § 1.2, § 1.3, § 1.6): the onboarding state, the one-time offer and the running strip,
 * rendered to static markup in node. Buttons are recorded with their props by test id so a test runs what pressing one
 * runs, against a real query client and a mocked `@/lib/api`. Focus moves and real presses are the W4 specs' (plan 35).
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({ controls: new Map<string, Record<string, unknown>>() }));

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
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});

const NOVA = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const C1 = "7a1e2b3c-4d5e-4f60-8a71-000000000c01";
const C2 = "7a1e2b3c-4d5e-4f60-8a71-000000000c02";
const PATH = `/api/v1/agents/${NOVA}/onboarding`;
const OFFLINE = "You're offline. Try again when you're back online.";

function client(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

/** The control recorded under `testId`, failing the test when it never rendered. */
function control(testId: string): Recorded {
  const props = h.controls.get(testId);
  if (!props) throw new Error(`no control recorded as ${testId}`);
  return props;
}

const press = (testId: string) => (control(testId).onClick as () => void)();

/** One test id's element, from its opening tag to the end of its markup. */
const elementOf = (html: string, testId: string, close = "</button>") => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(close, start) + close.length);
};

/** A mutation of `action` that never settles, so the strip renders its pending state. */
function pendingAction(qc: QueryClient, action: OnboardingActionRequest["action"]) {
  const mutation = qc.getMutationCache().build(qc, {
    mutationKey: onboardingKeys.action(NOVA),
    mutationFn: () => new Promise<never>(() => {}),
  });
  void mutation.execute({ action });
}

const state = (over: Partial<OnboardingState> = {}): OnboardingState => ({
  status: null,
  conversationId: null,
  offered: true,
  ...over,
});

beforeEach(() => {
  h.controls.clear();
  vi.stubGlobal("navigator", { language: "es-ES" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.success).mockReset();
  for (const fn of [api.get, api.post, api.patch]) vi.mocked(fn).mockReset();
});

// ---------------------------------------------------------------- the state (§ 3.8)

describe("useOnboarding", () => {
  it("reads GET /api/v1/agents/<id>/onboarding under ['onboarding', agentId]", async () => {
    expect(onboardingKeys.state(NOVA)).toEqual(["onboarding", NOVA]);
    vi.mocked(api.get).mockResolvedValue(state());
    const qc = client();
    const got = await qc.fetchQuery(onboardingQuery(NOVA));
    expect(got).toEqual(state());
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(PATH);
    expect(qc.getQueryData(["onboarding", NOVA])).toEqual(state());
  });

  it("a 404 (a team bot or someone else's agent) reads as no state, never retried", async () => {
    vi.mocked(api.get).mockRejectedValue(new ApiRequestError(404, "not_found", "Not found"));
    const got = await client().fetchQuery(onboardingQuery(NOVA));
    expect(got).toBeNull();
    expect(api.get).toHaveBeenCalledTimes(1);
  });
});

describe("interviewStripFor (UI-SPEC § 1.2, § 1.6)", () => {
  it("offers only in the agent's first chat while the API says offered", () => {
    expect(interviewStripFor(state(), { conversationId: C1, firstChat: true })).toBe("offer");
    expect(interviewStripFor(state(), { conversationId: C1, firstChat: false })).toBeNull();
    expect(interviewStripFor(state({ offered: false }), { conversationId: C1, firstChat: true })).toBeNull();
  });

  it("shows the running strip only in the interview's conversation", () => {
    const running = state({ status: "running", conversationId: C1, offered: false });
    expect(interviewStripFor(running, { conversationId: C1, firstChat: false })).toBe("running");
    expect(interviewStripFor(running, { conversationId: C2, firstChat: true })).toBeNull();
  });

  it("done, skipped, loading and missing show nothing", () => {
    for (const status of ["done", "skipped"] as const) {
      expect(
        interviewStripFor(state({ status, conversationId: C1 }), { conversationId: C1, firstChat: true }),
      ).toBeNull();
    }
    expect(interviewStripFor(null, { conversationId: C1, firstChat: true })).toBeNull();
    expect(interviewStripFor(undefined, { conversationId: C1, firstChat: true })).toBeNull();
  });
});

// ---------------------------------------------------------------- the offer (§ 1.2)

describe("InterviewOffer", () => {
  it("renders the region, the words and Start / Not now with their touch sizes", () => {
    const html = wrap(client(), <InterviewOffer agentId={NOVA} />);
    const frame = html.slice(0, html.indexOf(">"));
    expect(frame).toContain('data-testid="interview-offer"');
    expect(frame).toContain('role="region"');
    expect(frame).toContain('aria-label="Interview offer"');
    for (const cls of [
      "flex",
      "min-h-9",
      "items-center",
      "gap-2",
      "rounded-lg",
      "border",
      "bg-muted/40",
      "px-3",
      "py-1.5",
      "text-[13px]",
      "max-lg:min-h-11",
    ]) {
      expect(frame).toContain(cls);
    }
    expect(html).toContain("Let me get to know you");
    expect(html).toContain("A few questions, then a profile only you see.");
    expect(html).toMatch(/ · <\/span><span[^>]*>A few questions, then a profile only you see\.<\/span>/);
    const start = elementOf(html, "interview-start");
    const notNow = elementOf(html, "interview-not-now");
    expect(start).toContain(">Start<");
    expect(notNow).toContain(">Not now<");
    expect(start).toContain("max-lg:h-11");
    expect(notNow).toContain("max-lg:h-11");
    expect(control("interview-start").disabled).toBe(false);
    expect(control("interview-not-now").disabled).toBe(false);
    expect(html.indexOf("interview-start")).toBeLessThan(html.indexOf("interview-not-now"));
  });

  it("while starting, both buttons are disabled and Start reads Starting…", () => {
    const qc = client();
    pendingAction(qc, "start");
    const html = wrap(qc, <InterviewOffer agentId={NOVA} />);
    expect(control("interview-start").disabled).toBe(true);
    expect(control("interview-not-now").disabled).toBe(true);
    expect(elementOf(html, "interview-start")).toContain("Starting…");
    expect(elementOf(html, "interview-start")).toContain("animate-spin");
  });

  it("Start posts { action: start, locale } and puts the answer under ['onboarding', agentId]", async () => {
    const running = state({ status: "running", conversationId: C1, offered: false });
    vi.mocked(api.post).mockResolvedValue(running);
    const qc = client();
    const settled = vi.fn();
    wrap(qc, <InterviewOffer agentId={NOVA} onSettled={settled} />);
    press("interview-start");
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(PATH);
    expect(opts.body).toEqual({ action: "start", locale: "es-ES" });
    expect(qc.getQueryData(onboardingKeys.state(NOVA))).toEqual(running);
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("Start without a usable browser language sends no locale", async () => {
    vi.stubGlobal("navigator", { language: "not a tag!" });
    vi.mocked(api.post).mockResolvedValue(state({ status: "running", conversationId: C1 }));
    wrap(client(), <InterviewOffer agentId={NOVA} />);
    press("interview-start");
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(opts.body).toEqual({ action: "start" });
  });

  it("a failed Start toasts its sentence; offline the offline sentence", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "internal", "Boom"));
    const settled = vi.fn();
    const qc = client();
    wrap(qc, <InterviewOffer agentId={NOVA} onSettled={settled} />);
    press("interview-start");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't start the interview. Try again."),
    );
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "Failed to fetch"));
    press("interview-start");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE));
    expect(settled).not.toHaveBeenCalled();
    expect(qc.getQueryData(onboardingKeys.state(NOVA))).toBeUndefined();
  });

  it("Not now posts decline, toasts the /profile sentence and settles", async () => {
    vi.mocked(api.post).mockResolvedValue(state({ offered: false }));
    const settled = vi.fn();
    const qc = client();
    wrap(qc, <InterviewOffer agentId={NOVA} onSettled={settled} />);
    press("interview-not-now");
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(PATH);
    expect(opts.body).toEqual({ action: "decline" });
    expect(toast).toHaveBeenCalledWith("Okay. Type /profile any time to start it.");
    expect(qc.getQueryData(onboardingKeys.state(NOVA))).toEqual(state({ offered: false }));
  });

  it("a failed Not now toasts Couldn't save that; offline the offline sentence", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "internal", "Boom"));
    wrap(client(), <InterviewOffer agentId={NOVA} />);
    press("interview-not-now");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save that. Try again."));
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "Failed to fetch"));
    press("interview-not-now");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE));
    expect(toast).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- the running strip (§ 1.3)

describe("InterviewStrip", () => {
  it("renders the region, Getting to know you, the hint hidden below 640 and Skip interview", () => {
    const html = wrap(client(), <InterviewStrip agentId={NOVA} />);
    const frame = html.slice(0, html.indexOf(">"));
    expect(frame).toContain('data-testid="interview-strip"');
    expect(frame).toContain('role="region"');
    expect(frame).toContain('aria-label="Interview"');
    expect(frame).toContain("bg-muted/40");
    expect(frame).toContain("max-lg:min-h-11");
    expect(html).toContain("Getting to know you");
    expect(html).toMatch(
      /<span class="[^"]*max-sm:hidden[^"]*"> · Answer, skip a question or ask anything\.<\/span>/,
    );
    const skip = elementOf(html, "interview-skip");
    expect(skip).toContain('aria-label="Skip interview"');
    expect(skip).toContain("lucide-skip-forward");
    expect(skip).toMatch(/<span class="max-sm:hidden">Skip interview<\/span>/);
    expect(skip).toMatch(/<span class="sm:hidden">Skip<\/span>/);
    expect(skip).toContain("max-lg:h-11");
  });

  /** Phase 35 (D-05, D-17, UI-SPEC § 3.2): the strip's resume link back to the stage, after the strip's text. */
  it("Continue where I left off links to the stage's welcome path after the strip's text, short below 640", () => {
    const html = wrap(client(), <InterviewStrip agentId={NOVA} />);
    const resume = elementOf(html, "interview-resume", "</a>");
    expect(resume.startsWith("<a")).toBe(true);
    expect(resume).toContain(`href="/agent/${NOVA}/welcome"`);
    expect(resume).toContain('aria-label="Seguir donde lo dejé"');
    expect(resume).toMatch(/<span class="max-sm:hidden">Seguir donde lo dejé<\/span>/);
    expect(resume).toMatch(/<span class="sm:hidden">Seguir<\/span>/);
    expect(resume).toContain("max-lg:h-11");
    expect(resume).toContain("bg-primary");
    expect(html.indexOf("Getting to know you")).toBeLessThan(html.indexOf('data-testid="interview-resume"'));
    // The strip's own words stay as 07.26 wrote them.
    expect(html).toContain("Getting to know you");
  });

  it("the resume link follows the browser's language: English", () => {
    vi.stubGlobal("navigator", { language: "en-GB" });
    const resume = elementOf(wrap(client(), <InterviewStrip agentId={NOVA} />), "interview-resume", "</a>");
    expect(resume).toContain('aria-label="Continue where I left off"');
    expect(resume).toMatch(/<span class="max-sm:hidden">Continue where I left off<\/span>/);
    expect(resume).toMatch(/<span class="sm:hidden">Continue<\/span>/);
  });

  it("while skipping, Skip is disabled with a spinner", () => {
    const qc = client();
    pendingAction(qc, "skip");
    const html = wrap(qc, <InterviewStrip agentId={NOVA} />);
    expect(control("interview-skip").disabled).toBe(true);
    expect(elementOf(html, "interview-skip")).toContain("animate-spin");
  });

  it("Skip posts skip, toasts the restart sentence and settles", async () => {
    vi.mocked(api.post).mockResolvedValue(state({ status: "skipped", conversationId: C1, offered: false }));
    const settled = vi.fn();
    wrap(client(), <InterviewStrip agentId={NOVA} onSettled={settled} />);
    press("interview-skip");
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(PATH);
    expect(opts.body).toEqual({ action: "skip" });
    expect(toast).toHaveBeenCalledWith("Interview skipped. Type /profile any time to start it again.");
  });

  it("a failed Skip toasts its sentence; offline the offline sentence", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "conflict", "No"));
    wrap(client(), <InterviewStrip agentId={NOVA} />);
    press("interview-skip");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't skip the interview. Try again."),
    );
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "Failed to fetch"));
    press("interview-skip");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE));
  });
});
