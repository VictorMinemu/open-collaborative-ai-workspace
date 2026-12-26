import { describe, expect, it, vi } from "vitest";
import { chooseProjectFolder } from "./choose-project-folder";

const MINE = "01a11635-d6e7-7c87-9f17-0000000000c4";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000c5";
const REF = "5a0f7c0a-3f0f-4d0e-8a43-0d7f0b6f1e11";
const PATH = "/Users/ana/Projects/garden";

const deps = (offered: unknown, picked: string | null = PATH) => ({
  deviceId: MINE as string | null,
  pick: vi.fn(async () => picked),
  offer: vi.fn(async (_path: string) => offered),
  active: () => true,
});

describe("chooseProjectFolder (ADR-0128)", () => {
  it("answers the runtime's reference and the name, never the path", async () => {
    const d = deps({ ok: true, folder: REF, name: "garden", project: false });
    const result = await chooseProjectFolder(MINE, d);
    expect(result).toEqual({ ok: true, folder: REF, name: "garden" });
    expect(d.offer).toHaveBeenCalledWith(PATH);
    expect(JSON.stringify(result)).not.toContain("/Users");
  });

  it("never opens the picker for another computer or an unpaired app", async () => {
    const d = deps(null);
    expect(await chooseProjectFolder(OTHER, d)).toEqual({ ok: false, reason: "other_device" });
    expect(await chooseProjectFolder(MINE, { ...d, deviceId: null })).toEqual({
      ok: false,
      reason: "other_device",
    });
    expect(d.pick).not.toHaveBeenCalled();
  });

  it("says why nothing was chosen", async () => {
    const reason = async (offered: unknown, picked?: string | null) => {
      const r = await chooseProjectFolder(MINE, deps(offered, picked));
      return r.ok ? null : r.reason;
    };
    expect(await reason(null, null)).toBe("canceled");
    expect(await reason({ ok: false, reason: "folder_refused" })).toBe("refused");
    expect(await reason({ ok: false, reason: "off" })).toBe("failed");
    expect(await reason({ ok: true, folder: REF, name: "garden", project: true })).toBe("in_use");
    // An older runtime, or an answer with a path in it.
    expect(await reason({ ok: true, folder: REF, name: "garden", project: false, path: PATH })).toBe(
      "failed",
    );
    const failing = { ...deps(null), offer: vi.fn(async () => Promise.reject(new Error(PATH))) };
    expect(await chooseProjectFolder(MINE, failing)).toEqual({ ok: false, reason: "failed" });
  });
});
