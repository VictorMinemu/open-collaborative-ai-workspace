import {
  PERMISSION_MODE_HINTS,
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_ORDER,
  type PermissionModeControl,
  type WorkSessionLifecycle,
} from "@ocw/contracts";
import { Lock, LockOpen } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  controlReasonText,
  hostAvailable,
  OfflineStatus,
  PERMISSION_MODES,
  permissionModeMeta,
} from "./meta";

/** 07.22 D-11 (WZE-03): one vocabulary for the modes, from `@ocw/contracts`; icons and the warning tone stay here. */
describe("PERMISSION_MODES", () => {
  it("lists the modes in the contracts order", () => {
    expect(PERMISSION_MODES.map((m) => m.value)).toEqual([...PERMISSION_MODE_ORDER]);
  });

  it("takes every label and hint from the contracts maps", () => {
    for (const m of PERMISSION_MODES) {
      expect(m.label).toBe(PERMISSION_MODE_LABELS[m.value]);
      expect(m.hint).toBe(PERMISSION_MODE_HINTS[m.value]);
    }
    expect(PERMISSION_MODES.map((m) => m.label)).toEqual([
      "Ask first",
      "Edit without asking",
      "Automatic",
      "Full access",
      "Plan only",
    ]);
  });

  it("keeps Full access as the only warning, with the open lock", () => {
    const full = permissionModeMeta("fullAccess");
    expect(full).toMatchObject({ tone: "warning", icon: LockOpen });
    expect(PERMISSION_MODES.filter((m) => m.tone === "warning").map((m) => m.value)).toEqual(["fullAccess"]);
    expect(permissionModeMeta("default")?.icon).toBe(Lock);
  });

  it("names a mode in plain words", () => {
    expect(permissionModeMeta("acceptEdits")?.label).toBe("Edit without asking");
    expect(permissionModeMeta("unknown")).toBeUndefined();
  });
});

/** P-08 and 07.16 (D-04, PD-07): why an option is unavailable, in one sentence. */
describe("controlReasonText", () => {
  const ctx = { runtime: "claude-code" } as const;

  it("bot_profile names the bot's Work Zone profile", () => {
    expect(controlReasonText({ reason: "bot_profile", detail: null }, ctx)).toBe(
      "Above this bot's Work Zone profile",
    );
  });

  it("member reasons are unchanged", () => {
    expect(controlReasonText({ reason: "org_policy", detail: null }, ctx)).toBe(
      "Not allowed by your organization",
    );
    expect(controlReasonText({ reason: "not_confirmed", detail: null }, ctx)).toBeNull();
    expect(controlReasonText({ reason: null, detail: null }, ctx)).toBeNull();
  });

  it("device_grant names the highest mode the grant allows in plain words", () => {
    const modes: PermissionModeControl[] = [
      { value: "default", available: true, reason: null, detail: null },
      { value: "acceptEdits", available: true, reason: null, detail: null },
      { value: "fullAccess", available: false, reason: "device_grant", detail: null },
    ];
    expect(controlReasonText({ reason: "device_grant", detail: null }, { ...ctx, modes })).toBe(
      "Your access to this device allows up to Edit without asking",
    );
  });
});

describe("OfflineStatus", () => {
  const since = "2026-10-27T11:04:12.000Z";
  const display = (status: WorkSessionLifecycle, offlineSince?: string | null) =>
    renderToStaticMarkup(createElement(OfflineStatus, { status, offlineSince }));
  it("presents the first server time in the viewer's locale until a return is confirmed", () => {
    for (const status of ["host_offline", "provisioning"] as const) {
      const html = display(status, since);
      expect(html).toContain('role="status"');
      expect(html).toContain("Host offline since ");
      expect(html).toContain(`dateTime="${since}"`);
      expect(html).toContain(
        new Date(since).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
      );
    }
    expect(display("idle", since)).toBe("");
    expect(display("draft", since)).toBe("");
    expect(display("archived", since)).toBe("");
    expect(display("provisioning")).toBe("");
  });
  it("leaves an unknown historical timestamp unstated", () => {
    for (const stamp of [null, undefined, "bad timestamp"]) {
      const html = display("host_offline", stamp);
      expect(html).toContain("Host offline");
      expect(html).not.toContain("since");
      expect(html).not.toContain("<time");
    }
  });
  it("disables host effects even when the device link reconnects before a session", () => {
    const parked = { status: "host_offline" as const, deviceOnline: true };
    expect(hostAvailable(parked)).toBe(false);
    expect(hostAvailable({ ...parked, status: "provisioning", offlineSince: since })).toBe(false);
    expect(hostAvailable({ ...parked, status: "running", deviceOnline: false })).toBe(false);
    expect(hostAvailable({ ...parked, status: "idle" })).toBe(true);
  });
});
