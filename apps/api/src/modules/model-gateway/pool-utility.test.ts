import { describe, expect, it } from "vitest";
import { POOL_CATALOG_MAX_BYTES, smallPlanSlug } from "./pool-utility";

describe("pool utility catalog", () => {
  it("reads a catalog the size of the real ChatGPT plan one (about 950 KB) with room to grow", () => {
    expect(POOL_CATALOG_MAX_BYTES).toBeGreaterThanOrEqual(4 * 950_000);
  });

  it("prefers luna, then mini, then nano, by whole name parts", () => {
    expect(smallPlanSlug(["gpt-6.3-astra", "gpt-6.3-luna", "gpt-5-mini"])).toBe("gpt-6.3-luna");
    expect(smallPlanSlug(["gemini-pro", "gpt-5-mini"])).toBe("gpt-5-mini");
    expect(smallPlanSlug(["gpt-6.3-astra"])).toBeUndefined();
  });
});
