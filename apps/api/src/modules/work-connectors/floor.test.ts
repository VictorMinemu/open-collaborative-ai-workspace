import { PermissionMode, ToolApprovalMode } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { decideFloor, type FloorDecision } from "./floor";

/**
 * Phase 07.42-13 (ADR-0117 §4, R-04): the permission mode's floor and the tool's rule, the stricter wins. Every cell is
 * written out: nothing here is computed the way `floor.ts` computes it.
 */
const run = "run";
const ask = "ask";
const no = "plan_mode";

/** Per mode and rule: [read, read after outside content, write, write after outside content]. */
const TABLE: Record<string, Record<string, [FloorDecision, FloorDecision, FloorDecision, FloorDecision]>> = {
  plan: {
    none: [run, run, no, no],
    never: [run, run, no, no],
    when_tainted: [run, ask, no, no],
    always: [ask, ask, no, no],
  },
  default: {
    none: [run, run, ask, ask],
    never: [run, run, ask, ask],
    when_tainted: [run, ask, ask, ask],
    always: [ask, ask, ask, ask],
  },
  acceptEdits: {
    none: [run, run, run, run],
    never: [run, run, run, run],
    when_tainted: [run, ask, run, ask],
    always: [ask, ask, ask, ask],
  },
  auto: {
    none: [run, run, run, run],
    never: [run, run, run, run],
    when_tainted: [run, ask, run, ask],
    always: [ask, ask, ask, ask],
  },
  fullAccess: {
    none: [run, run, run, run],
    never: [run, run, run, run],
    when_tainted: [run, ask, run, ask],
    always: [ask, ask, ask, ask],
  },
};

describe("the permission-mode floor", () => {
  it("covers every mode and every rule there is", () => {
    expect(Object.keys(TABLE).sort()).toEqual([...PermissionMode.options].sort());
    for (const rules of Object.values(TABLE))
      expect(Object.keys(rules).sort()).toEqual(["none", ...ToolApprovalMode.options].sort());
  });

  const cells = Object.entries(TABLE).flatMap(([mode, rules]) =>
    Object.entries(rules).flatMap(([rule, expected]) =>
      expected.map((decision, i) => ({ mode, rule, readOnly: i < 2, tainted: i % 2 === 1, decision })),
    ),
  );
  it.each(cells)("$mode, rule $rule, reads only $readOnly, tainted $tainted: $decision", (cell) => {
    expect(
      decideFloor({
        mode: PermissionMode.parse(cell.mode),
        rule: cell.rule === "none" ? null : ToolApprovalMode.parse(cell.rule),
        readOnly: cell.readOnly,
        tainted: cell.tainted,
      }),
    ).toBe(cell.decision);
  });
});
