# Keep the OCW identity for an empty Codex thread

The restart test failed when the server supplied a Codex runtime ID despite no turn having run. Skip the resume ID only when no prompt has ever been dispatched. Retain it for used sessions, including legacy history and previously dispatched work returned to the queue. The restart and Work Zone integration suites passed all 34 tests. All 12 typecheck tasks passed.
