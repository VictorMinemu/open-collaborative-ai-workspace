import { COMPUTER_COPY, type ComputerCardView, type WorkProjectCreationTarget } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DesktopStatus } from "@/lib/desktop";
import { ComputerCardBody, type ComputerCardProps } from "./computer-card";
import {
  computerCardPill,
  connectScreen,
  creationErrorKey,
  folderBlock,
  folderDevices,
  hereOf,
  pickErrorKey,
  type ThisComputer,
} from "./computer-card-model";

vi.mock("@/components/work-zone/projects/new-project/folder-browser", () => ({
  FolderBrowser: ({ deviceId, language }: { deviceId: string; language: string }) => (
    <div data-browser={deviceId} data-language={language} />
  ),
}));

const LAPTOP = "01a11635-d6e7-7c87-9f17-b6b1dc048941";
const TOWER = "01a11635-d6e7-7c87-9f17-b6b1dc048942";
const es = COMPUTER_COPY.es;
const device = (over: Partial<WorkProjectCreationTarget> = {}): WorkProjectCreationTarget => ({
  deviceId: LAPTOP,
  name: "Laptop",
  hostKind: "desktop",
  online: true,
  mine: true,
  clone: true,
  folders: true,
  ready: true,
  reason: null,
  ...over,
});
const card = (over: Partial<ComputerCardView> = {}): ComputerCardView => ({
  state: "connect",
  need: "folder",
  language: "es",
  deviceId: null,
  deviceName: null,
  creationId: null,
  projectName: null,
  error: null,
  ...over,
});
const status = (over: Partial<DesktopStatus> = {}): DesktopStatus => ({
  state: "needs_pairing",
  label: "",
  paired: false,
  deviceName: null,
  projects: 0,
  ...over,
});
const app = (s: Partial<DesktopStatus> = {}, over: object = {}): ThisComputer => ({
  app: true,
  status: status(s),
  canPair: true,
  oneTap: true,
  ...over,
});
const browser: ThisComputer = { app: false, phone: false };
const paired = { state: "online", paired: true, deviceId: LAPTOP } as const;
const none = () => {};
const html = (over: Partial<ComputerCardProps> = {}) =>
  renderToStaticMarkup(
    <ComputerCardBody
      view={card()}
      here={browser}
      thisId={null}
      devices={[]}
      loadFailed={false}
      detached={false}
      native={false}
      doing={null}
      sending={null}
      error={null}
      note={null}
      deviceId={null}
      onDevice={none}
      onPair={none}
      onContinue={none}
      onPick={none}
      onFolder={none}
      onDecline={none}
      onReload={none}
      header={null}
      {...over}
    />,
  );

describe("what this computer can do (ADR-0185)", () => {
  it("connects here only when the app is not linked and the person may", () => {
    expect(hereOf(app())).toBe("pair");
    expect(hereOf(app({}, { oneTap: false }))).toBe("menu");
    expect(hereOf(app({}, { canPair: false }))).toBeNull();
    expect(hereOf(app({ state: "offline", paired: true, pairAgain: true }))).toBe("pair");
    expect(hereOf(app({ state: "paused", paired: true }))).toBe("stopped");
    expect(hereOf(app({ state: "offline", paired: true }))).toBe("stopped");
    expect(hereOf(app({ state: "connecting", paired: true }))).toBe("starting");
    expect(hereOf(browser)).toBeNull();
  });

  it("goes on with a computer that is connected already", () => {
    expect(connectScreen(card(), [device()], browser).ready).toEqual({ id: LAPTOP, name: "Laptop" });
    // Never with somebody else's, nor with another than the one they named.
    expect(connectScreen(card(), [device({ mine: false })], browser).ready).toBeNull();
    expect(connectScreen(card({ deviceId: TOWER, deviceName: "Torre" }), [device()], browser)).toEqual({
      ready: null,
      here: null,
      offline: "Torre",
      elsewhere: null,
    });
  });

  it("says where to do it from a browser and from a phone", () => {
    expect(connectScreen(card(), [], browser).elsewhere).toBe("browser");
    expect(connectScreen(card(), [], { app: false, phone: true }).elsewhere).toBe("phone");
    expect(connectScreen(card(), [device({ online: false })], browser)).toMatchObject({
      offline: "Laptop",
      elsewhere: null,
    });
  });

  it("offers the named computer first, then this one, then a connected one", () => {
    const devices = [device({ online: false }), device({ deviceId: TOWER, name: "Torre" })];
    expect(folderDevices(devices, card({ deviceId: LAPTOP }), TOWER).first).toBe(LAPTOP);
    expect(folderDevices(devices, card(), LAPTOP).first).toBe(LAPTOP);
    expect(folderDevices(devices, card(), null).first).toBe(TOWER);
    expect(folderDevices([device({ mine: false })], card(), null)).toEqual({ options: [], first: null });
  });

  it("names why a folder cannot be chosen", () => {
    expect(folderBlock(device())).toBeNull();
    expect(folderBlock(device({ online: false }))).toBe("folder.offline");
    expect(folderBlock(device({ folders: false }))).toBe("folder.update");
    expect(folderBlock(device({ reason: "off", ready: false }))).toBe("folder.off");
    expect(creationErrorKey("folder_in_use")).toBe("folder.inUse");
    expect(creationErrorKey("something_new")).toBe("folder.failed");
    expect(pickErrorKey("canceled")).toBeNull();
    expect(pickErrorKey("refused")).toBe("folder.refused");
  });
});

describe("ComputerCardBody", () => {
  it("connects this computer with one press in the app", () => {
    const out = html({ here: app() });
    expect(out).toContain('data-testid="computer-pair"');
    expect(out).toContain(es["connect.this"]);
    expect(out).toContain(es.notNow);
    expect(out).not.toContain("computer-download");
  });

  it("offers the download in a browser and never on a phone", () => {
    expect(html()).toContain("computer-download");
    const phone = html({ here: { app: false, phone: true } });
    expect(phone).not.toContain("computer-download");
    expect(phone).toContain("vuelve a este chat");
  });

  it("opens the system's picker on this computer and its folders on another", () => {
    const view = card({ state: "folder" });
    const here = html({ view, here: app(paired), thisId: LAPTOP, native: true, devices: [device()] });
    expect(here).toContain('data-testid="computer-pick"');
    expect(here).not.toContain("data-browser");
    const other = html({ view, devices: [device()] });
    expect(other).toContain(`data-browser="${LAPTOP}" data-language="es"`);
    expect(other).not.toContain("computer-pick");
  });

  it("also connects this computer when the folder may be on it", () => {
    const out = html({ view: card({ state: "folder" }), here: app(), devices: [device({ online: false })] });
    expect(out).toContain("computer-pair");
    expect(out).toContain("no está conectado");
  });

  it("says why the last folder failed, and keeps the choice", () => {
    const view = card({
      state: "folder",
      deviceId: LAPTOP,
      deviceName: "Laptop",
      error: "folder_unavailable",
    });
    const out = html({ view, devices: [device()] });
    expect(out).toContain(es["folder.gone"]);
    expect(out).toContain("data-browser");
  });

  it("ends in one line without actions", () => {
    const done = html({
      view: card({ state: "done", deviceName: "Laptop", projectName: "Facturas" }),
    });
    expect(done).toContain("Facturas está lista en Laptop.");
    for (const state of ["done", "declined", "replaced", "adding"] as const)
      expect(html({ view: card({ state, deviceName: "Laptop" }) }), state).not.toContain("<button");
    expect(computerCardPill("done", "es")).toEqual({ status: "succeeded", label: "Listo" });
  });

  it("never sends the person to Settings to connect", () => {
    for (const here of [browser, app(), app({ state: "paused", paired: true }), app({}, { oneTap: false })])
      expect(html({ here })).not.toMatch(/Ajustes|Settings/);
  });

  it("in a chat window of its own it points to the main window instead of failing to load", () => {
    for (const state of ["connect", "folder"] as const) {
      const out = html({ view: card({ state }), devices: undefined, loadFailed: true, detached: true });
      expect(out).toContain(es["connect.mainWindow"].replace("{product}", "Tandem"));
      expect(out).toContain("computer-not-now");
      expect(out).not.toContain(es.retry);
      expect(out).not.toContain("computer-download");
    }
    expect(html({ view: card({ state: "done", deviceName: "Laptop" }), detached: true })).toContain("Laptop");
  });
});
