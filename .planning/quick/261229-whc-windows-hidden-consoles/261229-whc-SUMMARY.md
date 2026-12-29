# 261229-whc: Windows no longer shows terminals the app starts

**Seen.** On Windows, empty PowerShell windows opened over the app.

**Cause.** The local runtime has no console on Windows. A console program started from it opens a window of its own unless
the call passes `windowsHide: true`, and 18 calls did not. The only one of ours that starts PowerShell is the official
installer of a missing Claude Code or Codex (ADR-0134). Its output is captured, so the window stays empty, and a failed
install is tried again after 10, 20, 40 minutes and so on. The rest are Codex, `git` and version checks.

**Changed**

- Every such call in `apps/local-runtime` and `apps/desktop` hides its window.
- Semgrep rule `ocw.windows-visible-console` refuses a new one without it. It found the 18 before the change.

**Checked**

- The new test of the Windows installer fails without the change and passes with it.
- 2,936 unit tests of the runtime and the desktop app, types, Biome, and the guard's Semgrep and fixtures. No
  `pnpm verify`.

**Not checked.** A Windows computer. Which of the calls opened the window in the report is inferred from the code. A
terminal that Codex or Claude Code opens with its own flags is outside this change.

**Deploy.** Desktop app for Windows (new installer), which carries the runtime.
