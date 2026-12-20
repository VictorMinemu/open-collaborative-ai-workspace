import { exerciseKeyOwner } from "../support/keys-owner";
import { test } from "../support/keys-test";

test.skip(process.env.OCW_KEYS_PRIVATE !== "1", "Requires the private disposable Keychain runner");

test("a key owner controls one use, task, hour and ongoing access separately from action approval", async ({
  browser,
}, info) => {
  test.setTimeout(360_000);
  await exerciseKeyOwner(browser, info.project.name);
});
