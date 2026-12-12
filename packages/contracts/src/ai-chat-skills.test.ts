import { describe, expect, it } from "vitest";
import { AiChatTools, AiToolState, aiToolStates } from "./index";

describe("the AI chat Skills toggle (07.27 D-61)", () => {
  it("AiChatTools without skills parses and means off (D-61)", () => {
    expect(AiChatTools.parse({ web: true })).toEqual({ web: true });
    expect(AiChatTools.parse({ web: true }).skills).toBeUndefined();
    expect(AiChatTools.parse({ web: false, skills: true })).toEqual({ web: false, skills: true });
    expect(AiChatTools.safeParse({ web: true, skills: "on" }).success).toBe(false);
  });

  it("aiToolStates with no skills argument still returns skills not_available_yet", () => {
    const web = { reason: null, on: true } as const;
    // The 07.26 output, byte for byte.
    expect(JSON.stringify(aiToolStates(web))).toBe(
      JSON.stringify([
        { key: "web", label: "Web search", enabled: true, available: true, reason: null },
        {
          key: "companyKnowledge",
          label: "Company knowledge",
          enabled: false,
          available: false,
          reason: "not_available_yet",
        },
        { key: "mcp", label: "MCP", enabled: false, available: false, reason: "not_available_yet" },
        { key: "skills", label: "Skills", enabled: false, available: false, reason: "not_available_yet" },
      ]),
    );
  });

  it("aiToolStates with skills available returns skillsCount and shared", () => {
    const web = { reason: null, on: false } as const;
    const on = aiToolStates(web, { reason: null, on: true, count: 3, shared: true });
    const skills = on.find((s) => s.key === "skills");
    expect(skills).toEqual({
      key: "skills",
      label: "Skills",
      enabled: true,
      available: true,
      reason: null,
      skillsCount: 3,
      shared: true,
    });
    expect(AiToolState.parse(skills)).toEqual(skills);
    expect(on.map((s) => s.key)).toEqual(["web", "companyKnowledge", "mcp", "skills"]);
    const off = aiToolStates(web, { reason: null, on: false, count: 0, shared: false });
    expect(off.at(-1)).toMatchObject({
      enabled: false,
      available: true,
      reason: null,
      skillsCount: 0,
      shared: false,
    });
    const denied = aiToolStates(web, { reason: "disabled_by_org", on: true, count: 3, shared: false });
    expect(denied.at(-1)).toMatchObject({ enabled: false, available: false, reason: "disabled_by_org" });
    expect(AiToolState.safeParse({ ...skills, skillsCount: -1 }).success).toBe(false);
  });
});
