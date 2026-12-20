// Entry of the detached macOS swap helper (07.13.1, D-05), bundled to dist/main/mac-swap-helper.cjs and copied beside
// the staged app by mac-update.ts. The app starts it using a private copy of the verified Node executable,
// detached with no shell or stdio. The outcome goes to update-result.json.
// Exit codes: 0 installed, 1 failed (the result says why), 2 refused arguments.

import { approvedMacPublisher, assessMacApp, parseHelperArgs, runSwap, runTool } from "./mac-swap";

void (async () => {
  try {
    const args = parseHelperArgs(process.argv.slice(2));
    // Select the trusted publisher in this process, independently of argv.
    const result = await runSwap(args, {
      assess: (app, version) => assessMacApp(app, version, runTool, approvedMacPublisher()),
    });
    process.exitCode = result.outcome === "installed" ? 0 : 1;
  } catch {
    process.exitCode = 2;
  }
})();
