import { exerciseQuorum } from "../support/keys-quorum";
import { test } from "../support/keys-test";

test.skip(process.env.OCW_KEYS_PRIVATE !== "1", "Requires the private disposable review runner");
test("typed local receipts need one base reviewer and two at the inclusive boundary, with votes in the card and inbox", async ({
  browser,
}, info) => {
  test.setTimeout(300000);
  await exerciseQuorum(browser, info.project.name);
});
