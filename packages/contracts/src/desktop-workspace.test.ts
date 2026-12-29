import { describe, expect, it } from "vitest";
import {
  isWorkspaceLivePath,
  WORKSPACE_LIVE_FRAME_BYTES,
  WorkspaceSocketCommand,
  WorkspaceSocketEvent,
  workspaceLivePath,
} from "./desktop-workspace";

const ID = "0199f1c2-7a4b-7c3d-9e8f-123456789abc";
const viewer = { userId: ID, organizationId: ID, sessionId: ID };

describe("live views over the desktop bridge (ADR-0153)", () => {
  it("names exactly the two live paths, whatever a caller appends or encodes", () => {
    for (const kind of ["browser", "work_browser"] as const) {
      const path = workspaceLivePath({ kind, id: ID });
      expect(isWorkspaceLivePath(path)).toBe(true);
      for (const other of [
        `${path}?x=1`,
        `${path}/`,
        `${path}/x`,
        `${path}\n`,
        `x${path}`,
        path.slice(0, -1),
      ])
        expect(isWorkspaceLivePath(other)).toBe(false);
    }
    for (const other of [`/api/v1/live/terminal/${ID}`, "/api/v1/live/browser/", "/ws", "/api/v1/me"])
      expect(isWorkspaceLivePath(other)).toBe(false);
  });

  it("opens by kind and id only; the realtime connection's command is unchanged", () => {
    const open = { id: ID, op: "open", viewer };
    expect(WorkspaceSocketCommand.parse(open)).toEqual(open);
    expect(WorkspaceSocketCommand.safeParse({ ...open, live: { kind: "browser", id: ID } }).success).toBe(
      true,
    );
    for (const live of [
      { kind: "browser", id: "x" },
      { kind: "page", id: ID },
      { kind: "browser", id: ID, url: "x" },
    ])
      expect(WorkspaceSocketCommand.safeParse({ ...open, live }).success).toBe(false);
  });

  it("bounds a frame and keeps the final codes apart from a drop", () => {
    const ok = (event: Record<string, unknown>) =>
      WorkspaceSocketEvent.safeParse({ id: ID, ...event }).success;
    expect(ok({ op: "frame", data: new Uint8Array([1]) })).toBe(true);
    expect(ok({ op: "frame", data: new Uint8Array() })).toBe(false);
    expect(ok({ op: "frame", data: new Uint8Array(WORKSPACE_LIVE_FRAME_BYTES + 1) })).toBe(false);
    expect(ok({ op: "ended", code: 4403 })).toBe(true);
    expect(ok({ op: "ended", code: 1006 })).toBe(false);
    expect(ok({ op: "close", code: 1000 })).toBe(false);
  });
});
