import { test } from "@playwright/test";
import { assertArtifactProof } from "../support/artifact-proof";

// Direct selection must fail before loading any private fixture.
assertArtifactProof("compose");
test("Scenario A · two controllers and one signed Claude Code recording host", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const project = info.project.name;
  if (project !== "desktop" && project !== "mobile") throw Error("Unexpected Compose project");
  const { runScenarioA } = await import("../support/scenario-a");
  const evidence = await runScenarioA(browser, project === "desktop" ? 1440 : 390);
  const { recordArtifactJourney } = await import(
    new URL("../../scripts/gate/artifact-acceptance.mjs", import.meta.url).href
  );
  recordArtifactJourney(info, evidence);
});
