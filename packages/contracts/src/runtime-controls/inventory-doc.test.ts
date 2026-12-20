import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PINNED_RUNTIME_VERSIONS, RUNTIME_CONTROL_INVENTORY, RuntimeControlStatus } from "./index";
import {
  INVENTORY_DOC_URL,
  INVENTORY_END,
  INVENTORY_START,
  renderInventoryTable,
  tableInDoc,
} from "./render-doc";

/**
 * The documented inventory can never drift from the code inventory (WZC-06, P-09): the table between the markers in
 * `docs/workzone/runtime-controls-inventory.md` is exactly `renderInventoryTable(RUNTIME_CONTROL_INVENTORY)`.
 * Regenerate it with `pnpm exec tsx packages/contracts/src/runtime-controls/render-doc.ts --write`.
 */

const doc = readFileSync(INVENTORY_DOC_URL, "utf8");

describe("runtime controls inventory document (WZC-06)", () => {
  it("has exactly one generated table between the markers", () => {
    expect(doc.split(INVENTORY_START).length - 1).toBe(1);
    expect(doc.split(INVENTORY_END).length - 1).toBe(1);
    expect(doc.indexOf(INVENTORY_START)).toBeLessThan(doc.indexOf(INVENTORY_END));
  });

  it("the table equals renderInventoryTable(RUNTIME_CONTROL_INVENTORY)", () => {
    expect(tableInDoc(doc)).toBe(renderInventoryTable(RUNTIME_CONTROL_INVENTORY));
  });

  it("names the pinned runtime versions", () => {
    expect(doc).toContain(PINNED_RUNTIME_VERSIONS["claude-code"].cli);
    expect(doc).toContain(PINNED_RUNTIME_VERSIONS["claude-code"].sdk);
    expect(doc).toContain(PINNED_RUNTIME_VERSIONS.codex.cli);
  });

  it("every row has a valid status and a reason", () => {
    for (const r of RUNTIME_CONTROL_INVENTORY) {
      expect(RuntimeControlStatus.options, r.control).toContain(r.status);
      expect(r.reason.trim(), r.control).not.toBe("");
    }
  });

  it("renders one table per area with every row, in inventory order, pipes escaped", () => {
    const table = renderInventoryTable(RUNTIME_CONTROL_INVENTORY);
    for (const heading of ["### Claude Code", "### Codex", "### Work Zone UI"])
      expect(table).toContain(heading);
    const bodyRows = table
      .split("\n")
      .filter((l) => l.startsWith("| ") && !l.startsWith("| Control |") && !l.startsWith("| --- "));
    expect(bodyRows).toHaveLength(RUNTIME_CONTROL_INVENTORY.length);
    const rendered = renderInventoryTable([
      { ...RUNTIME_CONTROL_INVENTORY[0]!, control: "a | b", reason: "x|y" },
    ]);
    expect(rendered).toContain("a \\| b");
    expect(rendered).toContain("x\\|y");
  });
});

describe("RUNTIME-05 adapter qualification", () => {
  it("keeps default refusal and the audited exception visible while platform checks are open", () => {
    const requirements = readFileSync(new URL("../../.planning/REQUIREMENTS.md", INVENTORY_DOC_URL), "utf8");
    const lines = requirements.split("\n").filter((line) => line.includes("RUNTIME-05"));
    const item = lines.find((line) => line.startsWith("- [ ] **RUNTIME-05**"));
    const trace = lines.find((line) => line.startsWith("| RUNTIME-05 | Phase 9 | Partial |"));
    for (const gate of [
      "ADR-0012",
      "default",
      "organization",
      "device owner",
      "device.full_access",
      "sharing",
      "audit",
    ])
      expect(item).toContain(gate);
    expect(trace).toContain("adapter-qualification.md");
    expect(trace).toContain("pending");
  });

  it("lists every CLI floor and pin by account and auth path, keeping provider evidence independent", () => {
    const qualification = readFileSync(new URL("adapter-qualification.md", INVENTORY_DOC_URL), "utf8");
    expect(qualification).toContain(`Claude Agent SDK ${PINNED_RUNTIME_VERSIONS["claude-code"].sdk}`);
    const rows = qualification
      .split("\n")
      .filter((line) => /^\| (Claude Code|Codex) \|/.test(line))
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    for (const [area, name, floor] of [
      ["claude-code", "Claude Code", "2.1.287"],
      ["codex", "Codex", "0.160.0"],
    ] as const) {
      const full = RUNTIME_CONTROL_INVENTORY.find(
        (row) => row.area === area && row.control.startsWith("Full access ("),
      );
      expect(full?.status).toBe("exposed");
      expect(full?.reason).toContain("ADR-0012");
      expect(doc).toContain(floor);
      for (const version of [floor, PINNED_RUNTIME_VERSIONS[area].cli]) {
        const scoped = rows.filter(([cli, pin]) => cli === name && pin === version);
        expect(scoped.map((row) => row[2]).sort()).toEqual([
          "Mediated subscription",
          "Metered",
          "Personal subscription",
          "Pooled subscription",
        ]);
        for (const row of scoped) {
          expect(row).toHaveLength(10);
          expect(row.slice(3, 7).every((value) => value.length > 0)).toBe(true);
          expect(row.slice(7)).toEqual(["Unreviewed", "Unreviewed", "Open"]);
        }
      }
    }
    for (const boundary of [
      "ADR-0034",
      "ADR-0057",
      "Never package vendor CLI binaries",
      "Never make live provider calls in tests",
      "Login does not establish eligibility",
      "Native Auto and Full access remain unverified",
    ])
      expect(qualification).toContain(boundary);
  });
});
