import type { WorkSession } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentBar, stoppable } from "./agent-bar";

const P = "0190a0a0-0000-7000-8000-000000000001";
const turn = { expectedActivePromptId: P, expectedAttemptId: P };
const session = (over: Partial<WorkSession>) =>
  ({ id: P, status: "provisioning", queuedCount: 1, resuming: null, ...over }) as WorkSession;
const cut = (state: "continuing" | "queued", promptId: string | null = P) => ({
  state,
  until: null,
  detail: null,
  promptId,
});

it("says nothing of an agent for a session that only gets its process back (ADR-0210)", () => {
  const bar = (over: Partial<WorkSession>) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AgentBar session={session({ pendingApprovals: 0, ...over })} canInterrupt onView={() => {}} />
      </QueryClientProvider>,
    );
  expect(bar({ queuedCount: 0, resuming: cut("continuing", null) })).toBe("");
  expect(bar({ queuedCount: 1, resuming: cut("continuing", null) })).toContain("1 agent starting");
});

describe("what a person may stop (ADR-0207)", () => {
  it("the running turn, by its ids", () => {
    expect(stoppable(session({ status: "running" }), true, turn)).toBe(turn);
    expect(stoppable(session({ status: "running" }), true, undefined)).toBeNull();
    expect(stoppable(session({ status: "idle" }), true, turn)).toBeNull();
  });

  it("while the agent starts, the message that waits for it", () => {
    expect(stoppable(session({}), true, undefined)).toEqual({});
    expect(stoppable(session({ queuedCount: 0 }), true, undefined)).toBeNull();
    expect(stoppable(session({}), false, undefined)).toBeNull();
  });

  it("a cut turn that waits its place has one Stop, not two", () => {
    expect(stoppable(session({ resuming: cut("queued") }), true, undefined)).toBeNull();
    expect(stoppable(session({ resuming: cut("continuing") }), true, undefined)).toEqual({});
    expect(stoppable(session({ resuming: cut("queued", null) }), true, undefined)).toEqual({});
  });

  it("the bar shows Stop next to the agent that starts", () => {
    const bar = (over: Partial<WorkSession>) =>
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <AgentBar session={session(over)} canInterrupt onView={() => {}} />
        </QueryClientProvider>,
      );
    expect(bar({})).toContain("1 agent starting");
    expect(bar({})).toContain('data-testid="interrupt"');
    expect(bar({ queuedCount: 0 })).not.toContain('data-testid="interrupt"');
  });
});
