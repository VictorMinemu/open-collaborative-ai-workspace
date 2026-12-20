import { expect, it } from "vitest";
import { pickQuickAgent, QUICK_AGENT_KEY, quickEscape, windowQuick } from "@/lib/quick-chat";
import { resolveAgentRoute } from "./model";

it("recognizes only the intended bare route and well-formed mobile handoff", () => {
  expect(resolveAgentRoute(["quick"])).toEqual({ kind: "quick" });
  expect(resolveAgentRoute(["quick", "other"])).toEqual({ kind: "unknown" });
  const botId = "9783d00c-3030-422d-a154-2bbb7e12f33d";
  expect(resolveAgentRoute(["c", "new"], botId)).toEqual({ kind: "new", botId });
  expect(resolveAgentRoute(["c", "new"], "../other")).toEqual({ kind: "unknown" });
  expect(windowQuick("/agent/quick", "quick")).toBe(true);
  for (const path of ["/agent", "/agent/quick/else", "/chat/dm/id"])
    expect(windowQuick(path, "quick")).toBe(false);
  expect(windowQuick("/agent/quick", "1")).toBe(false);
});
it("recalls the quick picker independently and ignores disabled agents", () => {
  const bots = [
    { id: "1", name: "Alba", status: "ready" as const },
    { id: "2", name: "Zoe", status: "ready" as const },
    { id: "3", name: "Chris", status: "disabled" as const },
  ];
  expect(QUICK_AGENT_KEY).toBe("ocw.quick.agent");
  expect(pickQuickAgent(bots, "2")?.name).toBe("Zoe");
  expect(pickQuickAgent(bots, "3")?.name).toBe("Alba");
  expect(pickQuickAgent(bots.slice(2), null)).toBeNull();
});
it("lets popovers take the first Escape", () => {
  expect(quickEscape("Escape", false, false)).toBe(true);
  expect(quickEscape("Escape", true, false)).toBe(false);
  expect(quickEscape("Escape", false, true)).toBe(false);
  expect(quickEscape("Enter", false, false)).toBe(false);
});
