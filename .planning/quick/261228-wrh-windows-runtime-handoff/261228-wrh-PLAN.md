# Windows runtime handoff

Base fd55ecba4 (staging). On Windows the desktop stays at "Runtime unavailable" and Claude Code and Codex at "Checking…". The
daemon detects and installs both, so nothing after it runs.

1. Recognise the handoff descriptor by its mode. Node's `Stats.isFIFO()` always answers false on Windows, so the daemon
   refused every desktop launch there.
2. Open the two private channels as `overlapped`, from one tested helper. A plain `pipe` is synchronous in a Windows
   child, where a pending read can hold back the challenge the daemon writes. macOS and Linux treat both the same.
3. Pass the variables the vendors' Windows installers read (`OS`, `PROCESSOR_ARCHITECTURE`, `ComSpec`, `SystemDrive`).
   Codex's stops with "supports Windows only" without `OS`.
4. Run the shipped v0.7.5 runtime with and without the change, then `pnpm verify`.
