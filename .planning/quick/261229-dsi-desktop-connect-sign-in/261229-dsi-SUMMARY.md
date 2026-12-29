# Quick 261229-dsi: a connector sign-in opens the browser from the desktop app

**Problem.** In the installed app, the sign-in button of a connect card stayed on "Opening Gmail…" and no browser opened. Every sign-in that goes to the provider with `location.assign` had it (chat cards, Connections, Settings).

**Cause.** Electron asks `will-frame-navigate` first, for the top frame too, and does not emit `will-navigate` once that event is refused. `guardInstalledFrames` refused every top-frame navigation there. `installedActions`, which hands the address to the system browser, listens to `will-navigate` and never ran. `2cc782fe7` fixed the lease that ended too early, a second condition of the same handoff, but its tests emitted the events by hand and did not see this one.

**Fix.** The frame guard leaves the top frame to `will-navigate`. That event is still refused in every installed window from its creation, and the private session still cancels any main-frame request but the workspace page. What may reach the browser is unchanged: http(s) only, asked by the top frame, with a signed-in member.

**Checks.**
- Unit test in Electron's event order: failed before, passes now. All 1,262 desktop main-process tests pass.
- New real-Electron test in `window-hardening.e2e.ts` (only `shell.openExternal` replaced): failed before, passes now. It needs no package.
- Types and Biome are clean.
- Not run: `workspace-origin.e2e.ts`, which needs a packaged app. It now watches `will-navigate` for the refusal.
