import { describe, expect, it, vi } from "vitest";
import {
  AT_LOGIN_ARG,
  createLoginItem,
  type LoginItemReason,
  type LoginItemRecord,
  type LoginItemSystem,
  loginItemPlace,
  loginItemQuestion,
  openedAtLogin,
} from "./login-item";

const BOOT = 1_800_000_000_000;
const HOUR = 3_600_000;

type Status = "not-registered" | "enabled" | "requires-approval" | "not-found";

/** macOS as Electron reports it. `stuck`: the system keeps its own answer whatever the app asks for. */
function mac(status: Status = "not-registered", stuck = false) {
  const state = { status, atLogin: false };
  const system = {
    read: vi.fn(() => ({
      openAtLogin: state.status === "enabled",
      wasOpenedAtLogin: state.atLogin,
      status: state.status,
    })),
    write: vi.fn((on: boolean) => {
      if (!stuck) state.status = on ? "enabled" : "not-registered";
    }),
  } satisfies LoginItemSystem;
  return { state, system };
}

function windows(run: boolean, approved: boolean) {
  const state = { run, approved };
  const system = {
    read: vi.fn(() => ({
      openAtLogin: state.run,
      executableWillLaunchAtLogin: state.run && state.approved,
    })),
    write: vi.fn((on: boolean) => {
      state.run = on;
      state.approved = on;
    }),
  } satisfies LoginItemSystem;
  return { state, system };
}

function setup(
  over: { system: LoginItemSystem } & Partial<
    Pick<Parameters<typeof createLoginItem>[0], "platform" | "place" | "save">
  >,
  first?: LoginItemRecord,
) {
  const disk: { record: LoginItemRecord | undefined } = { record: first };
  const world = { paired: true, ready: true };
  const deps = {
    platform: "darwin",
    place: () => "ready" as const,
    version: "0.8.4",
    bootedAt: BOOT,
    record: () => disk.record,
    save: vi.fn(async (next: LoginItemRecord) => {
      disk.record = next;
    }),
    paired: () => world.paired,
    ready: () => world.ready,
    ask: vi.fn<(reason: LoginItemReason) => Promise<boolean>>(async () => false),
    refused: vi.fn(),
    changed: vi.fn(),
    ...over,
  };
  return { item: createLoginItem(deps), deps, disk, world };
}
const seen = (over: Partial<LoginItemRecord> = {}): LoginItemRecord => ({
  offered: false,
  bootedAt: BOOT,
  version: "0.8.4",
  on: false,
  ...over,
});

describe("the menu item", () => {
  it("is off until the person turns it on, and starting never writes", async () => {
    const { system } = mac();
    const { item } = setup({ system });
    await item.start(false);
    await item.check();
    expect(item.menu()).toMatchObject({ checked: false, enabled: true });
    expect(system.write).not.toHaveBeenCalled();
    await item.toggle();
    expect(system.write).toHaveBeenCalledExactlyOnceWith(true);
    expect(item.menu()).toMatchObject({ checked: true });
    await item.toggle();
    expect(system.write).toHaveBeenLastCalledWith(false);
    expect(item.menu()).toMatchObject({ checked: false });
  });

  it("follows what the person changes in the system's settings and never puts it back", async () => {
    const { system, state } = mac("enabled");
    const { item, deps } = setup({ system }, seen({ offered: true, on: true }));
    await item.start(true);
    expect(item.menu()).toMatchObject({ checked: true });
    for (const status of ["requires-approval", "not-registered", "not-found"] as const) {
      state.status = "enabled";
      await item.check();
      deps.changed.mockClear();
      state.status = status;
      await item.check();
      expect(item.menu()).toMatchObject({ checked: false });
      expect(deps.changed).toHaveBeenCalledOnce();
    }
    expect(system.write).not.toHaveBeenCalled();
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it("says so when macOS keeps it off", async () => {
    const { system } = mac("requires-approval", true);
    const { item, deps } = setup({ system });
    await item.start(false);
    await item.toggle();
    expect(deps.refused).toHaveBeenCalledOnce();
    expect(item.menu()).toMatchObject({ checked: false });
  });

  it("survives a system call that throws", async () => {
    const { system } = mac();
    system.write.mockImplementation(() => {
      throw new Error("no");
    });
    const { item, deps } = setup({ system });
    await item.start(false);
    await item.toggle();
    expect(deps.refused).toHaveBeenCalledOnce();
    system.read.mockImplementation(() => {
      throw new Error("no");
    });
    await item.check();
    expect(item.menu()).toMatchObject({ checked: false });
  });

  it("reads Task Manager's switch on Windows; a press in the menu turns it on again", async () => {
    const { system, state } = windows(true, true);
    const { item, deps } = setup({ system, platform: "win32" }, seen({ on: true }));
    await item.start(false);
    expect(item.menu()).toMatchObject({ checked: true });
    state.approved = false;
    await item.check();
    expect(item.menu()).toMatchObject({ checked: false });
    expect(system.write).not.toHaveBeenCalled();
    expect(deps.ask).not.toHaveBeenCalled();
    await item.toggle();
    expect(item.menu()).toMatchObject({ checked: true });
  });

  it("is absent where it cannot work, and asks to move the app first on a disk image", async () => {
    const { system } = mac();
    const none = setup({ system, place: () => null });
    await none.item.start(false);
    await none.item.check();
    await none.item.toggle();
    expect(none.item.menu()).toBeNull();
    expect(none.deps.save).not.toHaveBeenCalled();
    const image = setup({ system, place: () => "move" as const });
    await image.item.start(false);
    await image.item.check();
    expect(image.item.menu()).toMatchObject({ enabled: false, checked: false });
    expect(image.deps.ask).not.toHaveBeenCalled();
    expect(system.read).not.toHaveBeenCalled();
    expect(system.write).not.toHaveBeenCalled();
  });
});

describe("the question", () => {
  it("comes once after pairing, when the main window is in front, and is remembered before it shows", async () => {
    const { system } = mac();
    const { item, deps, disk, world } = setup({ system });
    world.paired = false;
    world.ready = false;
    deps.ask.mockImplementation(async () => {
      expect(disk.record?.offered).toBe(true);
      return false;
    });
    await item.start(false);
    await item.check();
    world.paired = true;
    await item.check();
    expect(deps.ask).not.toHaveBeenCalled();
    world.ready = true;
    await item.check();
    expect(deps.ask).toHaveBeenCalledExactlyOnceWith("paired");
    await item.check();
    world.paired = false;
    await item.check();
    world.paired = true;
    await item.check();
    expect(deps.ask).toHaveBeenCalledOnce();
    expect(system.write).not.toHaveBeenCalled();
  });

  it("turns it on only when the person says yes", async () => {
    const { system } = mac();
    const { item, deps, world } = setup({ system });
    world.paired = false;
    deps.ask.mockResolvedValue(true);
    await item.start(false);
    world.paired = true;
    await item.check();
    expect(system.write).toHaveBeenCalledExactlyOnceWith(true);
    expect(item.menu()).toMatchObject({ checked: true });
  });

  it("comes at the first start after a restart that did not open the app", async () => {
    const { system } = mac();
    const { item, deps } = setup({ system }, seen({ bootedAt: BOOT - 24 * HOUR }));
    await item.start(false);
    await item.check();
    expect(deps.ask).toHaveBeenCalledExactlyOnceWith("restart");
  });

  it.each([
    ["the first start of a version that has this", undefined, false, true],
    ["the app opened again without a restart", seen(), false, true],
    ["a clock that moved a little", seen({ bootedAt: BOOT - 60_000 }), false, true],
    ["a start at login", seen({ bootedAt: BOOT - 24 * HOUR }), true, true],
    ["a question already answered", seen({ bootedAt: BOOT - 24 * HOUR, offered: true }), false, true],
    ["a computer that is not paired", seen({ bootedAt: BOOT - 24 * HOUR }), false, false],
  ])("does not come after %s", async (_name, record, atLogin, paired) => {
    const { system } = mac();
    const { item, deps, world } = setup({ system }, record);
    world.paired = paired;
    await item.start(atLogin);
    await item.check();
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it("does not come once the person used the switch, or when the system keeps it off", async () => {
    const used = setup({ system: mac().system }, seen());
    await used.item.start(false);
    await used.item.toggle();
    await used.item.toggle();
    expect(used.disk.record).toMatchObject({ offered: true, on: false });
    const off = setup({ system: mac("requires-approval").system }, seen({ bootedAt: BOOT - 24 * HOUR }));
    await off.item.start(false);
    await off.item.check();
    expect(off.deps.ask).not.toHaveBeenCalled();
  });

  it("does not come when it cannot be remembered", async () => {
    const { system } = mac();
    const { item, deps } = setup(
      { system, save: vi.fn(async () => Promise.reject(new Error("locked"))) },
      seen({ bootedAt: BOOT - 24 * HOUR }),
    );
    await item.start(false);
    await item.check();
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it("asks, never repairs, when an update lost it; the person's own removal is not asked about", async () => {
    const lost = setup(
      { system: mac("not-found").system },
      seen({ offered: true, on: true, version: "0.8.3" }),
    );
    await lost.item.start(false);
    await lost.item.check();
    expect(lost.deps.ask).toHaveBeenCalledExactlyOnceWith("update");
    expect(lost.deps.system.write).not.toHaveBeenCalled();
    expect(lost.disk.record).toMatchObject({ version: "0.8.4", on: false });
    const removed = setup({ system: mac().system }, seen({ offered: true, on: true }));
    await removed.item.start(false);
    await removed.item.check();
    expect(removed.deps.ask).not.toHaveBeenCalled();
    expect(removed.disk.record).toMatchObject({ on: false });
  });

  it("keeps an update's question for the next start when no window was opened", async () => {
    const { system } = mac("not-found");
    const { item, deps, disk, world } = setup(
      { system },
      seen({ offered: true, on: true, version: "0.8.3" }),
    );
    world.ready = false;
    await item.start(false);
    await item.check();
    expect(deps.ask).not.toHaveBeenCalled();
    expect(disk.record).toMatchObject({ on: true, version: "0.8.3" });
  });

  it("writes the record only when something changed", async () => {
    const { item, deps } = setup({ system: mac().system }, seen());
    await item.start(false);
    await item.check();
    await item.check();
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("uses fixed words", () => {
    expect(loginItemQuestion("darwin", "paired")).toEqual({
      message: "Open Tandem when you log in?",
      detail:
        "After a restart, your Work Zone sessions can go on by themselves only while Tandem is open on this computer. It starts in the menu bar, without a window. You can change this in the Runtime menu.",
      yes: "Open at login",
      no: "Not now",
    });
    expect(loginItemQuestion("win32", "restart").detail).toContain("It starts in the system tray");
    expect(loginItemQuestion("darwin", "update").message).toBe(
      "Tandem no longer opens when you log in. Turn it on again?",
    );
  });
});

describe("where it works and how the app was opened", () => {
  it.each([
    ["darwin", true, "/Applications/OCW.app/Contents/MacOS/OCW", "ready"],
    ["darwin", true, "/Volumes/Tandem/OCW.app/Contents/MacOS/OCW", "move"],
    ["darwin", true, "/private/var/folders/x/AppTranslocation/y/d/OCW.app/Contents/MacOS/OCW", "move"],
    ["win32", true, "C:\\Programs\\OCW\\OCW.exe", "ready"],
    ["darwin", false, "/x/Electron.app/Contents/MacOS/Electron", null],
    ["linux", true, "/opt/OCW/ocw", null],
  ] as const)("%s packaged %s", (platform, packaged, exe, expected) => {
    expect(loginItemPlace(platform, packaged, exe)).toBe(expected);
  });

  it("macOS says it; Windows passes the app's own argument", () => {
    const { system, state } = mac("enabled");
    expect(openedAtLogin("darwin", ["OCW", AT_LOGIN_ARG], system)).toBe(false);
    state.atLogin = true;
    expect(openedAtLogin("darwin", ["OCW"], system)).toBe(true);
    const win = windows(true, true).system;
    expect(openedAtLogin("win32", ["OCW.exe", AT_LOGIN_ARG], win)).toBe(true);
    expect(openedAtLogin("win32", ["OCW.exe"], win)).toBe(false);
    expect(openedAtLogin("linux", ["ocw", AT_LOGIN_ARG], win)).toBe(false);
  });
});
