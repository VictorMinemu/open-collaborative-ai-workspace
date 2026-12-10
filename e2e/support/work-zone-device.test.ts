import { describe, expect, it } from "vitest";
import { fakeDeviceEnv } from "./work-zone-device";

/**
 * 07.22-24: `startFakeDevice` can give the real daemon a projects folder (`OCW_PROJECTS_ROOT`, project creation, D-04)
 * and say how it runs (`OCW_RUNTIME_HOST`), for the specs that create projects on a server or on "My computer". Without
 * the options the daemon's environment is exactly what it was, so every other spec is unaffected.
 */

const HOME = "/tmp/ocw-e2e-home-test";
const BASE = { PATH: "/usr/bin", HOME: "/Users/someone" };

describe("fakeDeviceEnv", () => {
  it("without the options: the fake runtime, updates off and nothing about projects or the host", () => {
    const env = fakeDeviceEnv(BASE, HOME, {});
    expect(env).toEqual({
      ...BASE,
      OCW_HOME: HOME,
      OCW_RUNTIME_FAKE: "1",
      OCW_RUNTIME_FAKE_DELAY_MS: "120",
      OCW_RUNTIME_UPDATES: "off",
    });
    expect(env).not.toHaveProperty("OCW_PROJECTS_ROOT");
    expect(env).not.toHaveProperty("OCW_RUNTIME_HOST");
  });

  it("projectsRoot and host set OCW_PROJECTS_ROOT and OCW_RUNTIME_HOST", () => {
    const env = fakeDeviceEnv(BASE, HOME, { projectsRoot: "/tmp/ocw-e2e-projects-x", host: "service" });
    expect(env.OCW_PROJECTS_ROOT).toBe("/tmp/ocw-e2e-projects-x");
    expect(env.OCW_RUNTIME_HOST).toBe("service");
    expect(fakeDeviceEnv(BASE, HOME, { host: "desktop" }).OCW_RUNTIME_HOST).toBe("desktop");
  });

  it("the spec's own env still overrides the defaults, and the named options win over it", () => {
    const env = fakeDeviceEnv(BASE, HOME, {
      env: { OCW_RUNTIME_UPDATES: "auto", OCW_RUNTIME_HOST: "desktop", OCW_PROJECTS_ROOT: "/tmp/a" },
      host: "service",
      projectsRoot: "/tmp/b",
    });
    expect(env.OCW_RUNTIME_UPDATES).toBe("auto");
    expect(env.OCW_RUNTIME_HOST).toBe("service");
    expect(env.OCW_PROJECTS_ROOT).toBe("/tmp/b");
  });
});
