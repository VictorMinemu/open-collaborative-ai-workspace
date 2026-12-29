import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  agentChatPath,
  agentEmptyCase,
  agentPath,
  approvalsPath,
  canStopTurn,
  chatTitle,
  createRefusal,
  followUpsPath,
  importPath,
  LAST_AGENT_KEY,
  missionsPath,
  newAgentChatPath,
  newestChat,
  newestFirst,
  noticesPath,
  pickAgent,
  readLastAgent,
  resolveAgentRoute,
  rowAccessibleName,
  rowTime,
  scheduledPath,
  splitPinned,
  welcomePath,
  whatsappEntryVisible,
  whatsappPath,
  writeLastAgent,
} from "./model";

it("round trips background lists and stable detail ids, rejecting malformed or extra path segments", () => {
  const id = "5719d03a-2247-4e5b-90f1-a10369c05652";
  for (const [kind, path] of [
    ["follow-ups", followUpsPath],
    ["missions", missionsPath],
  ] as const) {
    for (const item of [null, id]) {
      const p = path(BOT, item);
      expect(p).toBe(`/agent/${BOT}/${kind}${item ? `/${item}` : ""}`);
      expect(resolveAgentRoute(p.split("/").slice(2))).toEqual({ kind, botId: BOT, id: item });
    }
    for (const rest of [["%xx"], ["/"], [".."], ["name"], [id, "extra"]])
      expect(resolveAgentRoute([BOT, kind, ...rest])).toEqual({ kind: "unknown" });
  }
});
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

  /** 07.24-06 Task 3 (D-01, D-20; UI-SPEC § Routes): the three fixed pages resolve before the bot-id branch. */
  it("/agent/approvals → approvals; /agent/notices → notices", () => {
    expect(resolveAgentRoute(["approvals"])).toEqual({ kind: "approvals" });
    expect(resolveAgentRoute(["notices"])).toEqual({ kind: "notices" });
  });

  it("/agent/<botId>/scheduled → scheduled with botId, matched before the id branch", () => {
    expect(resolveAgentRoute([BOT, "scheduled"])).toEqual({ kind: "scheduled", botId: BOT });
    expect(resolveAgentRoute([encodeURIComponent(BOT), "scheduled"])).toEqual({
      kind: "scheduled",
      botId: BOT,
    });
    expect(resolveAgentRoute(["not-a-uuid", "scheduled"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["scheduled"])).toEqual({ kind: "unknown" });
  });

  /** Phase 34 (D-02, UI-SPEC § 4.1): the member's WhatsApp page, one per agent. */
  it("/agent/<botId>/whatsapp → whatsapp with botId; whatsappPath builds it", () => {
    expect(resolveAgentRoute([BOT, "whatsapp"])).toEqual({ kind: "whatsapp", botId: BOT });
    expect(resolveAgentRoute([encodeURIComponent(BOT), "whatsapp"])).toEqual({
      kind: "whatsapp",
      botId: BOT,
    });
    expect(resolveAgentRoute(["not-a-uuid", "whatsapp"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["whatsapp"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "whatsapp", "x"])).toEqual({ kind: "unknown" });
    expect(whatsappPath(BOT)).toBe(`/agent/${BOT}/whatsapp`);
    expect(resolveAgentRoute(whatsappPath(BOT).split("/").slice(2))).toEqual({
      kind: "whatsapp",
      botId: BOT,
    });
  });

  /** Phase 35 (D-01, UI-SPEC § 1): the onboarding stage, one per agent, outside the list and chat panes. */
  it("/agent/<botId>/welcome → welcome with botId; welcomePath builds and encodes it", () => {
    expect(resolveAgentRoute([BOT, "welcome"])).toEqual({ kind: "welcome", botId: BOT });
    expect(resolveAgentRoute([encodeURIComponent(BOT), "welcome"])).toEqual({ kind: "welcome", botId: BOT });
    expect(resolveAgentRoute([BOT, "welcome", "x"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["welcome"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["not-a-uuid", "welcome"])).toEqual({ kind: "unknown" });
    expect(welcomePath(BOT)).toBe(`/agent/${BOT}/welcome`);
    expect(welcomePath("a b")).toBe("/agent/a%20b/welcome");
    expect(resolveAgentRoute(welcomePath(BOT).split("/").slice(2))).toEqual({ kind: "welcome", botId: BOT });
  });

  it("shows WhatsApp when the switch is on and allowed, or while a link exists (to Disconnect)", () => {
    expect(whatsappEntryVisible(undefined)).toBe(false);
    expect(whatsappEntryVisible({ enabled: true, allowed: true, link: null })).toBe(true);
    expect(whatsappEntryVisible({ enabled: false, allowed: true, link: null })).toBe(false);
    expect(whatsappEntryVisible({ enabled: true, allowed: false, link: null })).toBe(false);
    expect(whatsappEntryVisible({ enabled: false, allowed: false, link: { status: "connected" } })).toBe(
      true,
    );
    expect(whatsappEntryVisible({ enabled: false, allowed: true, link: { status: "disconnected" } })).toBe(
      false,
    );
  });

  it("anything else around the fixed pages stays unknown", () => {
    expect(resolveAgentRoute([BOT, "other"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "scheduled", "x"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["approvals", "x"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["notices", CHAT])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "approvals"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["Approvals"])).toEqual({ kind: "unknown" });
  });

  it("builds the fixed pages' paths", () => {
    expect(approvalsPath).toBe("/agent/approvals");
    expect(noticesPath).toBe("/agent/notices");
    expect(scheduledPath(BOT)).toBe(`/agent/${BOT}/scheduled`);
  });

  /** 07.25-11 Task 2 (D-01, D-24; UI-SPEC § Routes, R1): the Files page and its roots, after scheduled. */
  it("files routes resolve only in the botId branch", () => {
    expect(resolveAgentRoute([BOT, "files"])).toEqual({ kind: "files", botId: BOT, root: null, ref: [] });
    expect(resolveAgentRoute([BOT, "files", "sandbox", "reports", "q3.md"])).toEqual({
      kind: "files",
      botId: BOT,
      root: "sandbox",
      ref: ["reports", "q3.md"],
    });
    expect(resolveAgentRoute([BOT, "files", "sandbox", "q3%20final.md"])).toEqual({
      kind: "files",
      botId: BOT,
      root: "sandbox",
      ref: ["q3 final.md"],
    });
    for (const root of ["memory", "uploads", "saved"] as const) {
      expect(resolveAgentRoute([BOT, "files", root])).toEqual({ kind: "files", botId: BOT, root, ref: [] });
    }
    expect(resolveAgentRoute([encodeURIComponent(BOT), "files"])).toEqual({
      kind: "files",
      botId: BOT,
      root: null,
      ref: [],
    });
    expect(resolveAgentRoute(["files"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "files", "other"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "files", "attachment", CHAT])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "files", "Sandbox"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["c", "files"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["not-a-uuid", "files"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "files", "sandbox", "%E0%A4%A"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "Files"])).toEqual({ kind: "unknown" });
  });

  /** 07.26-09 Task 1 (D-18; UI-SPEC R1, CD-1): the Import page, a literal segment after the bot id. */
  it("resolveAgentRoute([BOT, 'import']) is { kind: 'import', botId: BOT }", () => {
    expect(resolveAgentRoute([BOT, "import"])).toEqual({ kind: "import", botId: BOT });
    expect(resolveAgentRoute([encodeURIComponent(BOT), "import"])).toEqual({ kind: "import", botId: BOT });
    expect(resolveAgentRoute([BOT, "import", "x"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["not-a-uuid", "import"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute(["import"])).toEqual({ kind: "unknown" });
    expect(resolveAgentRoute([BOT, "Import"])).toEqual({ kind: "unknown" });
  });

  it("importPath(BOT, { source: 'chatgpt', id: I1 }) round-trips", () => {
    const I1 = "5c2d0b7e-1f3a-4b6c-8d9e-0a1b2c3d4e5f";
    const href = importPath(BOT, { source: "chatgpt", id: I1 });
    const [path = "", query = ""] = href.split("?");
    expect(path).toBe(`/agent/${BOT}/import`);
    expect(resolveAgentRoute(path.split("/").slice(2))).toEqual({ kind: "import", botId: BOT });
    const params = new URLSearchParams(query);
    expect(params.get("source")).toBe("chatgpt");
    expect(params.get("id")).toBe(I1);
    expect(importPath(BOT)).toBe(`/agent/${BOT}/import`);
    expect(importPath(BOT)).not.toContain("?");
    expect(importPath(BOT, { id: I1 })).toBe(`/agent/${BOT}/import?id=${I1}`);
    expect(importPath(BOT, { source: "chatgpt" })).toBe(`/agent/${BOT}/import?source=chatgpt`);
    // Values are URL-encoded: a hostile value never adds a parameter or leaves the path.
    const odd = importPath(BOT, { source: "a&id=x#y" });
    expect(new URLSearchParams(odd.split("?")[1]).get("source")).toBe("a&id=x#y");
    expect(new URLSearchParams(odd.split("?")[1]).get("id")).toBeNull();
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

  it("the agent's DM (its first chat) keeps reading its title while it waits for the person's first post", () => {
    expect(chatTitle({ title: "First chat", titleSource: "pending", isFirstChat: true })).toBe("First chat");
    expect(chatTitle({ title: "Plan the Q1", titleSource: "pending", isFirstChat: false })).toBe("New chat");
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

describe("splitPinned (UI-SPEC § 4.1)", () => {
  const row = (id: string, pinnedAt: string | null) => ({ id, pinnedAt });

  it("takes the pinned rows out, newest pin first, and keeps the rest in their order", () => {
    const { pinned, rest } = splitPinned([
      row("a", null),
      row("p1", "2026-12-01T10:00:00.000Z"),
      row("b", null),
      row("p2", "2026-12-08T10:00:00.000Z"),
      row("c", null),
      row("p3", "2026-12-05T10:00:00.000Z"),
    ]);
    expect(pinned.map((r) => r.id)).toEqual(["p2", "p3", "p1"]);
    expect(rest.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("gives no Pinned rows when nothing is pinned, and does not touch its input", () => {
    const input = [row("a", null), row("b", null)];
    expect(splitPinned(input)).toEqual({ pinned: [], rest: input });
    expect(splitPinned([])).toEqual({ pinned: [], rest: [] });
    const both = [row("x", "2026-12-01T10:00:00.000Z"), row("y", "2026-12-02T10:00:00.000Z")];
    splitPinned(both);
    expect(both.map((r) => r.id)).toEqual(["x", "y"]);
  });
});

describe("rowAccessibleName (UI-SPEC § 4.3, N5)", () => {
  const full = "Tuesday, December 8, 2026 at 9:12 AM";
  const row = (over: Partial<{ unread: boolean; running: boolean; pinnedAt: string | null }> = {}) => ({
    title: "Q1 plan",
    titleSource: "user",
    unread: false,
    running: false,
    pinnedAt: null,
    ...over,
  });

  it("is the title and the full time for a read row", () => {
    expect(rowAccessibleName(row(), full)).toBe(`Q1 plan, ${full}`);
  });

  it("says unread and pinned in that order", () => {
    expect(rowAccessibleName(row({ unread: true, pinnedAt: "2026-12-01T10:00:00.000Z" }), full)).toBe(
      `Q1 plan, unread, pinned, ${full}`,
    );
  });

  it("says working instead of unread while a turn runs (one dot, one word)", () => {
    expect(rowAccessibleName(row({ unread: true, running: true }), full)).toBe(`Q1 plan, working, ${full}`);
    expect(rowAccessibleName(row({ running: true, pinnedAt: "2026-12-01T10:00:00.000Z" }), full)).toBe(
      `Q1 plan, working, pinned, ${full}`,
    );
  });

  it('names a chat waiting for its automatic title "New chat", as the row shows it', () => {
    expect(rowAccessibleName({ ...row(), title: "", titleSource: "pending" }, full)).toBe(
      `New chat, ${full}`,
    );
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

/** UI-SPEC § 5.3 (D-09, A3): who sees Stop. Presentation only (T-07.23-32-01): the API decides every press again. */
describe("canStopTurn", () => {
  const ME = "00000000-0000-4000-8000-0000000000a1";
  const SAM = "00000000-0000-4000-8000-0000000000a2";
  const EVENT = "00000000-0000-4000-8000-0000000000e1";

  it("shows Stop to the person who started the turn", () => {
    expect(canStopTurn({ eventId: EVENT, requesterUserId: ME }, { meId: ME })).toBe(true);
  });

  it("shows Stop to the agent chat's owner and to a channel moderator", () => {
    expect(canStopTurn({ eventId: EVENT, requesterUserId: SAM }, { meId: ME, ownsChat: true })).toBe(true);
    expect(canStopTurn({ eventId: EVENT }, { meId: ME, canModerate: true })).toBe(true);
  });

  it("hides Stop from everyone else, and while the viewer is unknown", () => {
    expect(canStopTurn({ eventId: EVENT, requesterUserId: SAM }, { meId: ME })).toBe(false);
    expect(canStopTurn({ eventId: EVENT, requesterUserId: null }, { meId: ME })).toBe(false);
    expect(canStopTurn({ eventId: EVENT, requesterUserId: SAM }, { meId: "" })).toBe(false);
    expect(canStopTurn({ eventId: EVENT }, { meId: "" })).toBe(false);
  });

  it("never offers Stop for a turn without an event id (an older plugin)", () => {
    expect(canStopTurn({ requesterUserId: ME }, { meId: ME })).toBe(false);
    expect(canStopTurn({ eventId: null }, { meId: ME, ownsChat: true, canModerate: true })).toBe(false);
  });
});
