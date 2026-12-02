import { describe, expect, it } from "vitest";
import { RUNTIME_BYPASS_LITERALS } from "./session-events";
import {
  DEFAULT_WORK_ZONE_USER_PREFERENCES,
  preferredPermissionMode,
  UpdateWorkZoneUserPreferencesRequest,
  WorkZoneUserPreferences,
} from "./work-zone-preferences";

describe("WorkZoneUserPreferences (07.13.1.1.3 D-01, D-02)", () => {
  it("parses the defaults and a saved preference", () => {
    expect(WorkZoneUserPreferences.parse(DEFAULT_WORK_ZONE_USER_PREFERENCES)).toEqual({
      defaultPermissionMode: "default",
      rememberLastMode: true,
      lastPermissionMode: null,
    });
    const saved = {
      defaultPermissionMode: "fullAccess",
      rememberLastMode: false,
      lastPermissionMode: "auto",
    } as const;
    expect(WorkZoneUserPreferences.parse(saved)).toEqual(saved);
  });

  it("refuses every runtime bypass literal in either mode", () => {
    // Taken from RUNTIME_BYPASS_LITERALS (the guard keeps the literals themselves to the ADR-0012 path).
    for (const literal of RUNTIME_BYPASS_LITERALS) {
      for (const key of ["defaultPermissionMode", "lastPermissionMode"] as const) {
        expect(
          WorkZoneUserPreferences.safeParse({ ...DEFAULT_WORK_ZONE_USER_PREFERENCES, [key]: literal })
            .success,
          `${key} = ${literal}`,
        ).toBe(false);
      }
      expect(UpdateWorkZoneUserPreferencesRequest.safeParse({ defaultPermissionMode: literal }).success).toBe(
        false,
      );
    }
  });
});

describe("UpdateWorkZoneUserPreferencesRequest (strict partial, D-02, D-03)", () => {
  it("takes one or both editable keys", () => {
    expect(
      UpdateWorkZoneUserPreferencesRequest.safeParse({ defaultPermissionMode: "fullAccess" }).success,
    ).toBe(true);
    expect(UpdateWorkZoneUserPreferencesRequest.safeParse({ rememberLastMode: false }).success).toBe(true);
    expect(
      UpdateWorkZoneUserPreferencesRequest.safeParse({
        defaultPermissionMode: "plan",
        rememberLastMode: true,
      }).success,
    ).toBe(true);
  });

  it("refuses an empty body, the API-only last mode, unknown keys and wrong types", () => {
    const empty = UpdateWorkZoneUserPreferencesRequest.safeParse({});
    expect(empty.success).toBe(false);
    expect(empty.error?.issues[0]?.message).toBe("nothing to update");
    expect(UpdateWorkZoneUserPreferencesRequest.safeParse({ lastPermissionMode: "plan" }).success).toBe(
      false,
    );
    expect(
      UpdateWorkZoneUserPreferencesRequest.safeParse({ defaultPermissionMode: "plan", extra: 1 }).success,
    ).toBe(false);
    expect(UpdateWorkZoneUserPreferencesRequest.safeParse({ rememberLastMode: "yes" }).success).toBe(false);
  });
});

describe("preferredPermissionMode (D-04)", () => {
  it("prefers the last used mode only while remembering is on and one exists", () => {
    expect(
      preferredPermissionMode({
        defaultPermissionMode: "plan",
        rememberLastMode: true,
        lastPermissionMode: "auto",
      }),
    ).toBe("auto");
    expect(
      preferredPermissionMode({
        defaultPermissionMode: "fullAccess",
        rememberLastMode: true,
        lastPermissionMode: null,
      }),
    ).toBe("fullAccess");
    expect(
      preferredPermissionMode({
        defaultPermissionMode: "acceptEdits",
        rememberLastMode: false,
        lastPermissionMode: "auto",
      }),
    ).toBe("acceptEdits");
    expect(preferredPermissionMode(DEFAULT_WORK_ZONE_USER_PREFERENCES)).toBe("default");
  });
});
