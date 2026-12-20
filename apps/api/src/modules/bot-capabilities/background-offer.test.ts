import {
  BACKGROUND_TOOLS,
  BUILTIN_TOOLS as T,
  TURN_CATALOG_TOOLS_MAX,
  TURN_PLATFORM_RESERVE,
  TURN_TOOLS_MAX,
  TurnToolFlags,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { backgroundOffer, inheritHelperTools, type OfferContext } from "./background-offer";
import { PLATFORM_RESERVE_TOOLS } from "./turn-policy";

const root: OfferContext = { origin: "task", offer: "control", mission: true, helpers: true, ordinary: true };
describe("server offered background tools", () => {
  it("keeps the seven reserved names and a full catalog within the existing provider limit", () => {
    expect(BACKGROUND_TOOLS).toEqual([
      T.missionPropose,
      T.missionProgress,
      T.subagentLaunch,
      T.subagentList,
      T.subagentSend,
      T.subagentStop,
      T.subagentResult,
    ]);
    for (const name of BACKGROUND_TOOLS) expect(PLATFORM_RESERVE_TOOLS.has(name)).toBe(true);
    expect(PLATFORM_RESERVE_TOOLS.size).toBe(TURN_PLATFORM_RESERVE);
    const granted = Array.from({ length: TURN_CATALOG_TOOLS_MAX }, (_, i) => `granted_${i}`);
    expect([...granted, ...PLATFORM_RESERVE_TOOLS]).toHaveLength(TURN_TOOLS_MAX);
    expect(TURN_TOOLS_MAX).toBe(128);
  });
  it("prevents delegating through an offer to view, alternate origin, consult or research task", () => {
    expect(backgroundOffer(root)).toEqual(BACKGROUND_TOOLS.slice(1, 6));
    expect(backgroundOffer({ ...root, helpers: false })).toEqual([T.missionProgress]);
    expect(backgroundOffer({ ...root, mission: false })).toEqual(BACKGROUND_TOOLS.slice(2, 6));
    expect(backgroundOffer({ ...root, mission: false, helpers: false })).toEqual([]);
    expect(backgroundOffer({ ...root, offer: "view" })).toEqual([]);
    expect(backgroundOffer({ ...root, ordinary: false })).toEqual([]);
    for (const origin of [
      "automation",
      "consult",
      "work_session",
      "automation_item",
      "question_answer",
      "onboarding",
      "import",
    ] as const)
      expect(backgroundOffer({ ...root, origin })).toEqual([]);
    for (const origin of ["mention", "reply_mode"] as const)
      expect(backgroundOffer({ ...root, origin, offer: "start" })).toEqual([T.missionPropose]);
  });
  it("intersects flags and drops every control, even if the same names were granted on both sides", () => {
    const flags = TurnToolFlags.parse({ untrustedOutput: false, sideEffecting: false });
    const parent = {
      tools: [
        ...BACKGROUND_TOOLS,
        T.browserOpen,
        T.taskContinue,
        T.sandboxExec,
        T.agentCard,
        T.consultAgent,
        T.ocwWebRead,
        T.ocwWebSearch,
        T.connectorCall,
      ],
      toolFlags: {
        [T.ocwWebRead]: { ...flags, approval: "always", untrustedOutput: true },
        [T.ocwWebSearch]: flags,
      },
    };
    const tools = [...parent.tools.filter((n) => n !== T.ocwWebSearch), T.memoryRead];
    const live = {
      tools,
      toolFlags: Object.fromEntries(tools.map((t) => [t, flags])),
      connectorTools: new Set<string>(),
    };
    const helper = inheritHelperTools(parent, live);
    if (!helper) throw new Error("No offer");
    expect(helper.tools).toEqual([T.ocwWebRead, T.subagentResult]);
    expect(helper.toolFlags[T.ocwWebRead]).toMatchObject({ untrustedOutput: true, approval: "always" });
    expect(inheritHelperTools(parent, live, T.ocwWebSearch)).toBeNull();
  });
});
