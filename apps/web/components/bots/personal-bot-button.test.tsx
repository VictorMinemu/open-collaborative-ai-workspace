import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { queryKeys } from "@/lib/queries";
import { openCreatedPersonalAgent } from "./personal-bot-button";

/**
 * `PersonalBotButton` (the `/chat/ai` empty state's "Create your personal bot") lands in the Agent section (07.23,
 * D-01, UI-SPEC § Entry points): after the create call, the personal agents list is refreshed and `/me` invalidated
 * before the URL changes, so the section never flashes a missing agent; then `/agent/<botId>/c/<dmId>`.
 */

const BOT = "00000000-0000-4000-8000-0000000000a1";
const DM = "00000000-0000-4000-8000-0000000000d1";
const created = { agent: { id: BOT, name: "Archie" }, dmId: DM };

describe("openCreatedPersonalAgent (07.23, D-01)", () => {
  it("opens the new agent's first chat in the Agent section, never the old DM route", async () => {
    const qc = new QueryClient();
    const navigate = vi.fn();
    await openCreatedPersonalAgent(qc, navigate, created);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`/agent/${BOT}/c/${DM}`);
  });

  it("navigates only after the personal agents are refreshed and /me is invalidated", async () => {
    const qc = new QueryClient();
    const order: string[] = [];
    let release: () => void = () => {};
    const refetched = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refetch = vi.spyOn(qc, "refetchQueries").mockImplementation(async (filters) => {
      order.push(`refetch:${JSON.stringify(filters?.queryKey)}`);
      await refetched;
    });
    const invalidate = vi.spyOn(qc, "invalidateQueries").mockImplementation(async (filters) => {
      order.push(`invalidate:${JSON.stringify(filters?.queryKey)}`);
    });
    const navigate = vi.fn(() => order.push("navigate"));

    const done = openCreatedPersonalAgent(qc, navigate, created);
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
    release();
    await done;

    expect(refetch).toHaveBeenCalledWith({ queryKey: agentKeys.personal });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.me });
    expect(order.at(-1)).toBe("navigate");
  });

  it("encodes the ids as path segments", async () => {
    const navigate = vi.fn();
    await openCreatedPersonalAgent(new QueryClient(), navigate, {
      agent: { id: "a/b", name: "X" },
      dmId: "c?d",
    });
    expect(navigate).toHaveBeenCalledWith("/agent/a%2Fb/c/c%3Fd");
  });
});
