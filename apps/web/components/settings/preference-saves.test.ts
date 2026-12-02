import { DEFAULT_WORK_ZONE_USER_PREFERENCES, type WorkZoneUserPreferences } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { preferenceSaves } from "./preference-saves";

/**
 * Settings › Work Zone saves (review WR-02): one PUT at a time, in the order the person made the changes; what the form
 * shows is the last saved row with every change still waiting on top; a failed save goes back to the last saved row
 * (never to the values the form had when that change began).
 */

const prefs = (p: Partial<WorkZoneUserPreferences> = {}): WorkZoneUserPreferences => ({
  ...DEFAULT_WORK_ZONE_USER_PREFERENCES,
  ...p,
});

type Patch = Parameters<ReturnType<typeof preferenceSaves>["change"]>[0];

/** A fake PUT the test answers by hand: `sent` lists each body as it goes out. */
function fakeServer(start: WorkZoneUserPreferences) {
  let row = start;
  const sent: Array<{ patch: Patch; ok: () => void; fail: (e: unknown) => void }> = [];
  const send = (patch: Patch) =>
    new Promise<WorkZoneUserPreferences>((resolve, reject) => {
      sent.push({
        patch,
        ok: () => {
          row = { ...row, ...patch };
          resolve(row);
        },
        fail: reject,
      });
    });
  return { sent, send };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("preferenceSaves", () => {
  it("sends one save at a time, in order, and shows every waiting change on top of the saved row", async () => {
    const server = fakeServer(prefs());
    const saves = preferenceSaves(prefs(), server.send);
    const a = saves.change({ rememberLastMode: false });
    const b = saves.change({ defaultPermissionMode: "fullAccess" });
    expect(saves.shown()).toEqual(prefs({ rememberLastMode: false, defaultPermissionMode: "fullAccess" }));
    await tick();
    expect(server.sent.map((s) => s.patch)).toEqual([{ rememberLastMode: false }]);

    server.sent[0]!.ok();
    expect((await a).ok).toBe(true);
    await tick();
    expect(server.sent.map((s) => s.patch)).toEqual([
      { rememberLastMode: false },
      { defaultPermissionMode: "fullAccess" },
    ]);
    server.sent[1]!.ok();
    const done = await b;
    expect(done.ok).toBe(true);
    expect(done.shown).toEqual(prefs({ rememberLastMode: false, defaultPermissionMode: "fullAccess" }));
  });

  it("a failed save goes back to the last saved row, keeping a change still waiting", async () => {
    const server = fakeServer(prefs());
    const saves = preferenceSaves(prefs(), server.send);
    const a = saves.change({ defaultPermissionMode: "fullAccess" });
    const b = saves.change({ rememberLastMode: false });
    await tick();
    server.sent[0]!.fail(new Error("Forbidden"));
    const failed = await a;
    expect(failed.ok).toBe(false);
    expect(failed.shown).toEqual(prefs({ rememberLastMode: false }));
    await tick();
    server.sent[1]!.ok();
    expect((await b).shown).toEqual(prefs({ rememberLastMode: false }));
  });

  it("after a newer save succeeded, a later failure never restores the values from before it", async () => {
    const server = fakeServer(prefs());
    const saves = preferenceSaves(prefs(), server.send);
    const a = saves.change({ rememberLastMode: false });
    await tick();
    server.sent[0]!.ok();
    await a;
    const b = saves.change({ defaultPermissionMode: "plan" });
    await tick();
    server.sent[1]!.fail(new Error("offline"));
    expect((await b).shown).toEqual(prefs({ rememberLastMode: false }));
  });

  it("a saved row from elsewhere (another tab, a recorded last mode) replaces the base, waiting changes stay on top", async () => {
    const server = fakeServer(prefs());
    const saves = preferenceSaves(prefs(), server.send);
    void saves.change({ defaultPermissionMode: "auto" });
    expect(saves.confirm(prefs({ lastPermissionMode: "plan", rememberLastMode: false }))).toEqual(
      prefs({ lastPermissionMode: "plan", rememberLastMode: false, defaultPermissionMode: "auto" }),
    );
  });
});
