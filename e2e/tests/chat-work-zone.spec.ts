import { test } from "@playwright/test";
import { assertArtifactProof } from "../support/artifact-proof.ts";
import {
  exerciseAiHandoff,
  exerciseLaunchCards,
  LaunchChecks,
  launchViewport,
} from "../support/launch-browser.ts";

assertArtifactProof("web");

test("a reviewed chat launch, a live card and its current readers", async ({ browser }, info) => {
  test.setTimeout(720_000);
  const project = launchViewport(info.project.name);
  const checks = new LaunchChecks();
  await exerciseLaunchCards(browser, project, checks);
  await exerciseAiHandoff(browser, project, checks);
  checks.write(project);
});
