import { lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { VOLUME_NAME, volumeDevice, volumeName } from "./volume.js";

it.runIf(process.platform === "darwin")(
  "names this disk and finds it again by that name",
  async () => {
    const { dev } = lstatSync(tmpdir(), { bigint: true });
    const name = await volumeName(dev);
    expect(name).toMatch(VOLUME_NAME);
    expect(await volumeDevice(name!)).toBe(dev);
  },
  20_000,
);

it("has no name for an unknown number and no number for an unknown or malformed name", async () => {
  expect(await volumeName(0xfffffff0n)).toBeNull();
  for (const name of [
    "apple:00000000-0000-0000-0000-000000000000",
    "linux:0000-0000",
    "home",
    "apple:../disk0",
  ])
    expect(await volumeDevice(name)).toBeNull();
}, 20_000);
