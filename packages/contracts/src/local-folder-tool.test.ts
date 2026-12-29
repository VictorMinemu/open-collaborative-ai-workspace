import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AgentChannelLocalFolder, AgentChannelLocalFolderResult } from "./agent-channel";
import {
  BUILTIN_TOOLS,
  isDangerousToolName,
  LOCAL_FOLDER_FLAGS,
  localFolderFlags,
  TURN_CATALOG_TOOLS_MAX,
  TURN_PLATFORM_RESERVE,
  TURN_TOOLS_MAX,
} from "./bot-capabilities";
import { ToolPattern } from "./tool-approvals";

const ids = { eventId: randomUUID(), agentId: randomUUID(), toolCallId: "folder-tool-1" };
const folderId = randomUUID();
const write = {
  op: "write",
  folderId,
  path: "note.md",
  text: "new",
  before: { kind: "existing", sha256: "2".repeat(64) },
};
it("accepts exactly one scoped operation and never treats a malformed mutation as read-only", () => {
  for (const call of [
    { op: "list" },
    { op: "list", folderId, target: { kind: "root" } },
    { op: "read", folderId, path: "note.md" },
    { op: "search", folderId, query: "term", target: { kind: "directory", path: "notes" } },
    write,
  ]) {
    expect(AgentChannelLocalFolder.parse({ ...ids, call })).toEqual({ ...ids, call });
    expect(localFolderFlags(call)).toEqual({ sideEffecting: call.op === "write", untrustedOutput: true });
  }
  for (const call of [
    { ...write, op: "read" },
    { ...write, command: "run" },
    { ...write, before: { kind: "existing", sha256: "invalid" } },
    { ...write, mode: 511 },
    { ...write, requesterId: randomUUID() },
    { ...write, grants: [] },
  ]) {
    expect(AgentChannelLocalFolder.safeParse({ ...ids, call }).success).toBe(false);
    expect(localFolderFlags(call)).toEqual(LOCAL_FOLDER_FLAGS);
  }
  expect(AgentChannelLocalFolder.safeParse({ ...ids, call: write, audience: [] }).success).toBe(false);
  expect(AgentChannelLocalFolderResult.safeParse({ kind: "review", before: "private" }).success).toBe(false);
});
it("reserves one platform slot and gives no reusable policy or dangerous alias", () => {
  expect(BUILTIN_TOOLS.localFolder).toBe("ocw_local_folder");
  expect(LOCAL_FOLDER_FLAGS).toEqual({ sideEffecting: true, untrustedOutput: true });
  expect(ToolPattern.safeParse(BUILTIN_TOOLS.localFolder).success).toBe(false);
  expect(isDangerousToolName("read")).toBe(true);
  expect(isDangerousToolName("write")).toBe(true);
  expect(isDangerousToolName("ocw_local_folder")).toBe(false);
  // Includes four private work tools. 70 since ADR-0150: ocw_approval_answer keeps one more.
  // ADR-0151 ocw_teammate takes one more: the reserve is 71 and the catalog maximum 57.
  expect(TURN_PLATFORM_RESERVE).toBe(71);
  expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - 71);
  expect(TURN_CATALOG_TOOLS_MAX).toBe(57);
});
