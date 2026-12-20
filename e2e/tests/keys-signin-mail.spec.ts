import { exercisePrivateMail } from "../support/keys-signin";
import { test } from "../support/keys-test";

test.skip(
  process.env.OCW_KEYS_SIGNIN !== "1" || process.env.OCW_E2E_MAIL !== "1",
  "Requires the isolated synthetic mailbox and broker.",
);
test("only an approved personal check receives a matching local receipt while ordinary mail keeps running", async ({
  browser,
}, info) => {
  test.setTimeout(480000);
  await exercisePrivateMail(browser, info.project.name);
});
