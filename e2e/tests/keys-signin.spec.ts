import { exercisePrivateSignin } from "../support/keys-signin";
import { test } from "../support/keys-test";

test.skip(
  process.env.OCW_KEYS_SIGNIN !== "1",
  "Requires an isolated synthetic service with the real broker.",
);
test("a requester explicitly uses an approved registration in a held context, then returns a clean session", async ({
  browser,
}, info) => {
  test.setTimeout(480000);
  await exercisePrivateSignin(browser, info.project.name);
});
