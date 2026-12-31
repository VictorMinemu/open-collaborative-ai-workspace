import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("the daemon copy inside the app", () => {
  // v0.8.4: the first workspace patch was for a package the daemon does not have, and pnpm refused the copy, so no
  // installer could be built.
  it("accepts workspace patches the daemon does not use, and only there", () => {
    const script = read("../../scripts/build.mjs");
    const deploy = script.slice(script.indexOf('"deploy"'), script.indexOf("buildBundle({ out"));
    expect(deploy).toContain('"--config.allow-unused-patches=true"');
    expect(read("../../../../pnpm-workspace.yaml")).not.toMatch(/^allowUnusedPatches/m);
  });
});
