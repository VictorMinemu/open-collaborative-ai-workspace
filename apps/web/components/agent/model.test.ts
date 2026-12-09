import { describe, expect, it } from "vitest";
import {
  agentChatPath,
  agentPath,
  LAST_AGENT_KEY,
  newAgentChatPath,
  newestChat,
  pickAgent,
  readLastAgent,
  resolveAgentRoute,
  writeLastAgent,
} from "./model";

const BOT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const CHAT = "7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e6f7";

/** UI-SPEC § Routes (D-01, U-10): ids in the URL are untrusted (T-07.23-18-02), so only uuids resolve. */
describe("resolveAgentRoute", () => {
  it("resolves the five section routes", () => {
    expect(resolveAgentRoute([])).toEqual({ kind: "home" });
    expect(resolveAgentRoute(undefined)).toEqual({ kind: "home" });
    expect(resolveAgentRoute([BOT])).toEqual({ kind: "agent", botId: BOT });
    expect(resolveAgentRoute([BOT, "c", CHAT])).toEqual({ kind: "chat", botId: BOT, chatId: CHAT });
    expect(resolveAgentRoute([BOT, "new"])).toEqual({ kind: "new", botId: BOT });
    expect(resolveAgentRoute(["c", CHAT])).toEqual({ kind: "chatById", chatId: CHAT });
  });

  it("answers unknown for anything else, and for ids that are not uuids", () => {
    expect(resolveAgentRoute(["nope"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "c"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "c", "x"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "new", "x"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "x", CHAT])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["c", "not-a-uuid"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["c", CHAT, "extra"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([`${BOT}x`])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["../etc", "c", CHAT])).toEqual({ kind: "unknown" });
  });

  it("decodes percent-encoded segments before checking them (Next hands them encoded)", () => {
    expect(resolveAgentRoute([encodeURIComponent(BOT)])).toEqual({ kind: "agent", botId: BOT });
    expect(resolveAgentRoute(["%E0%A4%A"])).toEqual({ kind: "unknown" });
  });

  it("builds the section's paths from ids", () => {
    expect(agentPath(BOT)).toBe(`/agent/${BOT}`);
    expect(agentChatPath(BOT, CHAT)).toBe(`/agent/${BOT}/c/${CHAT}`);
    expect(newAgentChatPath(BOT)).toBe(`/agent/${BOT}/new`);
  });
});

describe("pickAgent", () => {
  const a = { id: "a1", name: "Nova" };
  const b = { id: "b2", name: "atlas" };
  const c = { id: "c3", name: "Research" };

  it("returns the last-used agent when it is still one of the person's agents", () => {
    expect(pickAgent([a, b, c], "c3")).toBe(c);
  });

  it("else the first by name, case-insensitively", () => {
    expect(pickAgent([a, b, c], "gone")).toBe(b);
    expect(pickAgent([a, c], null)).toBe(a);
  });

  it("else null", () => {
    expect(pickAgent([], "a1")).toBeNull();
  });
});

describe("newestChat", () => {
  const row = (id: string, lastActivityAt: string) => ({ id, lastActivityAt });

  it("is the most recent activity across pinned and unpinned chats", () => {
    expect(
      newestChat([row("p", "2026-12-01T10:00:00.000Z")], [row("x", "2026-12-08T09:00:00.000Z")])?.id,
    ).toBe("x");
    expect(
      newestChat([row("p", "2026-12-09T10:00:00.000Z")], [row("x", "2026-12-08T09:00:00.000Z")])?.id,
    ).toBe("p");
  });

  it("is null without chats", () => {
    expect(newestChat([], [])).toBeNull();
  });
});

describe("last agent (ocw.agent.last)", () => {
  it("reads and writes a uuid through localStorage, and never throws without it", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    expect(readLastAgent(storage)).toBeNull();
    writeLastAgent(BOT, storage);
    expect(store.get(LAST_AGENT_KEY)).toBe(BOT);
    expect(readLastAgent(storage)).toBe(BOT);
    store.set(LAST_AGENT_KEY, "<script>");
    expect(readLastAgent(storage)).toBeNull();

    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(readLastAgent(broken)).toBeNull();
    expect(() => writeLastAgent(BOT, broken)).not.toThrow();
    expect(readLastAgent(undefined)).toBeNull();
  });
});
