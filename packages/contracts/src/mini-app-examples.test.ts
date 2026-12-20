import { expect, it } from "vitest";
import { contactExample, inspectionExample, miniAppExamples } from "./mini-app-examples";
import { miniAppBytes, miniAppLimits } from "./mini-app-limits";
import { MiniAppManifest } from "./mini-app-schema";

it("fits the monthly inspections, private follow-up and anonymous one-way samples in reviewed limits", () => {
  for (const { manifest, source } of miniAppExamples) {
    expect(MiniAppManifest.parse(manifest)).toEqual(manifest);
    expect(miniAppBytes(source)).toBeLessThan(miniAppLimits.sourceBytes);
  }
  expect(inspectionExample.source).toContain("Pre-report missing");
  expect(inspectionExample.source).toContain('type="month"');
  expect(inspectionExample.source).toContain("Follow-up");
  expect(contactExample.manifest.collections[0]?.source.kind).toBe("submissions");
  expect(contactExample.source).not.toContain("query");
});
