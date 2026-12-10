import type { AgentTypingEvent } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { agentTyper, type Typer, touchTypers, withoutTurn } from "./typing";

/**
 * 07.23-32 (D-09, R7; UI-SPEC § 5.3): the typing state keeps the running turn of an agent (`eventId`) and the person
 * who started it (`requesterUserId`) from `agent.typing`, so the web can offer Stop, and drops that typer at once on
 * `agent.turn_stopped`. Pure reducers; `useTypers` only holds them in state.
 */

const NOVA = "00000000-0000-4000-8000-0000000000b1";
const SCOUT = "00000000-0000-4000-8000-0000000000b2";
const SAM = "00000000-0000-4000-8000-0000000000a2";
const E1 = "00000000-0000-4000-8000-0000000000e1";
const E2 = "00000000-0000-4000-8000-0000000000e2";

const typing = (over: Partial<AgentTypingEvent> = {}): AgentTypingEvent => ({
  agentId: NOVA,
  displayName: "Nova",
  avatarUrl: null,
  threadRootId: null,
  ...over,
});

describe("agentTyper", () => {
  it("keeps the turn's event id and the person who started it", () => {
    expect(agentTyper(typing({ eventId: E1, requesterUserId: SAM }))).toEqual({
      kind: "agent",
      id: NOVA,
      name: "Nova",
      threadRootId: null,
      eventId: E1,
      requesterUserId: SAM,
    });
  });

  it("an older server's typing has neither (no Stop then)", () => {
    expect(agentTyper(typing({ threadRootId: E2 }))).toEqual({
      kind: "agent",
      id: NOVA,
      name: "Nova",
      threadRootId: E2,
      eventId: null,
      requesterUserId: null,
    });
  });
});

describe("touchTypers / withoutTurn", () => {
  const NOW = 1_000_000;

  it("a new typing of the same agent replaces its entry and moves it to its latest turn", () => {
    let typers: Typer[] = [];
    typers = touchTypers(typers, agentTyper(typing({ eventId: E1, requesterUserId: SAM })), NOW);
    typers = touchTypers(typers, agentTyper(typing({ eventId: E2 })), NOW + 500);
    expect(typers).toHaveLength(1);
    expect(typers[0]).toMatchObject({
      id: NOVA,
      eventId: E2,
      requesterUserId: null,
      expiresAt: NOW + 500 + 12_000,
    });
  });

  it("agent.turn_stopped drops that turn's typer at once and keeps the others", () => {
    let typers: Typer[] = [];
    typers = touchTypers(typers, agentTyper(typing({ eventId: E1 })), NOW);
    typers = touchTypers(
      typers,
      agentTyper(typing({ agentId: SCOUT, displayName: "Scout", eventId: E2 })),
      NOW,
    );
    typers = touchTypers(typers, { kind: "user", id: SAM, name: "Sam", threadRootId: null }, NOW);
    const after = withoutTurn(typers, E1);
    expect(after.map((t) => t.id)).toEqual([SCOUT, SAM]);
  });

  it("an unknown turn leaves the same array (no re-render)", () => {
    const typers = touchTypers([], agentTyper(typing({ eventId: E1 })), NOW);
    expect(withoutTurn(typers, E2)).toBe(typers);
  });
});
