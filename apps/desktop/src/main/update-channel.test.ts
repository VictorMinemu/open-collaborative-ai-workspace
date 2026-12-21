import { describe, expect, it } from "vitest";
import {
  channelFile,
  channelOfVersion,
  initialUpdateChannel,
  isChannelTag,
  isChannelVersion,
  UPDATE_VERSION,
  UpdateChannel,
} from "./update-channel";

// ADR-0109: two update channels. Stable is every `vX.Y.Z` release (unchanged), Staging every `vX.Y.Z-staging.N`
// pre-release. Nothing else is a version or a tag either channel accepts.
describe("update channels (ADR-0109)", () => {
  it("knows exactly two channels", () => {
    expect(UpdateChannel.options).toEqual(["stable", "staging"]);
    expect(UpdateChannel.safeParse("beta").success).toBe(false);
  });

  it("stable accepts only a plain x.y.z, staging only x.y.z-staging.N", () => {
    for (const v of ["0.7.5", "1.0.0", "10.20.30"]) {
      expect(isChannelVersion(v, "stable")).toBe(true);
      expect(isChannelVersion(v, "staging")).toBe(false);
    }
    for (const v of ["0.7.5-staging.1", "0.7.5-staging.0", "1.2.3-staging.42"]) {
      expect(isChannelVersion(v, "staging")).toBe(true);
      expect(isChannelVersion(v, "stable")).toBe(false);
    }
    for (const v of [
      "0.7.5-staging",
      "0.7.5-staging.01",
      "0.7.5-staging.1.2",
      "0.7.5-staging.x",
      "0.7.5-beta.1",
      "0.7.5-rc.1",
      "0.7.5-Staging.1",
      "0.7.5+staging.1",
      "01.2.3",
      "v0.7.5",
      "0.7.5-staging.1/../x",
      "",
      undefined,
      7,
    ]) {
      expect(isChannelVersion(v, "stable")).toBe(false);
      expect(isChannelVersion(v, "staging")).toBe(false);
    }
  });

  it("UPDATE_VERSION is the union the macOS swap may name a folder with", () => {
    expect(UPDATE_VERSION.test("0.7.5")).toBe(true);
    expect(UPDATE_VERSION.test("0.7.5-staging.3")).toBe(true);
    expect(UPDATE_VERSION.test("0.7.5-beta.3")).toBe(false);
    expect(UPDATE_VERSION.test("0.7.5-staging.3/..")).toBe(false);
  });

  it("names a version's channel, or none", () => {
    expect(channelOfVersion("0.7.5")).toBe("stable");
    expect(channelOfVersion("0.7.5-staging.2")).toBe("staging");
    expect(channelOfVersion("0.7.5-rc.1")).toBeNull();
    expect(channelOfVersion("0.1.0-dev")).toBeNull();
  });

  it("tags are v + a channel version", () => {
    expect(isChannelTag("v0.7.5", "stable")).toBe(true);
    expect(isChannelTag("v0.7.5-staging.1", "staging")).toBe(true);
    expect(isChannelTag("v0.7.5-staging.1", "stable")).toBe(false);
    expect(isChannelTag("v0.7.5", "staging")).toBe(false);
    expect(isChannelTag("0.7.5", "stable")).toBe(false);
    expect(isChannelTag("v0.7.5-rc.1", "staging")).toBe(false);
  });

  it("the channel file electron-builder writes and electron-updater reads, per platform", () => {
    expect(channelFile("stable", "darwin")).toBe("latest-mac.yml");
    expect(channelFile("stable", "win32")).toBe("latest.yml");
    expect(channelFile("stable", "linux")).toBe("latest-linux.yml");
    expect(channelFile("staging", "darwin")).toBe("staging-mac.yml");
    expect(channelFile("staging", "win32")).toBe("staging.yml");
    expect(channelFile("staging", "linux")).toBe("staging-linux.yml");
    expect(channelFile("stable", "freebsd")).toBeNull();
  });

  it("the stored choice wins; without one, the installed build's own channel", () => {
    expect(initialUpdateChannel(undefined, "0.7.5")).toBe("stable");
    expect(initialUpdateChannel(undefined, "0.7.5-staging.1")).toBe("staging");
    expect(initialUpdateChannel(undefined, "0.1.0")).toBe("stable");
    expect(initialUpdateChannel(undefined, "0.7.5-rc.1")).toBe("stable");
    expect(initialUpdateChannel("stable", "0.7.5-staging.1")).toBe("stable");
    expect(initialUpdateChannel("staging", "0.7.5")).toBe("staging");
  });
});
