import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { hardenedPreferences, installedActions, installedPreferences } from "./security";

const shell = vi.hoisted(() => ({ openExternal: vi.fn() }));
vi.mock("electron", () => ({ session: {}, shell, systemPreferences: {} }));

const isolated = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webviewTag: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  devTools: false,
  navigateOnDragDrop: false,
  plugins: false,
  experimentalFeatures: false,
};

it("keeps the onboarding constructor isolated", () => {
  const preload = join("preload", "onboarding.cjs");
  expect(hardenedPreferences(preload)).toMatchObject({ ...isolated, preload });
});

it.each([
  ["main", "main", ["--ocw-main-window"]],
  ["quick", "quick", ["--ocw-detached-window"]],
  ["chat", "workspace", ["--ocw-detached-window"]],
  ["file", "workspace", ["--ocw-detached-window"]],
  ["login", "workspace", []],
  ["offline", null, []],
] as const)("uses the approved %s preload and partition only", (role, file, additionalArguments) => {
  const partition = {} as Session;
  const result = installedPreferences(role, "preload", partition);
  expect(result).toMatchObject({ ...isolated, spellcheck: false, additionalArguments });
  expect(result.session).toBe(partition);
  if (file) expect(result.preload).toEqual(join("preload", `${file}.cjs`));
  else expect(result).not.toHaveProperty("preload");
});

it("opens an installed window's own main-frame https navigation in the system browser once (ADR-0116)", () => {
  // A connector sign-in in the installed app assigns the provider's authorize URL to the page.
  const mainFrame = { url: "ocw-app://workspace/login", framesInSubtree: [] as unknown[] };
  const child = { url: "https://viewer.example/frame" };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame,
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
    setWindowOpenHandler: vi.fn(),
  });
  let member = true;
  installedActions(contents as unknown as WebContents, "main", () => () => member);
  const navigate = (url: string, initiator: unknown) => {
    const preventDefault = vi.fn();
    contents.emit("will-navigate", { url, initiator, preventDefault }, url);
    expect(preventDefault).toHaveBeenCalledOnce();
  };
  const authorize = "https://idp.example/authorize?state=s";
  navigate(authorize, mainFrame);
  expect(shell.openExternal).toHaveBeenCalledOnce();
  expect(shell.openExternal).toHaveBeenCalledWith(authorize);
  navigate(authorize, child);
  navigate("javascript:alert(1)", mainFrame);
  navigate("https://user:pass@idp.example/", mainFrame);
  member = false;
  navigate(authorize, mainFrame);
  expect(shell.openExternal).toHaveBeenCalledOnce();
});
