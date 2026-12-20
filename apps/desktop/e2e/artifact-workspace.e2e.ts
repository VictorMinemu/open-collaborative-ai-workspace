import { expect, test } from "@playwright/test";
import { assertArtifactProof } from "../../../e2e/support/artifact-proof";

// Selection of this file must not load the fixture (or inspect any profile)
// until the gate has proved the private run and its pinned HTTPS origin.
assertArtifactProof("desktop");
test("One signed recording host serves Desktop and an independent web controller", async ({ browser }) => {
  test.setTimeout(240_000);
  const { runArtifactDesktop } = await import(
    new URL("../../../e2e/support/artifact-desktop.ts", import.meta.url).href
  );
  const receipt = await runArtifactDesktop(browser);
  expect(receipt).toEqual({
    sameLiveTurn: true,
    savedDigestMatchesHost: true,
    revokedPreviewDenied: true,
    closedWindowLeftNoFile: true,
  });
});
