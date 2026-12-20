import { test } from "../support/keys-test";
import { exerciseWorkspaceTools } from "../support/keys-workspace";

test.skip(process.env.OCW_KEYS_PRIVATE !== "1", "Requires the isolated paired device fixture.");
test("a paired daemon offers only the prompt owner's current OCW tools and retires old grants", async ({
  browser,
}, info) => {
  test.setTimeout(360000);
  await exerciseWorkspaceTools(browser, info.project.name);
});
