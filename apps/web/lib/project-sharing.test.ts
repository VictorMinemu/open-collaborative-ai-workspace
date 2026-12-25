import { IssueWorkHostGrant, type WorkHostGrant, type WorkHostGrantList } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { folderStart, folderStartChanges, folderStartLine } from "./project-sharing";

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
  it("is on as soon as anything starts without asking, for this folder and everyone it is shared with", () => {
    expect(folderStart(FOLDER, list())).toBe(false);
    expect(folderStart(FOLDER, list(grant({})))).toBe(true);
    // Another folder's permission, or a team's, says nothing about this one.
    expect(folderStart(id(11), list(grant({})))).toBe(false);
    const team = grant({ scope: { kind: "team", projectId: FOLDER, teamId: id(40) } });
    expect(folderStart(FOLDER, list(team))).toBe(false);
  });

  it("says what really happens, also with permissions given one by one in Settings", () => {
    const labels = { "claude-code": "Claude Code", codex: "Codex" };
    const line = (...g: WorkHostGrant[]) => folderStartLine(FOLDER, list(...g), labels);
    const claude = { id: id(21), runtime: "claude-code" } as const;
    expect(line()).toBe("You approve each new session in Settings, under Devices.");
    expect(line(grant({}), grant(claude))).toBe(
      "New sessions start right away, up to Automatic. Full access always asks you.",
    );
    expect(line(grant(claude))).toBe("New sessions start right away, up to Automatic. Codex still asks you.");
    expect(line(grant({ maxMode: "fullAccess" }), grant({ ...claude, maxMode: "fullAccess" }))).toBe(
      "New sessions start right away, Full access included.",
    );
    expect(line(grant({ maxMode: "plan" }), grant(claude))).toBe(
      "New sessions start right away, up to the mode you set in Settings. Full access always asks you.",
    );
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
