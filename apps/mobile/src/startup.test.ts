import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { nativeApplication } from "../../../packages/contracts/src/native-notices";
import { nativeProject } from "../app.config";
import { startMobile } from "./startup";

it("starts with blank credentials on one configured HTTPS workspace and never requests permission", () => {
  const origin = "https://workspace.example.test";
  const app = startMobile("ios", "production", origin, nativeApplication.production);
  expect(app).toEqual({
    screen: "signed-out",
    workspace: { origin, platform: "ios", environment: "production", appId: nativeApplication.production },
  });
  expect(startMobile("android", "production", undefined, nativeApplication.production)).toEqual({
    screen: "configuration",
  });
  for (const bad of [
    "http://workspace.example.test",
    "https://workspace.example.test/",
    origin + "/entry",
    origin + "?x=1",
    origin + "#token",
    "https://user:pass@workspace.example.test",
    "https://127.0.0.1:6978",
    "https://localhost",
    origin + "\\\\evil",
  ]) {
    expect(startMobile("ios", "production", bad, nativeApplication.production)).toEqual({
      screen: "configuration",
    });
  }
  for (const bad of ["web", "windows", "android-old", ""]) {
    expect(startMobile(bad, "production", origin, nativeApplication.production)).toEqual({
      screen: "configuration",
    });
  }
  const entry = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  expect(entry).toContain("registerRootComponent(App)");
  expect(entry).not.toMatch(/Token|Permission|[nN]otification/);
});
it("never mixes the local, synthetic application and release builds", () => {
  const local = "https://127.0.0.1:6978";
  for (const platform of ["ios", "android"]) {
    expect(startMobile(platform, "sandbox", local, nativeApplication.sandbox).screen).toBe("signed-out");
    for (const bad of ["https://127.0.0.1:6979", "https://workspace.example.test", "http://127.0.0.1:6978"]) {
      expect(startMobile(platform, "sandbox", bad, nativeApplication.sandbox).screen).toBe("configuration");
    }
    expect(startMobile(platform, "sandbox", local, nativeApplication.production).screen).toBe(
      "configuration",
    );
    expect(startMobile(platform, "test", local, nativeApplication.sandbox).screen).toBe("configuration");
  }
  expect(() => nativeProject("staging")).toThrow();
  for (const env of ["sandbox", "production"] as const) {
    const config = nativeProject(env);
    expect(config.platforms).toEqual(["ios", "android"]);
    expect(config.ios.bundleIdentifier).toBe(nativeApplication[env]);
    expect(config.android.package).toBe(nativeApplication[env]);
    expect(config.android.allowBackup).toBe(false);
    expect(JSON.stringify(config)).not.toMatch(/password|secret|token|apikey|127\.0\.0\.1/i);
    expect(config.plugins).toContainEqual([
      "./plugins/with-platform-targets.cjs",
      { ios: "16.4", compile: 37, target: 36 },
    ]);
  }
});

it("binds both native platforms to the same public HTTPS origin and keeps the test build separate", () => {
  const production = nativeProject("production", "https://workspace.example.test");
  expect(production.plugins).toContainEqual([
    "./plugins/with-workspace.cjs",
    { origin: "https://workspace.example.test" },
  ]);
  const fixture = nativeProject("sandbox", "https://127.0.0.1:6978");
  expect(fixture.plugins).toContainEqual([
    "./plugins/with-workspace.cjs",
    { origin: "https://127.0.0.1:6978" },
  ]);
  expect(() => nativeProject("production", "https://127.0.0.1:6978")).toThrow();
  expect(() => nativeProject("sandbox", "https://workspace.example.test")).toThrow();
  expect(() => nativeProject("production", "https://u:p@workspace.example.test/path")).toThrow();
});
