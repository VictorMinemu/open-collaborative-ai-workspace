import { exerciseChatWarning, exerciseSelectedImport } from "../support/keys-import-chat";
import { test } from "../support/keys-test";

test.skip(process.env.OCW_KEYS_PRIVATE !== "1", "Requires the private disposable Keychain runner");

test("private import previews safe origins, discards a cancelled selection and saves exactly one login", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await exerciseSelectedImport(browser, info.project.name);
});
test("a suspected value stays local on create, repeat, mention, edit and first AI prompt", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  await exerciseChatWarning(browser, info.project.name);
});
