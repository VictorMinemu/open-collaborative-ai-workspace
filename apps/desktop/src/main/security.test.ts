import { join } from "node:path";
import type { Session } from "electron";
import { expect, it, vi } from "vitest";
import { hardenedPreferences, installedPreferences } from "./security";

vi.mock("electron", () => ({ session: {}, shell: {}, systemPreferences: {} }));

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
