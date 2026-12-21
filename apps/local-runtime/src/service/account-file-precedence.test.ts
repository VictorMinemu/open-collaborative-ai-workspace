import { describe, expect, it, vi } from "vitest";
import { registerPairingAuthority } from "../pair.js";
import { registerAccountFileCustody } from "./account-file-custody.js";

/** ADR-0110: a qualified supervisor (the ADR-0100 profile or an embedding desktop) always keeps
 * precedence. Account-file custody never replaces or joins an existing registration. */
describe("account-file custody precedence", () => {
  it("never registers when a supervisor already provides pairing or control", () => {
    registerPairingAuthority(async () => {
      throw new Error("qualified supervisor");
    });
    expect(registerAccountFileCustody("/tmp/ocw-precedence")).toBe(false);
  });

  it("never registers when only the control provider is present", async () => {
    vi.resetModules();
    const control = await import("../control-secret.js");
    const custody = await import("./account-file-custody.js");
    control.registerServiceControlProvider(async () => null);
    expect(custody.registerAccountFileCustody("/tmp/ocw-precedence")).toBe(false);
  });
});
