import { expect, it } from "vitest";
import {
  AgentChannelMemoryRead,
  AgentChannelMemoryReadResponse,
  MemoryFile,
  MemoryIndexPage,
  TurnMemoryFile,
} from "./index";

const eventId = crypto.randomUUID();
const req = {
  eventId,
  agentId: eventId,
  scope: "personal",
  path: "topics/INDEX.md",
  view: "index",
  cursor: "a".repeat(64),
};
const entry = { kind: "file", path: "intro.md", label: "Introduction" };
const index = { folder: "topics/", entries: [entry], cursor: req.cursor };
it("keeps the physical file and its generated sibling distinct", () => {
  expect(AgentChannelMemoryRead.parse(req)).toEqual(req);
  expect(AgentChannelMemoryReadResponse.parse({ index })).toEqual({ index });
  expect(
    AgentChannelMemoryReadResponse.parse({ file: { path: "INDEX.md", version: 1, content: "mine" } }),
  ).toHaveProperty("file");
  for (const invalid of [
    { ...req, path: "notes.md" },
    { ...req, view: undefined },
    { ...req, ownerId: eventId },
    { ...req, path: "../INDEX.md" },
  ])
    expect(AgentChannelMemoryRead.safeParse(invalid).success).toBe(false);
  for (const invalid of [
    { id: eventId },
    { version: 1 },
    { entries: [{ ...entry, path: "../outside.md" }] },
    { entries: Array(51).fill(entry) },
    { entries: [{ ...entry, personId: "bad" }] },
  ])
    expect(MemoryIndexPage.safeParse({ ...index, ...invalid }).success).toBe(false);
});
it("preserves authorized reference projections on web and turn paths", () => {
  const references = [{ kind: "continuation", path: "topics/intro.md", label: "Open topic" }];
  const data = {
    path: "MEMORY.md",
    content: "memo",
    version: 1,
    scopeId: eventId,
    references,
    overflow: true,
  };
  const turn = { ...data, scopeKind: "personal", truncated: false };
  expect(TurnMemoryFile.parse(turn)).toEqual(turn);
  const file = {
    ...data,
    id: eventId,
    viewerCan: ["read"],
    bytes: 4,
    updatedAt: new Date().toISOString(),
    updatedBy: { kind: "user", id: eventId, displayName: "J", onBehalfOf: null },
  };
  expect(MemoryFile.parse(file)).toEqual(file);
});
