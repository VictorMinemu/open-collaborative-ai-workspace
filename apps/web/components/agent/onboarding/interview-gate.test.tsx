import {
  type MeResponse,
  type OnboardingState,
  type PersonalAgentsResponse,
  PROFILE_FILE_NAME,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { memoryKeys } from "@/lib/memory-queries";
import { onboardingKeys } from "@/lib/onboarding-queries";
import { queryKeys } from "@/lib/queries";
import type { AgentRoute } from "../model";
import { QuickChat } from "../quick-chat";
import { InterviewGateNotice, type InterviewGateRead, interviewGate } from "./interview-gate";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/quick",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/shell/module-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/shell/module-gate")>()),
  useModule: () => "on",
}));

/**
 * Phase 35 (D-17, D-18; UI-SPEC revision block, "The interview gate"): while an agent's interview runs, every Agent
 * section route of that agent lands on the stage, except the stage itself and the interview conversation. A pending read
 * waits, a failed read opens, and a done, skipped or row-less agent is never gated.
 */

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const DM = "01a11635-d6e7-7c87-9f17-0000000000c1";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000c2";

const read = (state: OnboardingState | null, over: Partial<InterviewGateRead> = {}): InterviewGateRead => ({
  pending: false,
  failed: false,
  state,
  ...over,
});
const running = read({ status: "running", conversationId: DM, offered: false });

const agentScoped: AgentRoute[] = [
  { kind: "home" },
  { kind: "agent", botId: BOT },
  { kind: "new", botId: BOT },
  { kind: "scheduled", botId: BOT },
  { kind: "whatsapp", botId: BOT },
  { kind: "files", botId: BOT, root: null, ref: [] },
  { kind: "files", botId: BOT, root: "memory", ref: [] },
  { kind: "import", botId: BOT },
  { kind: "follow-ups", botId: BOT, id: null },
  { kind: "missions", botId: BOT, id: null },
  { kind: "chat", botId: BOT, chatId: OTHER },
  { kind: "chatById", chatId: OTHER },
];

describe("interviewGate", () => {
  it("sends every agent-scoped route to the stage while the interview runs", () => {
    for (const route of agentScoped) expect(interviewGate(route, running), route.kind).toBe("stage");
  });

  it("keeps the stage and the interview conversation open", () => {
    expect(interviewGate({ kind: "welcome", botId: BOT }, running)).toBe("open");
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: DM }, running)).toBe("open");
    expect(interviewGate({ kind: "chatById", chatId: DM }, running)).toBe("open");
  });

  it("is pending while the read is pending, for every gated route", () => {
    const pending = read(null, { pending: true });
    for (const route of agentScoped) expect(interviewGate(route, pending), route.kind).toBe("pending");
    // The stage decides on its own read; it never waits on the gate.
    expect(interviewGate({ kind: "welcome", botId: BOT }, pending)).toBe("open");
  });

  it("never gates on a failed read", () => {
    const failed = read(null, { failed: true });
    for (const route of agentScoped) expect(interviewGate(route, failed), route.kind).toBe("open");
  });

  it("never gates a done, skipped or row-less agent (D-18: the one-time offer stays)", () => {
    const ended: InterviewGateRead[] = [
      read({ status: "done", conversationId: DM, offered: false }),
      read({ status: "skipped", conversationId: DM, offered: false }),
      read({ status: null, conversationId: null, offered: true }),
      read({ status: null, conversationId: null, offered: false }),
      // 404: a team bot or someone else's agent (onboardingQuery reads it as null).
      read(null),
    ];
    for (const r of ended)
      for (const route of agentScoped) expect(interviewGate(route, r), `${r.state?.status}`).toBe("open");
  });

  it("follows the conversation the row names when /perfil restarts the interview elsewhere", () => {
    const moved = read({ status: "running", conversationId: OTHER, offered: false });
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: OTHER }, moved)).toBe("open");
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: DM }, moved)).toBe("stage");
  });

  it("D-20: a re-run after a confirmed profile never gates; the first interview (no profile yet) does", () => {
    const rerun = read({ status: "running", conversationId: DM, offered: false }, { hasProfile: true });
    for (const route of agentScoped) expect(interviewGate(route, rerun), route.kind).toBe("open");
    const first = read({ status: "running", conversationId: DM, offered: false }, { hasProfile: false });
    for (const route of agentScoped) expect(interviewGate(route, first), route.kind).toBe("stage");
  });

  it("gates every chat when a running row names no conversation", () => {
    const none = read({ status: "running", conversationId: null, offered: false });
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: DM }, none)).toBe("stage");
  });

  it("never decides viewer-wide pages, quick chat or unknown routes (the caller does not consult it for them)", () => {
    const viewerWide: AgentRoute[] = [
      { kind: "approvals" },
      { kind: "notices" },
      { kind: "public-replies" },
      { kind: "meetings", occurrenceId: null },
      { kind: "usage" },
      { kind: "quick" },
      { kind: "unknown" },
    ];
    for (const route of viewerWide) {
      expect(interviewGate(route, running), route.kind).toBe("open");
      expect(interviewGate(route, read(null, { pending: true })), route.kind).toBe("open");
    }
  });
});

describe("InterviewGateNotice", () => {
  it("says who is still getting to know the person, in the browser's language, with a link to the stage", () => {
    const en = renderToStaticMarkup(<InterviewGateNotice agentName="Nova" agentId={BOT} lang="en" />);
    expect(en).toContain('data-testid="interview-gate-notice"');
    expect(en).toContain('role="status"');
    expect(en).toMatch(/<span data-testid="interview-gate-agent">Nova<\/span> is still getting to know you/);
    expect(en).toContain("Finish the interview to use its other chats.");
    expect(en).toMatch(new RegExp(`<a[^>]*href="/agent/${BOT}/welcome"[^>]*>Continue the interview</a>`));
    // 44 px below 1024 (UI-SPEC touch targets).
    expect(en).toContain("max-lg:h-11");

    const es = renderToStaticMarkup(<InterviewGateNotice agentName="Nova" agentId={BOT} lang="es" />);
    expect(es).toMatch(/Nova<\/span> todavía te está conociendo/);
    expect(es).toContain("Termina la entrevista y tendrás el resto de sus chats.");
    expect(es).toContain(">Seguir la entrevista<");
  });

  it("renders the name as plain text and calls onContinue when given", () => {
    const html = renderToStaticMarkup(
      <InterviewGateNotice
        agentName={'<img src=x onerror="1">'}
        agentId={BOT}
        lang="en"
        onContinue={() => {}}
      />,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toMatch(
      /<button[^>]*data-testid="interview-gate-continue"[^>]*>Continue the interview<\/button>/,
    );
    expect(html).not.toContain("/welcome");
  });
});

describe("QuickChat while the chosen agent's interview runs (D-17)", () => {
  const AGENTS: PersonalAgentsResponse = {
    bots: [
      { id: BOT, name: "Nova", avatarUrl: null, color: "violet", status: "ready", dmId: DM, unreadChats: 0 },
    ],
    max: 3,
    canCreate: true,
  };
  const ME = {
    user: { id: "01a11635-d6e7-7c87-9f17-0000000000a1", name: "Sam", email: "sam@example.test" },
    organization: { id: "01a11635-d6e7-7c87-9f17-0000000000a2", name: "Acme" },
    sessionId: "s1",
  } as unknown as MeResponse;

  const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000d1";
  /** The owner's memory: no personal scope yet (so no profile), or a confirmed PROFILE.md there (D-20). */
  function renderQuick(
    onboarding: OnboardingState | "pending",
    { profile = false }: { profile?: boolean } = {},
  ) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(queryKeys.me, ME);
    qc.setQueryData(agentKeys.personal, AGENTS);
    if (onboarding !== "pending") qc.setQueryData(onboardingKeys.state(BOT), onboarding);
    qc.setQueryData(memoryKeys.scopes, {
      scopes: profile
        ? [
            {
              id: SCOPE,
              kind: "personal",
              label: "Nova",
              agentId: BOT,
              unitId: null,
              unitKind: null,
              viewerCan: [],
            },
          ]
        : [],
    });
    if (profile)
      qc.setQueryData(memoryKeys.file(SCOPE, PROFILE_FILE_NAME), { id: SCOPE, path: PROFILE_FILE_NAME });
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <QuickChat />
      </QueryClientProvider>,
    );
  }

  it("shows the notice instead of its composer", () => {
    const html = renderQuick({ status: "running", conversationId: DM, offered: false });
    expect(html).toContain('data-testid="interview-gate-notice"');
    expect(html).toContain('data-testid="quick-agent-picker"');
    expect(html).not.toContain('data-testid="composer"');
    // The compact form fits the 168 px card: no icon, the action still in view.
    const notice = html.slice(html.indexOf('data-testid="interview-gate-notice"'));
    expect(html).toMatch(/data-testid="interview-gate-notice"[^>]*data-compact="true"/);
    expect(notice).not.toContain("lucide-user-round");
    expect(notice).toContain('data-testid="interview-gate-continue"');
  });

  it("keeps today's view for a done, skipped or row-less agent", () => {
    for (const state of [
      { status: "done", conversationId: DM, offered: false },
      { status: "skipped", conversationId: DM, offered: false },
      { status: null, conversationId: null, offered: true },
    ] satisfies OnboardingState[]) {
      const html = renderQuick(state);
      expect(html).not.toContain("interview-gate-notice");
      expect(html).toContain('data-testid="composer"');
    }
  });

  it("D-20: keeps today's view while a /perfil re-run runs after a confirmed profile", () => {
    const html = renderQuick({ status: "running", conversationId: DM, offered: false }, { profile: true });
    expect(html).not.toContain("interview-gate-notice");
    expect(html).toContain('data-testid="composer"');
  });

  it("shows its loading state while the read is pending", () => {
    const html = renderQuick("pending");
    expect(html).not.toContain("interview-gate-notice");
    expect(html).toContain("Loading…");
  });
});
