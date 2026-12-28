import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TRAY_FOG_FADE_MS, trayFogStep, useTrayFog } from "./tray-fog";

/**
 * Phase 33 D-01 (UI-SPEC § 2.3, § 3): the tray fog's fade state. The pure step decides every transition; the hook only
 * starts in the right phase and keeps the node mounted for the 600 ms CSS fade.
 */

describe("trayFogStep", () => {
  it("fades over 600 ms", () => {
    expect(TRAY_FOG_FADE_MS).toBe(600);
  });

  it("turns on whenever the interview runs, cancelling a fade", () => {
    expect(trayFogStep("off", true, false)).toEqual({ phase: "on" });
    expect(trayFogStep("on", true, false)).toEqual({ phase: "on" });
    expect(trayFogStep("leaving", true, false)).toEqual({ phase: "on" });
    expect(trayFogStep("off", true, true)).toEqual({ phase: "on" });
    expect(trayFogStep("leaving", true, true)).toEqual({ phase: "on" });
  });

  it("leaves for 600 ms when the interview stops running", () => {
    expect(trayFogStep("on", false, false)).toEqual({ phase: "leaving", settleAfter: TRAY_FOG_FADE_MS });
  });

  it("goes at once under reduced motion", () => {
    expect(trayFogStep("on", false, true)).toEqual({ phase: "off" });
    expect(trayFogStep("leaving", false, true)).toEqual({ phase: "off" });
  });

  it("starts no new timer while already leaving, and stays off when off", () => {
    expect(trayFogStep("leaving", false, false)).toEqual({ phase: "leaving" });
    expect(trayFogStep("off", false, false)).toEqual({ phase: "off" });
    expect(trayFogStep("off", false, true)).toEqual({ phase: "off" });
  });
});

function Probe({ active }: { active: boolean }) {
  return <span>{useTrayFog(active)}</span>;
}

describe("useTrayFog", () => {
  it("renders on at once while the interview runs", () => {
    expect(renderToStaticMarkup(<Probe active />)).toBe("<span>on</span>");
  });

  it("renders off otherwise", () => {
    expect(renderToStaticMarkup(<Probe active={false} />)).toBe("<span>off</span>");
  });
});
