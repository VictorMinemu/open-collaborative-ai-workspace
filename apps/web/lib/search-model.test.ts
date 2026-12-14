import type { CardHit, FileHit, MemoryHit, SearchOverview } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { filtersForKind, hitPath, kindCountText, kindFromParam, seeAllKind } from "./search-model";

describe("search results", () => {
  it("kindFromParam falls back to messages", () => {
    expect(kindFromParam("cards")).toBe("cards");
    expect(kindFromParam("ai_chats")).toBe("ai_chats");
    for (const value of [null, undefined, "", "all", "toString", "agent_chats"]) {
      expect(kindFromParam(value)).toBe("messages");
    }
  });
});

const createdAt = "2026-12-13T01:00:00Z";
const card: CardHit = {
  id: "c",
  boardId: "b",
  boardName: "ops",
  rootId: "r",
  title: "Order",
  snippet: "",
  createdAt,
};
const file: FileHit = {
  id: "f",
  name: "price.pdf",
  source: "attachment",
  type: "PDF",
  createdAt,
  conversation: { id: "conv", kind: "channel", label: "Sales" },
  messageId: "m",
  threadRootId: "r",
};
const memory: MemoryHit = {
  scopeId: "scope",
  scopeLabel: "Sales",
  path: "contracts/our notes.md",
  updatedAt: createdAt,
};

it("filtersForKind drops In and From for memory and dates for people and channels", () => {
  const dates = { q: "a", after: "2026-12-01", before: "2026-12-03" };
  const f = { ...dates, in: "conv", from: "user" };
  for (const kind of ["memory", "ai_chats"] as const) expect(filtersForKind(kind, f)).toEqual(dates);
  for (const kind of ["messages", "cards", "files"] as const) expect(filtersForKind(kind, f)).toEqual(f);
  for (const kind of ["channels", "people"] as const) expect(filtersForKind(kind, f)).toEqual({ q: "a" });
});

it("hitPath links a card to its thread, a file to its message or Saved, memory to its file", () => {
  expect(hitPath({ kind: "card", hit: card })).toBe("/chat/b?thread=r&m=r");
  expect(hitPath({ kind: "file", hit: file })).toBe("/chat/conv?thread=r&m=m");
  expect(
    hitPath({
      kind: "file",
      hit: { ...file, source: "saved", agentId: "bot", ref: { root: "saved", savedFileId: "saved1" } },
    }),
  ).toBe("/agent/bot/files/saved/saved1");
  expect(hitPath({ kind: "memory", hit: memory })).toBe("/memory/scope/contracts/our%20notes.md");
});

it("does not guess where to send an incomplete file hit", () => {
  expect(hitPath({ kind: "file", hit: { ...file, source: "saved" } })).toBeNull();
  expect(hitPath({ kind: "file", hit: { ...file, messageId: undefined } })).toBeNull();
});

it("kindCountText says '1 file' and '20+ messages'", () => {
  expect(kindCountText("files", 1)).toBe("1 file");
  expect(kindCountText("messages", 20, true)).toBe("20+ messages");
  expect(kindCountText("memory", 0)).toBe("0 memory files");
  expect(kindCountText("people", 1)).toBe("1 person");
  expect(kindCountText("people", 1203)).toBe("1,203 people");
  expect(kindCountText("ai_chats", 2)).toBe("2 AI chats");
});

it("seeAllKind maps a section to its kind", () => {
  const data: SearchOverview = { messages: [], people: [], channels: [], memory: [memory], files: [file] };
  expect(seeAllKind(data)).toBe("files");
  expect(seeAllKind({ ...data, cards: [card] })).toBe("cards");
  expect(seeAllKind({ ...data, files: [] })).toBe("memory");
  expect(seeAllKind(undefined)).toBe("messages");
});
