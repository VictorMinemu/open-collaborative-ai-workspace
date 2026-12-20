import { exerciseIndependentConsent, exerciseReviewRaces } from "../support/keys-quorum";
import { test } from "../support/keys-test";

test.skip(process.env.OCW_KEYS_PRIVATE !== "1", "Requires the private disposable review runner");
test("a stale decision cannot overtake rejection, expiry, Stop, role removal or an edited policy", async ({
  browser,
}, info) => {
  test.setTimeout(360000);
  await exerciseReviewRaces(browser, info.project.name);
});
test("a signed-in action requires both the member and the reviewers, in either order", async ({
  browser,
}, info) => {
  test.setTimeout(300000);
  await exerciseIndependentConsent(browser, info.project.name);
});
