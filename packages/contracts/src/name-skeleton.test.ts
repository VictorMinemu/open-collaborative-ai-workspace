import { describe, expect, it } from "vitest";
import { NAME_CONFUSABLES, nameSkeleton } from "./name-skeleton";

// 34 security review follow-up: two chat names that a person reads as the same must compare equal.
describe("nameSkeleton", () => {
  it("folds width, case, accents and spaces", () => {
    const same = ["Laura", "  LAURA ", "Láura", "Ｌａｕｒａ", "La\u0301ura", "laura\u200b"];
    for (const name of same) expect(nameSkeleton(name), name).toBe("laura");
    expect(nameSkeleton("Ana   María")).toBe(nameSkeleton("ana maria"));
    expect(nameSkeleton("Straße")).toBe(nameSkeleton("STRASSE"));
  });

  it("maps the common Cyrillic and Greek look-alikes to Latin", () => {
    // Cyrillic а, о, р; Greek Ο and Α.
    expect(nameSkeleton("L\u0430ur\u0430")).toBe("laura");
    expect(nameSkeleton("\u0420\u0430blo")).toBe(nameSkeleton("Pablo"));
    expect(nameSkeleton("\u039Fscar")).toBe(nameSkeleton("Oscar"));
    expect(nameSkeleton("\u0391na")).toBe(nameSkeleton("Ana"));
    expect(nameSkeleton("\u0421\u0435s\u0430r")).toBe(nameSkeleton("Cesar"));
  });

  it("keeps different names apart", () => {
    expect(nameSkeleton("Laura")).not.toBe(nameSkeleton("Lara"));
    expect(nameSkeleton("Ivan")).toBe(nameSkeleton("ivan"));
    expect(nameSkeleton("Ivan")).not.toBe(nameSkeleton("lvan"));
  });

  it("has a small, one-to-one table of single characters", () => {
    const entries = Object.entries(NAME_CONFUSABLES);
    expect(entries.length).toBeGreaterThan(20);
    expect(entries.length).toBeLessThan(80);
    for (const [from, to] of entries) {
      expect([...from]).toHaveLength(1);
      expect(to).toMatch(/^[a-z]$/);
    }
  });
});
