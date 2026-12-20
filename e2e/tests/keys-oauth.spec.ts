import { exerciseExternalConsent } from "../support/keys-oauth";
import { test } from "../support/keys-test";

test.skip(
  process.env.OCW_KEYS_PRIVATE !== "1" || process.env.OCW_KEYS_ISSUER !== "verify",
  "Requires the isolated, pinned authorization server.",
);
test("a member connects only an enabled client and can withdraw a current grant", async ({
  browser,
}, info) => {
  test.setTimeout(360000);
  await exerciseExternalConsent(browser, info.project.name);
});
