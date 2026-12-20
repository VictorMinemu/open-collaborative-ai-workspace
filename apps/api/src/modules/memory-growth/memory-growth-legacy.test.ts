import { describe, expect, it } from "vitest";
import { organizationPlan } from "./legacy";

const file = {
  id: "f",
  scopeId: "s",
  version: 3,
  path: "MEMORY.md",
  content: `ab\r\n\r\n${"🫶".repeat(4000)}`,
};
describe("organizationPlan", () => {
  it("binds a preview to its reader, file, version and every old byte without adding markup", () => {
    const plan = organizationPlan("u", file, false, 0)!;
    expect(organizationPlan("u", file, false, 0)).toEqual(plan);
    expect(plan.head + plan.spill.content).toBe(file.content);
    expect(plan.head).toBe("ab\r\n\r\n");
    expect(plan.spill.path).toMatch(/^topics\/main-[a-f0-9-]{36}\.md$/u);
    for (const different of [
      organizationPlan("v", file, false, 0),
      organizationPlan("u", { ...file, id: "g" }, false, 0),
      organizationPlan("u", { ...file, scopeId: "t" }, false, 0),
      organizationPlan("u", { ...file, version: 4 }, false, 0),
      organizationPlan("u", { ...file, content: `${file.content} ` }, false, 0),
      organizationPlan("u", file, true, 0),
      organizationPlan("u", file, false, 1),
    ])
      expect(different?.digest).not.toBe(plan.digest);
    expect(organizationPlan("u", { ...file, path: "notes/MEMORY.md" }, false, 0)).toBeNull();
    expect(organizationPlan("u", { ...file, content: "a" }, false, 0)).toBeNull();
  });
});
