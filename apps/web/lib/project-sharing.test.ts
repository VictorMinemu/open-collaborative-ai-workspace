import { IssueWorkHostGrant, type WorkHostGrant, type WorkHostGrantList } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { folderStart, folderStartChanges } from "./project-sharing";

const id = (n: number) => `01a11635-d6e7-7c87-9f17-0000000000${n}`;
const FOLDER = id(10);
const grant = (over: Partial<WorkHostGrant>): WorkHostGrant => ({
  id: id(20),
  deviceId: id(30),
  revision: 1,
  keyGeneration: 4,
  scope: { kind: "project", projectId: FOLDER },
  runtime: "codex",
  maxMode: "auto",
  ...over,
});
const list = (...grants: WorkHostGrant[]): WorkHostGrantList => ({ keyGeneration: 4, grants });
const BOTH = ["claude-code", "codex"] as const;

describe("starting in a shared folder without asking (ADR-0127)", () => {
  it("is on only when every installed agent has this folder's permission", () => {
    expect(folderStart(FOLDER, list(), BOTH)).toBe(false);
    expect(folderStart(FOLDER, list(grant({})), BOTH)).toBe(false);
    expect(folderStart(FOLDER, list(grant({})), ["codex"])).toBe(true);
    expect(folderStart(FOLDER, list(grant({})), [])).toBe(false);
    // Another folder's permission, or a team's, says nothing about this one.
    expect(folderStart(id(11), list(grant({})), ["codex"])).toBe(false);
    const team = grant({ scope: { kind: "team", projectId: FOLDER, teamId: id(40) } });
    expect(folderStart(FOLDER, list(team), ["codex"])).toBe(false);
  });

  it("turning on asks only for what is missing, for this folder, never Full access", () => {
    const changes = folderStartChanges(FOLDER, list(grant({})), BOTH, true);
    expect(changes).toEqual([
      {
        kind: "issue",
        input: {
          keyGeneration: 4,
          expectedRevision: 0,
          scope: { kind: "project", projectId: FOLDER },
          runtime: "claude-code",
          maxMode: "auto",
        },
      },
    ]);
    for (const c of changes) if (c.kind === "issue") IssueWorkHostGrant.parse(c.input);
  });

  it("turning off revokes this folder's permissions and leaves every other one", () => {
    const mine = grant({});
    const other = grant({ id: id(21), scope: { kind: "project", projectId: id(11) } });
    expect(folderStartChanges(FOLDER, list(mine, other), BOTH, false)).toEqual([
      { kind: "revoke", grant: mine },
    ]);
  });
});
