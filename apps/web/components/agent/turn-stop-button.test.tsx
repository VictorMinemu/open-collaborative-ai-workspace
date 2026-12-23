import type { AgentChatSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotActivityLive } from "@/components/browser/bot-activity";
import { type Typer, TypingIndicator, type TypingStop } from "@/components/chat/typing";
import * as media from "@/hooks/use-media-query";
import {
  agentKeys,
  putTurnStop,
  TURN_STOPPED_SHOWN_MS,
  type TurnStopEntry,
  type TurnStops,
  turnStopMutation,
} from "@/lib/agent-queries";
import { AgentChatHeader } from "./agent-chat-header";
import { canStopTurn, type StopViewer } from "./model";
import { TurnActivityLine } from "./turn-activity-line";
import { TurnStopButton } from "./turn-stop-button";

/**
 * 07.23-32 Task 1 (D-09, A3; UI-SPEC § 5.3): the owner stops the agent from the chat header and sees it stop. One POST
 * per press, no optimistic clear and no confirmation; "Stopping…" while it runs, "Stopped" for 3 s with "{Agent}
 * stopped." announced, a 409 (already finished) clears silently, an error toasts and the button returns. Static markup
 * in node; the stop state lives in the query cache (the button can unmount when the server's `agent.turn_stopped`
 * arrives before the HTTP answer, and the mutation's own callbacks still land).
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));

const NOVA = "00000000-0000-4000-8000-0000000000b1";
const CHAT = "00000000-0000-4000-8000-0000000000c1";
const E1 = "00000000-0000-4000-8000-0000000000e1";
const E2 = "00000000-0000-4000-8000-0000000000e2";
const TARGET = { eventId: E1, conversationId: CHAT, threadRootId: null, agentName: "Nova" };

const typer = (over: Partial<Typer> = {}): Typer => ({
  kind: "agent",
  id: NOVA,
  name: "Nova",
  threadRootId: null,
  eventId: E1,
  requesterUserId: null,
  expiresAt: Date.now() + 12_000,
  ...over,
});

function render(node: ReactNode, stops: Record<string, Partial<TurnStopEntry>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const seeded: TurnStops = Object.fromEntries(
    Object.entries(stops).map(([id, e]) => [
      id,
      { ...TARGET, eventId: id, phase: "pending", at: Date.now(), ...e } as TurnStopEntry,
    ]),
  );
  qc.setQueryData(agentKeys.turnStops, seeded);
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const stopButton = (html: string) => /<button\b[^>]*data-testid="turn-stop"[^>]*>/.exec(html)?.[0] ?? null;

describe("turnStopMutation: one POST, the state in the cache, no optimistic clear (A3)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const run = async (answer: () => Response) => {
    const fetch = vi.fn(async () => answer());
    vi.stubGlobal("fetch", fetch);
    const client = new QueryClient();
    const said: string[] = [];
    const seen: Array<string | undefined> = [];
    const options = turnStopMutation(client, TARGET, (text) => said.push(text));
    const mutation = client.getMutationCache().build(client, {
      ...options,
      onMutate: async (v) => {
        const r = await options.onMutate?.(v, undefined as never);
        seen.push(client.getQueryData<TurnStops>(agentKeys.turnStops)?.[E1]?.phase);
        return r;
      },
    });
    await mutation.execute(undefined).catch(() => {});
    return { fetch, said, seen, stops: client.getQueryData<TurnStops>(agentKeys.turnStops) ?? {} };
  };

  it("sends one POST to the turn's stop route, pending first, then stopped", async () => {
    const { fetch, said, seen, stops } = await run(() => json(200, { stopped: true, alreadyStopped: false }));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(new RegExp(`/api/v1/agent-turns/${E1}/stop$`));
    expect(init.method).toBe("POST");
    expect(seen).toEqual(["pending"]);
    expect(stops[E1]).toMatchObject({ phase: "stopped", conversationId: CHAT, agentName: "Nova" });
    expect(said).toEqual([]);
  });

  it("a stop someone else already made is a stop too", async () => {
    const { stops, said } = await run(() => json(200, { stopped: true, alreadyStopped: true }));
    expect(stops[E1]?.phase).toBe("stopped");
    expect(said).toEqual([]);
  });

  it("409 (the turn already finished) clears the line silently", async () => {
    const { stops, said } = await run(() =>
      json(409, { error: { code: "turn_done", message: "This turn already finished" } }),
    );
    expect(stops[E1]?.phase).toBe("done");
    expect(said).toEqual([]);
  });

  it("an error toasts and the button returns", async () => {
    for (const status of [403, 404, 500]) {
      const { stops, said } = await run(() => json(status, { error: { code: "x", message: "no" } }));
      expect(stops[E1]).toBeUndefined();
      expect(said).toEqual(["Couldn't stop Nova. Try again."]);
    }
  });

  it("putTurnStop keeps other turns", () => {
    const client = new QueryClient();
    putTurnStop(client, { ...TARGET, phase: "stopped", at: 1 });
    putTurnStop(client, { ...TARGET, eventId: E2, phase: "pending", at: 2 });
    putTurnStop(client, { eventId: E1, remove: true });
    expect(Object.keys(client.getQueryData<TurnStops>(agentKeys.turnStops) ?? {})).toEqual([E2]);
  });
});

describe("TurnStopButton (§ 5.3)", () => {
  it("idle: a neutral ghost button named Stop {Agent}, with the turn's event id, 44 px below 1024", () => {
    const html = render(<TurnStopButton target={TARGET} />);
    const button = stopButton(html);
    expect(button).not.toBeNull();
    expect(button).toContain('aria-label="Stop Nova"');
    expect(button).toContain(`data-event-id="${E1}"`);
    expect(button).toContain("max-lg:h-11");
    expect(button).not.toMatch(/disabled=""/);
    expect(button).not.toContain("destructive");
    expect(html).toContain(">Stop<");
  });

  it("pending: disabled, busy and Stopping… (a second press sends nothing)", () => {
    const html = render(<TurnStopButton target={TARGET} />, { [E1]: { phase: "pending" } });
    const button = stopButton(html);
    expect(button).toMatch(/disabled=""/);
    expect(button).toContain('aria-busy="true"');
    expect(html).toContain("Stopping…");
    expect(html).toContain("animate-spin");
  });

  it("stopped: Stopped for 3 s and the sentence for screen readers, no button", () => {
    const html = render(<TurnStopButton target={TARGET} />, { [E1]: { phase: "stopped" } });
    expect(stopButton(html)).toBeNull();
    expect(html).toContain('data-testid="turn-stopped"');
    expect(html).toContain("Stopped");
    expect(html).toMatch(/class="sr-only"[^>]*>Nova stopped\.</);
    const later = render(<TurnStopButton target={TARGET} />, {
      [E1]: { phase: "stopped", at: Date.now() - TURN_STOPPED_SHOWN_MS - 10 },
    });
    expect(later).toBe("");
  });

  it("already finished: nothing", () => {
    expect(render(<TurnStopButton target={TARGET} />, { [E1]: { phase: "done" } })).toBe("");
  });
});

describe("TurnActivityLine (§ 5.3)", () => {
  const agent = { name: "Nova", color: "violet" };

  it("≥ 768: Working… · Stop under the title, a polite status", () => {
    const html = render(
      <TurnActivityLine conversationId={CHAT} agent={agent} typers={[typer()]} canStop variant="line" />,
    );
    expect(html).toMatch(/<div[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="agent-activity"/);
    expect(html).toContain("Working…");
    expect(html).toContain("animate-pulse");
    expect(html).toContain("motion-reduce:animate-none");
    expect(html).toContain('data-variant="line"');
    expect(html).toMatch(/aria-hidden="true"[^>]*>·</);
    expect(stopButton(html)).toContain(`data-event-id="${E1}"`);
  });

  it("< 768: a 44 px strip with Stop at its end", () => {
    const html = render(
      <TurnActivityLine conversationId={CHAT} agent={agent} typers={[typer()]} canStop variant="strip" />,
    );
    expect(html).toContain('data-variant="strip"');
    expect(html).toMatch(/data-testid="agent-activity"[^>]*class="[^"]*\bh-11\b[^"]*\bborder-b\b/);
    expect(html).toContain("ml-auto");
    expect(html).not.toMatch(/aria-hidden="true"[^>]*>·</);
  });

  it("without the right to stop: Working… only", () => {
    const html = render(
      <TurnActivityLine
        conversationId={CHAT}
        agent={agent}
        typers={[typer()]}
        canStop={false}
        variant="line"
      />,
    );
    expect(html).toContain("Working…");
    expect(stopButton(html)).toBeNull();
  });

  it("nothing while idle, for a typer without a turn id, for a user, or another chat's stop", () => {
    const none = (typers: Typer[], stops = {}) =>
      render(
        <TurnActivityLine conversationId={CHAT} agent={agent} typers={typers} canStop variant="line" />,
        stops,
      );
    expect(none([])).toBe("");
    expect(none([typer({ eventId: null })])).toBe("");
    expect(none([typer({ kind: "user" })])).toBe("");
    expect(
      none([], { [E2]: { phase: "stopped", conversationId: "00000000-0000-4000-8000-0000000000c2" } }),
    ).toBe("");
  });

  it("stopping: the turn's line says Stopping…", () => {
    const html = render(
      <TurnActivityLine conversationId={CHAT} agent={agent} typers={[typer()]} canStop variant="line" />,
      { [E1]: { phase: "pending" } },
    );
    expect(html).toContain("Stopping…");
  });

  it("stopped: the typer is hidden at once and the line shows Stopped for 3 s, then goes", () => {
    const html = render(
      <TurnActivityLine conversationId={CHAT} agent={agent} typers={[typer()]} canStop variant="line" />,
      { [E1]: { phase: "stopped" } },
    );
    expect(html).not.toContain("Working…");
    expect(html).toContain("Nova stopped.");
    // The typer already left (agent.turn_stopped): the line stays for the stop's 3 s.
    const gone = render(
      <TurnActivityLine conversationId={CHAT} agent={agent} typers={[]} canStop variant="line" />,
      { [E1]: { phase: "stopped" } },
    );
    expect(gone).toContain("Nova stopped.");
  });

  it("already finished (409): the line clears silently", () => {
    const html = render(
      <TurnActivityLine conversationId={CHAT} agent={agent} typers={[typer()]} canStop variant="line" />,
      { [E1]: { phase: "done" } },
    );
    expect(html).toBe("");
  });
});

describe("the Agent chat header carries the activity line (§ 5.1)", () => {
  const chat: AgentChatSummary = {
    id: CHAT,
    agentId: NOVA,
    title: "Morning summary",
    titleSource: "agent",
    emoji: "calendar",
    pinnedAt: null,
    archived: false,
    lastActivityAt: "2026-12-09T08:00:00.000Z",
    unread: false,
    running: true,
    openedByAgent: false,
    isFirstChat: false,
  };
  const agent = { id: NOVA, name: "Nova", color: "violet" };

  it("while Nova works: Working… · Stop under the title (the owner may always stop)", () => {
    const html = render(<AgentChatHeader agent={agent} chat={chat} backHref={null} typers={[typer()]} />);
    expect(html).toMatch(/data-testid="agent-chat-header"[\s\S]*data-testid="agent-activity"/);
    expect(stopButton(html)).toContain('aria-label="Stop Nova"');
  });

  it("includes the phone Stop strip in the measured header above transient notifications", () => {
    const width = vi.spyOn(media, "useMediaQuery").mockReturnValue(false);
    try {
      const html = render(<AgentChatHeader agent={agent} chat={chat} backHref="/agent" typers={[typer()]} />);
      const header = html.match(/<header\b[^>]*data-testid="agent-chat-header"[\s\S]*?<\/header>/u)?.[0];
      expect(header).toContain('data-variant="strip"');
      expect(header).toContain('data-testid="turn-stop"');
    } finally {
      width.mockRestore();
    }
  });

  it("idle: no activity line", () => {
    const html = render(<AgentChatHeader agent={agent} chat={chat} backHref={null} typers={[]} />);
    expect(html).not.toContain("agent-activity");
  });
});

describe("Stop outside the Agent section (Task 2, § 8)", () => {
  const ME = "00000000-0000-4000-8000-0000000000a1";
  const OTHER = "00000000-0000-4000-8000-0000000000a3";
  const TARA = "00000000-0000-4000-8000-0000000000b3";
  const CHANNEL = "00000000-0000-4000-8000-0000000000d1";
  const ROOT = "00000000-0000-4000-8000-0000000000d2";
  const tara = typer({ id: TARA, name: "Tara", eventId: E1, requesterUserId: ME });
  const stopFor = (viewer: StopViewer, over: Partial<TypingStop> = {}): TypingStop => ({
    conversationId: CHANNEL,
    threadRootId: null,
    canStop: (t) => canStopTurn(t, viewer),
    ...over,
  });
  const line = (typers: Typer[], stop?: TypingStop, stops: Record<string, Partial<TurnStopEntry>> = {}) =>
    render(<TypingIndicator typers={typers} inThreadHint {...(stop ? { stop } : {})} />, stops);
  const stopButtons = (html: string) => html.match(/<button\b[^>]*data-testid="turn-stop"[^>]*>/g) ?? [];

  it("uses the private composer column and replaces typing only for the matching live turn", () => {
    const privateLine = (who: Typer, live: { agentId: string; eventId: string }[]) =>
      render(
        <TypingIndicator typers={[who]} privateChat={{ live, inset: "mx-auto w-full max-w-3xl px-3" }} />,
      );
    const fallback = privateLine(tara, []);
    expect(fallback).toContain("Tara is typing");
    expect(fallback).toContain("mx-auto w-full max-w-3xl px-3");
    expect(fallback).not.toContain("sm:px-5");
    const live = [{ agentId: TARA, eventId: E1 }];
    expect(privateLine(tara, live)).not.toContain("is typing");
    expect(privateLine({ ...tara, eventId: null }, live)).not.toContain("is typing");
    expect(privateLine({ ...tara, eventId: E2 }, live)).toContain("Tara is typing");
    expect(privateLine({ ...tara, kind: "user" }, live)).toContain("Tara is typing");
    expect(privateLine(typer({ eventId: null }), live)).toContain("Nova is typing");
  });

  it("names the agent in live announcements while the private row already shows its author", () => {
    const out = render(
      <BotActivityLive bot="Tara" phrase="using the connector list" step={1} authorVisible />,
    );
    expect(out).toMatch(/data-testid="bot-activity-live"[^>]*>Using the connector list/);
    expect(out).toMatch(/data-testid="bot-activity-announce"[^>]*>Tara is using the connector list/);
  });

  it("the starter sees Tara is typing… · Stop", () => {
    const html = line([tara], stopFor({ meId: ME }));
    expect(html).toContain('data-testid="typing-indicator"');
    expect(html).toContain("Tara is typing");
    expect(html).toMatch(/aria-hidden="true"[^>]*>·</);
    expect(stopButtons(html)).toHaveLength(1);
    expect(stopButtons(html)[0]).toContain('aria-label="Stop Tara"');
    expect(stopButtons(html)[0]).toContain(`data-event-id="${E1}"`);
  });

  it("a channel moderator sees Stop too; another member sees only the typing", () => {
    expect(stopButtons(line([tara], stopFor({ meId: OTHER, canModerate: true })))).toHaveLength(1);
    const html = line([tara], stopFor({ meId: OTHER }));
    expect(html).toContain("Tara is typing");
    expect(stopButtons(html)).toHaveLength(0);
  });

  it("two agents typing: one Stop per agent the viewer may stop, each named", () => {
    const nova = typer({ eventId: E2, requesterUserId: ME });
    const html = line([tara, nova], stopFor({ meId: ME }));
    expect(html).toContain("Tara and Nova are typing");
    expect(stopButtons(html).map((b) => /aria-label="([^"]+)"/.exec(b)?.[1])).toEqual([
      "Stop Tara",
      "Stop Nova",
    ]);
    const onlyTara = line([tara, typer({ eventId: E2, requesterUserId: OTHER })], stopFor({ meId: ME }));
    expect(stopButtons(onlyTara)).toHaveLength(1);
  });

  it("grows the typing row and Stop to 44 px on a phone only when a visible Stop needs it", () => {
    const html = line([tara], stopFor({ meId: ME }));
    expect(html).toMatch(/data-testid="typing-indicator"[^>]*class="[^"]*\bmin-h-6\b[^"]*max-lg:min-h-11/);
    const button = stopButtons(html)[0] ?? "";
    expect(button).toContain("max-lg:h-11");
    expect(button).not.toContain("max-lg:after:absolute");
    const passive = line([tara], stopFor({ meId: OTHER }));
    expect(passive).toContain("min-h-6");
    expect(passive).not.toContain("max-lg:min-h-11");
  });

  it("a turn with a live activity row keeps its Stop there (never both)", () => {
    expect(stopButtons(line([tara], stopFor({ meId: ME }, { onLiveRow: new Set([E1]) })))).toHaveLength(0);
  });

  it("the Agent section's typing line has no Stop (the header carries it)", () => {
    const html = line([tara]);
    expect(html).toContain("Tara is typing");
    expect(stopButtons(html)).toHaveLength(0);
  });

  it("a thread's typer is stopped from the thread, not from the channel's line", () => {
    const inThread = typer({ id: TARA, name: "Tara", eventId: E1, requesterUserId: ME, threadRootId: ROOT });
    expect(stopButtons(line([inThread], stopFor({ meId: ME })))).toHaveLength(0);
    expect(stopButtons(line([inThread], stopFor({ meId: ME }, { threadRootId: ROOT })))).toHaveLength(1);
  });

  it("stopping and stopped: the typer hides at once and the line shows Stopped for 3 s", () => {
    const pending = line([tara], stopFor({ meId: ME }), {
      [E1]: { phase: "pending", conversationId: CHANNEL, agentName: "Tara" },
    });
    expect(pending).toContain("Stopping…");
    const stopped = line([tara], stopFor({ meId: ME }), {
      [E1]: { phase: "stopped", conversationId: CHANNEL, agentName: "Tara" },
    });
    expect(stopped).not.toContain("is typing");
    expect(stopped).toContain("Tara stopped.");
    const done = line([tara], stopFor({ meId: ME }), {
      [E1]: { phase: "done", conversationId: CHANNEL, agentName: "Tara" },
    });
    expect(done).not.toContain("is typing");
    expect(stopButtons(done)).toHaveLength(0);
  });

  it("the live activity row: Stop after the live phrase, only when offered", () => {
    const target = { eventId: E1, conversationId: CHANNEL, threadRootId: null, agentName: "Tara" };
    const html = render(<BotActivityLive bot="Tara" phrase="running a command" step={2} stop={target} />);
    expect(html).toMatch(/data-testid="bot-activity-live"[\s\S]*>·<[\s\S]*data-testid="turn-stop"/);
    expect(stopButtons(html)[0]).toContain('aria-label="Stop Tara"');
    const none = render(<BotActivityLive bot="Tara" phrase="running a command" step={2} />);
    expect(stopButtons(none)).toHaveLength(0);
  });
});
