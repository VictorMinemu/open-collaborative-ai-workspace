import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  agentChatPath,
  agentEmptyCase,
  agentPath,
  chatTitle,
  createRefusal,
  LAST_AGENT_KEY,
  newAgentChatPath,
  newestChat,
  newestFirst,
  pickAgent,
  readLastAgent,
  resolveAgentRoute,
  rowTime,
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

describe("chatTitle (UI-SPEC § 5.5)", () => {
  it("reads New chat until the first exchange is titled, then the title", () => {
    expect(chatTitle({ title: "Plan the Q1 launch", titleSource: "pending" })).toBe("New chat");
    expect(chatTitle({ title: "Q1 launch plan", titleSource: "auto" })).toBe("Q1 launch plan");
    expect(chatTitle({ title: "Mine", titleSource: "user" })).toBe("Mine");
  });
});

describe("newestFirst", () => {
  const row = (id: string, lastActivityAt: string) => ({ id, lastActivityAt });

  it("merges pinned and unpinned rows, newest activity first, each id once", () => {
    const rows = newestFirst(
      [row("p", "2026-12-01T10:00:00.000Z")],
      [
        row("x", "2026-12-08T09:00:00.000Z"),
        row("p", "2026-12-01T10:00:00.000Z"),
        row("y", "2026-12-02T09:00:00.000Z"),
      ],
    );
    expect(rows.map((r) => r.id)).toEqual(["x", "y", "p"]);
  });
});

/** Local-time instants (the list reads the member's own day). */
const local = (y: number, m: number, d: number, h = 12, min = 0) =>
  new Date(y, m - 1, d, h, min).toISOString();

describe("rowTime (UI-SPEC § 4.3)", () => {
  const now = new Date(2026, 11, 9, 15, 30).getTime();

  it("shows the clock time today, the weekday in the previous 7 days, the date before, the year another year", () => {
    expect(rowTime(local(2026, 12, 9, 8, 5), now).short).toBe("8:05 AM");
    expect(rowTime(local(2026, 12, 7, 23), now).short).toBe("Mon");
    expect(rowTime(local(2026, 12, 2, 9), now).short).toBe("Wed");
    expect(rowTime(local(2026, 11, 12, 9), now).short).toBe("12 Nov");
    expect(rowTime(local(2025, 11, 12, 9), now).short).toBe("12 Nov 2025");
  });

  it("gives the full date and time for the tooltip and screen readers", () => {
    expect(rowTime(local(2026, 12, 9, 8, 5), now).full).toBe("Wednesday, December 9, 2026 at 8:05 AM");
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

/** UI-SPEC § 2.1: which "no agent" state the section shows. */
describe("agentEmptyCase", () => {
  it("is off when the organization allows no personal agents (a typed URL; the nav entry is hidden)", () => {
    expect(agentEmptyCase({ max: 0, permitted: true, refused: null })).toBe("off");
    expect(agentEmptyCase({ max: 0, permitted: false, refused: "denied" })).toBe("off");
  });

  it("is denied when bot.create_personal is denied for the person, or the API refused for that", () => {
    expect(agentEmptyCase({ max: 3, permitted: false, refused: null })).toBe("denied");
    expect(agentEmptyCase({ max: 3, permitted: true, refused: "denied" })).toBe("denied");
  });

  it("is cap when the create call answered the personal-agent limit", () => {
    expect(agentEmptyCase({ max: 3, permitted: true, refused: "cap" })).toBe("cap");
  });

  it("else create", () => {
    expect(agentEmptyCase({ max: 3, permitted: true, refused: null })).toBe("create");
  });
});

describe("createRefusal", () => {
  it("maps the API's cap and permission answers, and nothing else", () => {
    expect(createRefusal(new ApiRequestError(409, "personal_bot_limit", "limit"))).toBe("cap");
    expect(createRefusal(new ApiRequestError(400, "personal_bot_limit", "limit"))).toBe("cap");
    expect(createRefusal(new ApiRequestError(403, "forbidden", "no"))).toBe("denied");
    expect(createRefusal(new ApiRequestError(500, "internal", "boom"))).toBeNull();
    expect(createRefusal(new Error("network"))).toBeNull();
  });
});
