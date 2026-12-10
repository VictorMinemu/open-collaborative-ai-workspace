import type { AiChatSummary } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { groupAiChats } from "./ai-chat-groups";

const chat = (id: string, lastActivityAt: string): AiChatSummary => ({
  id,
  title: id,
  titleSource: "heuristic",
  lastModel: null,
  lastModelLabel: null,
  archived: false,
  generating: false,
  createdAt: lastActivityAt,
  lastActivityAt,
});

/** Local-time instants (the list groups by the member's own day). */
const local = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0, 0).toISOString();

describe("groupAiChats (Today / Previous 7 days / Older, local time)", () => {
  const now = new Date(2026, 9, 6, 9, 30).getTime();

  it("splits on the member's local midnight and seven days before it, keeping the list order", () => {
    const groups = groupAiChats(
      [
        chat("a", local(2026, 10, 6, 8)),
        chat("b", local(2026, 10, 6, 0)),
        chat("c", local(2026, 10, 5, 23)),
        chat("d", local(2026, 9, 29, 1)),
        chat("e", local(2026, 9, 28, 23)),
        chat("f", local(2025, 1, 1)),
      ],
      now,
    );
    expect(groups.map((g) => [g.key, g.label, g.chats.map((c) => c.id)])).toEqual([
      ["today", "Today", ["a", "b"]],
      ["week", "Previous 7 days", ["c", "d"]],
      ["older", "Older", ["e", "f"]],
    ]);
  });

  it("omits empty groups; a future time (clock skew) counts as today", () => {
    const groups = groupAiChats([chat("x", local(2026, 10, 7, 10)), chat("y", local(2026, 1, 1))], now);
    expect(groups.map((g) => g.key)).toEqual(["today", "older"]);
    expect(groupAiChats([], now)).toEqual([]);
  });
});

describe("groupAiChats is generic over any row with a last activity (07.23 R4)", () => {
  const now = new Date(2026, 9, 6, 9, 30).getTime();

  it("groups agent chat rows with the same rules and keeps their own type", () => {
    const rows = [
      { id: "p", lastActivityAt: local(2026, 10, 6, 8), emoji: "target" },
      { id: "q", lastActivityAt: local(2026, 10, 2, 8), emoji: "chat" },
      { id: "r", lastActivityAt: local(2025, 3, 1), emoji: "code" },
    ];
    const groups = groupAiChats(rows, now);
    expect(groups.map((g) => [g.key, g.label, g.chats.map((c) => `${c.id}:${c.emoji}`)])).toEqual([
      ["today", "Today", ["p:target"]],
      ["week", "Previous 7 days", ["q:chat"]],
      ["older", "Older", ["r:code"]],
    ]);
  });

  it("gives AI chats exactly the groups it gave before", () => {
    const list = [chat("a", local(2026, 10, 6, 8)), chat("e", local(2026, 9, 28, 23))];
    expect(groupAiChats(list, now)).toEqual([
      { key: "today", label: "Today", chats: [list[0]] },
      { key: "older", label: "Older", chats: [list[1]] },
    ]);
  });
});
