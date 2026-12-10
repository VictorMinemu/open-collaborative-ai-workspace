import {
  DEFAULT_WORK_ZONE_USER_PREFERENCES,
  PERMISSION_MODE_LABELS,
  type PermissionMode,
  type WorkZoneUserPreferences,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { keptPick, preferencesForStart, resolveStartMode, startModeNote } from "./new-session-mode";

/**
 * 07.13.1.1.3 D-04: which mode the New session dialog shows, the note when the preferred one is lowered, and whether
 * the start may record it as the person's last used mode (`rememberMode`, D-03).
 */

const ALL: PermissionMode[] = ["default", "acceptEdits", "auto", "fullAccess", "plan"];
const opts = (available: PermissionMode[], shown: PermissionMode[] = ALL) =>
  shown.map((value) => ({ value, available: available.includes(value) }));
const prefs = (p: Partial<WorkZoneUserPreferences>): WorkZoneUserPreferences => ({
  ...DEFAULT_WORK_ZONE_USER_PREFERENCES,
  ...p,
});

describe("resolveStartMode", () => {
  it("opens on Ask first while the preferences load or after a failed load, and records nothing", () => {
    expect(
      resolveStartMode({ prefs: undefined, picked: null, options: opts(ALL), optionsFinal: true }),
    ).toEqual({
      mode: "default",
      note: null,
      remember: false,
    });
  });

  it("follows the default mode while remembering is off, whatever was used last", () => {
    const p = prefs({
      defaultPermissionMode: "fullAccess",
      rememberLastMode: false,
      lastPermissionMode: "auto",
    });
    expect(resolveStartMode({ prefs: p, picked: null, options: opts(ALL), optionsFinal: true })).toEqual({
      mode: "fullAccess",
      note: null,
      remember: true,
    });
  });

  it("follows the last used mode while remembering is on, else the default", () => {
    const last = prefs({ defaultPermissionMode: "plan", rememberLastMode: true, lastPermissionMode: "auto" });
    expect(resolveStartMode({ prefs: last, picked: null, options: opts(ALL), optionsFinal: true }).mode).toBe(
      "auto",
    );
    const none = prefs({
      defaultPermissionMode: "acceptEdits",
      rememberLastMode: true,
      lastPermissionMode: null,
    });
    expect(resolveStartMode({ prefs: none, picked: null, options: opts(ALL), optionsFinal: true }).mode).toBe(
      "acceptEdits",
    );
  });

  it("lowers an unavailable preference to the highest available mode under it, with the note once controls load", () => {
    const p = prefs({ defaultPermissionMode: "fullAccess", rememberLastMode: false });
    const options = opts(["default", "acceptEdits", "auto", "plan"]);
    expect(resolveStartMode({ prefs: p, picked: null, options, optionsFinal: true })).toEqual({
      mode: "auto",
      note: "Full access isn't available here, so this session starts in Automatic.",
      remember: false,
    });
  });

  it("keeps the preference out until the device's controls load (or after they fail): Ask first, nothing recorded", () => {
    // Review WR-03: before the catalog is known the dialog lists the legacy modes as available; trusting them would
    // send a preference the device may refuse, or lower Full access to Edit without asking with no note.
    const legacy = opts(["default", "acceptEdits", "plan"], ["default", "acceptEdits", "plan"]);
    for (const defaultPermissionMode of ["acceptEdits", "plan", "auto", "fullAccess"] as const) {
      const p = prefs({ defaultPermissionMode, rememberLastMode: false });
      expect(resolveStartMode({ prefs: p, picked: null, options: legacy, optionsFinal: false })).toEqual({
        mode: "default",
        note: null,
        remember: false,
      });
    }
    // A mode the person picks meanwhile still wins for this session.
    expect(
      resolveStartMode({
        prefs: prefs({ defaultPermissionMode: "fullAccess" }),
        picked: "plan",
        options: legacy,
        optionsFinal: false,
      }),
    ).toEqual({ mode: "plan", note: null, remember: true });
  });

  it("lowers a preference the runtime hides", () => {
    const p = prefs({ defaultPermissionMode: "auto", rememberLastMode: false });
    const options = opts(["default", "acceptEdits", "plan"], ["default", "acceptEdits", "plan"]);
    expect(resolveStartMode({ prefs: p, picked: null, options, optionsFinal: true })).toEqual({
      mode: "acceptEdits",
      note: "Automatic isn't available here, so this session starts in Edit without asking.",
      remember: false,
    });
  });

  it("takes Plan only under Ask first, and the first available option when nothing ranks under the preference", () => {
    const sup = prefs({ defaultPermissionMode: "default", rememberLastMode: false });
    const r1 = resolveStartMode({
      prefs: sup,
      picked: null,
      options: opts(["plan", "auto"]),
      optionsFinal: true,
    });
    expect(r1.mode).toBe("plan");
    expect(r1.note).toBe("Ask first isn't available here, so this session starts in Plan only.");
    expect(r1.remember).toBe(false);

    const plan = prefs({ defaultPermissionMode: "plan", rememberLastMode: false });
    const r2 = resolveStartMode({
      prefs: plan,
      picked: null,
      options: opts(["acceptEdits", "auto"]),
      optionsFinal: true,
    });
    expect(r2.mode).toBe("acceptEdits");
    expect(r2.note).toBe("Plan only isn't available here, so this session starts in Edit without asking.");
    expect(r2.remember).toBe(false);
  });

  it("lets an available pick win for this session, and ignores a pick the device does not offer", () => {
    const p = prefs({ defaultPermissionMode: "plan", rememberLastMode: false });
    expect(
      resolveStartMode({ prefs: p, picked: "acceptEdits", options: opts(ALL), optionsFinal: true }),
    ).toEqual({
      mode: "acceptEdits",
      note: null,
      remember: true,
    });
    expect(
      resolveStartMode({ prefs: undefined, picked: "acceptEdits", options: opts(ALL), optionsFinal: true }),
    ).toEqual({ mode: "acceptEdits", note: null, remember: true });

    const full = prefs({ defaultPermissionMode: "auto", rememberLastMode: false });
    expect(
      resolveStartMode({
        prefs: full,
        picked: "fullAccess",
        options: opts(["default", "acceptEdits", "auto", "plan"]),
        optionsFinal: true,
      }),
    ).toEqual({ mode: "auto", note: null, remember: true });
  });

  it("falls back to Ask first, recording nothing, when nothing is available or there is no option at all", () => {
    const p = prefs({ defaultPermissionMode: "auto", rememberLastMode: false });
    expect(resolveStartMode({ prefs: p, picked: null, options: opts([]), optionsFinal: true })).toEqual({
      mode: "default",
      note: null,
      remember: false,
    });
    expect(resolveStartMode({ prefs: p, picked: null, options: [], optionsFinal: true })).toEqual({
      mode: "default",
      note: null,
      remember: false,
    });
    expect(resolveStartMode({ prefs: undefined, picked: null, options: [], optionsFinal: true })).toEqual({
      mode: "default",
      note: null,
      remember: false,
    });
  });
});

describe("preferencesForStart (review IN-01)", () => {
  it("uses the loaded preference, and none after a failed refetch even with an older one cached", () => {
    const p = prefs({ defaultPermissionMode: "fullAccess" });
    expect(preferencesForStart({ data: p, isError: false })).toEqual(p);
    expect(preferencesForStart({ data: undefined, isError: false })).toBeUndefined();
    expect(preferencesForStart({ data: p, isError: true })).toBeUndefined();
  });
});

describe("keptPick (review IN-05)", () => {
  it("drops a pick the current device, runtime or model does not offer, for good", () => {
    expect(keptPick("fullAccess", opts(["default", "acceptEdits", "plan"]))).toBeNull();
    expect(keptPick("fullAccess", opts(["default", "fullAccess"]))).toBe("fullAccess");
    expect(keptPick(null, opts(ALL))).toBeNull();
  });

  it("keeps it while there is no option list at all", () => {
    expect(keptPick("plan", [])).toBe("plan");
  });
});

describe("startModeNote", () => {
  it("names both modes with the composer's labels", () => {
    expect(startModeNote("plan", "default")).toBe(
      "Plan only isn't available here, so this session starts in Ask first.",
    );
  });

  it("uses the plain names (D-11, UI-SPEC § 8) for every pair, never the old ones", () => {
    const modes = Object.keys(PERMISSION_MODE_LABELS) as PermissionMode[];
    for (const preferred of modes) {
      for (const mode of modes) {
        const note = startModeNote(preferred, mode);
        expect(note).toBe(
          `${PERMISSION_MODE_LABELS[preferred]} isn't available here, so this session starts in ${PERMISSION_MODE_LABELS[mode]}.`,
        );
        expect(note).not.toMatch(/Supervised|Auto-accept edits|\bAuto\b|\bPlan\b(?! only)/);
      }
    }
    expect(startModeNote("acceptEdits", "auto")).toBe(
      "Edit without asking isn't available here, so this session starts in Automatic.",
    );
  });
});
