// ADR-0109: electron-builder's GitHub publisher ignores the version's pre-release id (it writes latest*.yml even for
// 0.7.5-staging.1), so a staging build names its channel explicitly. Every other build keeps electron-builder.yml as is.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stagingBuilderConfig } from "../../scripts/builder-channel.mjs";

const YML = readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8");
const FEED = {
  provider: "github",
  owner: "VictorMinemu",
  repo: "open-collaborative-ai-workspace",
  releaseType: "release",
};

describe("stagingBuilderConfig (ADR-0109)", () => {
  it("leaves every non-staging build on electron-builder.yml", () => {
    for (const version of ["0.7.5", "0.1.0", "0.7.5-rc.1", "0.7.5-beta.1"])
      expect(stagingBuilderConfig(YML, version)).toBeNull();
  });

  it("names the staging channel on the one GitHub feed and keeps everything else", () => {
    expect(stagingBuilderConfig(YML, "0.7.5-staging.1")).toMatchObject({
      publish: [{ ...FEED, channel: "staging" }],
      appId: "dev.ocw.desktop",
      mac: { category: "public.app-category.developer-tools", identity: "-" },
      electronFuses: { enableEmbeddedAsarIntegrityValidation: true },
    });
  });

  it("bakes the command line's overrides in, so electron-builder reads one config", () => {
    const config = stagingBuilderConfig(YML, "0.7.5-staging.1", {
      electronFuses: { enableEmbeddedAsarIntegrityValidation: false },
      electronVersion: "44.4.5",
    });
    expect(config).toMatchObject({
      electronFuses: {
        enableEmbeddedAsarIntegrityValidation: false,
        runAsNode: false,
        onlyLoadAppFromAsar: true,
      },
      electronVersion: "44.4.5",
    });
    expect(config?.publish).toEqual([{ ...FEED, channel: "staging" }]);
  });

  it("refuses a config whose feed is not the one canonical GitHub entry", () => {
    for (const changed of [
      YML.replace("repo: open-collaborative-ai-workspace", "repo: a-fork"),
      YML.replace("provider: github", "provider: generic"),
      `${YML}\n# none\n`.replace(/publish:[\s\S]*?mac:/, "mac:"),
    ])
      expect(() => stagingBuilderConfig(changed, "0.7.5-staging.1")).toThrow("canonical GitHub feed");
  });
});
