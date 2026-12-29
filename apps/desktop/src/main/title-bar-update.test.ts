// ADR-0162: what the title bar shows for each update state, and the closed list of what it may ask.
import { describe, expect, it } from "vitest";
import { TitleBarUpdate, TitleBarUpdateActionArgs } from "../shared/ipc";
import { type AppUpdateView, UPDATE_SENTENCES } from "./app-update";
import { offeredTitleBarAction, releasePage, titleBarUpdate } from "./title-bar-update";

const RELEASES = "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases";
const URL = `${RELEASES}/tag/v0.8.0`;
const v = (over: Partial<AppUpdateView> = {}): AppUpdateView => ({
  phase: "idle",
  fallback: null,
  notice: null,
  ...over,
});
const at = (over: Partial<AppUpdateView>) => titleBarUpdate(v({ version: "0.8.0", ...over }));

describe("titleBarUpdate", () => {
  it("shows nothing while there is nothing to do", () => {
    expect(titleBarUpdate(v())).toBeNull();
    expect(titleBarUpdate(v({ phase: "checking" }))).toBeNull();
    expect(titleBarUpdate(v({ fallback: "dmg" }))).toBeNull();
    expect(titleBarUpdate(v({ fallback: "deb", notice: UPDATE_SENTENCES.upToDate }))).toBeNull();
  });

  it("offers the one next step per state", () => {
    expect(titleBarUpdate(v({ phase: "checking", clicked: true }))).toMatchObject({
      tone: "progress",
      label: "Checking…",
    });
    expect(at({ phase: "available" })).toMatchObject({
      tone: "info",
      label: "Update available",
      primary: { action: "check", label: "Download v0.8.0" },
    });
    const downloading = at({ phase: "downloading", percent: 42 });
    expect(downloading).toMatchObject({ tone: "progress", label: "Downloading update", percent: 42 });
    expect(downloading?.primary).toBeUndefined();
    expect(at({ phase: "ready" })).toMatchObject({
      tone: "info",
      label: "Restart to update",
      primary: { action: "restart" },
    });
    expect(at({ phase: "waiting", running: 2, waitingFor: "sessions" })).toMatchObject({
      tone: "progress",
      label: "Waiting for 2 sessions to finish…",
      secondary: { action: "cancelWait", label: "Cancel" },
    });
    expect(at({ phase: "restarting" })).toMatchObject({ tone: "progress", label: "Restarting…" });
  });

  it("where the app cannot replace itself, says why and opens the download", () => {
    const deb = at({ phase: "fallback", fallback: "deb", url: URL });
    expect(deb).toMatchObject({ label: "Update available", primary: { action: "openRelease" } });
    expect(deb?.detail).toContain(".deb");
    expect(deb?.choose).toBeUndefined();
    expect(at({ phase: "fallback", fallback: "unwritable", url: URL })?.detail).toContain("this folder");
    for (const fallback of ["dmg", "translocated", "unwritable_outside_applications"] as const)
      expect(at({ phase: "fallback", fallback, url: URL })).toMatchObject({
        choose: true,
        primary: { action: "moveToApplications" },
        secondary: { action: "openRelease" },
      });
  });

  it("counts a required update down, lets it be postponed, and says what it waits for", () => {
    const required = { phase: "ready", required: true } as const;
    expect(at(required)).toMatchObject({ tone: "attention", label: "Required update" });
    expect(at({ phase: "available", required: true })).toMatchObject({
      tone: "attention",
      label: "Required update",
      primary: { action: "check" },
    });
    expect(at({ ...required, schedule: { kind: "countdown", at: 5000, canPostpone: true } })).toMatchObject({
      restartAt: 5000,
      primary: { action: "restart", label: "Restart now" },
      secondary: { action: "postpone", label: "Later" },
    });
    const last = at({ ...required, schedule: { kind: "countdown", at: 5000, canPostpone: false } });
    expect(last?.secondary).toBeUndefined();
    const postponed = at({ ...required, schedule: { kind: "postponed", at: 9000 } });
    expect(postponed).toMatchObject({ restartAt: 9000 });
    expect(postponed?.secondary).toBeUndefined();
    const waiting = (waitingFor: "sessions" | "unsent" | "runtime_update", running = 0) =>
      at({ ...required, schedule: { kind: "waiting", waitingFor, running, canPostpone: true } })?.detail;
    expect(waiting("sessions", 1)).toContain("1 session finishes");
    expect(waiting("sessions", 3)).toContain("3 sessions finish");
    expect(waiting("unsent")).toContain("text you have not sent");
    expect(waiting("runtime_update")).toContain("runtime update");
  });

  it("a failure says why and offers another try or the download", () => {
    const problem = { sentence: UPDATE_SENTENCES.checksumMismatch, version: "0.8.0" };
    expect(titleBarUpdate(v({ problem }))).toEqual({
      tone: "problem",
      label: "Update failed",
      detail: UPDATE_SENTENCES.checksumMismatch,
      choose: true,
      primary: { action: "check", label: "Try again" },
      secondary: { action: "openRelease", label: "Download" },
    });
    expect(at({ phase: "ready", problem })?.primary).toEqual({ action: "restart", label: "Try again" });
    // Trying again hides it.
    expect(at({ phase: "downloading", percent: 1, problem })?.tone).toBe("progress");
  });

  it("every state fits the wire schema and carries no address or path", () => {
    for (const phase of [
      "idle",
      "checking",
      "available",
      "downloading",
      "ready",
      "waiting",
      "restarting",
      "fallback",
    ] as const)
      for (const fallback of [null, "deb", "dmg", "unwritable", "unsupported", "not_release"] as const)
        for (const required of [undefined, true] as const)
          for (const problem of [undefined, { sentence: UPDATE_SENTENCES.checkFailed }]) {
            const view = at({
              phase,
              fallback,
              required,
              problem,
              clicked: true,
              percent: 1,
              running: 1,
              url: URL,
            });
            if (view) expect(TitleBarUpdate.parse(view)).toEqual(view);
            expect(JSON.stringify(view)).not.toMatch(/https?:|[/\\]/);
          }
  });
});

describe("what the page may ask", () => {
  it("only the actions on screen, from a closed list", () => {
    const ready = v({ phase: "ready", version: "0.8.0" });
    expect(offeredTitleBarAction(ready, "restart")).toBe(true);
    for (const action of ["check", "cancelWait", "postpone", "openRelease", "moveToApplications"] as const)
      expect(offeredTitleBarAction(ready, action)).toBe(false);
    expect(offeredTitleBarAction(v(), "check")).toBe(false);
    for (const bad of ["install", "setChannel", "", null, { action: "restart" }, ["restart"]])
      expect(TitleBarUpdateActionArgs.safeParse(bad).success).toBe(false);
  });

  it("the download address is the main process's own, always a release page", () => {
    expect(releasePage(v({ phase: "fallback", version: "0.8.0", url: URL }))).toBe(URL);
    expect(releasePage(v({ problem: { sentence: "x", version: "0.8.0-staging.2" } }))).toBe(
      `${RELEASES}/tag/v0.8.0-staging.2`,
    );
    expect(releasePage(v({ problem: { sentence: "x" } }))).toBe(`${RELEASES}/latest`);
  });
});

describe("a required restart that was refused", () => {
  const schedule = { kind: "countdown", at: 1_900_000_000_000, canPostpone: true } as const;
  it("says why and keeps the countdown and Later", () => {
    for (const sentence of Object.values(UPDATE_SENTENCES)) {
      const shown = at({ phase: "ready", required: true, schedule, problem: { sentence, version: "0.8.0" } });
      expect(() => TitleBarUpdate.parse(shown)).not.toThrow();
      expect(shown).toMatchObject({
        tone: "problem",
        label: "Update not installed",
        restartAt: schedule.at,
        choose: true,
        primary: { action: "restart", label: "Try again" },
        secondary: { action: "postpone", label: "Later" },
      });
      expect(shown?.detail).toContain(sentence);
    }
  });

  it("offers the download once it cannot be postponed", () => {
    const shown = at({
      phase: "ready",
      required: true,
      schedule: { ...schedule, canPostpone: false },
      problem: { sentence: UPDATE_SENTENCES.installFailed, version: "0.8.0" },
    });
    expect(shown?.secondary).toEqual({ action: "openRelease", label: "Download" });
  });
});
