// ADR-0199. A device number (`st_dev`) lasts for one mount: macOS and Linux may give the same disk another one after a
// restart. What is written down to be compared later needs the name the filesystem itself carries. On Windows Node
// already reports the volume's serial number, so nothing is looked up there.
import { execFile } from "node:child_process";
import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LINUX_DISKS = "/dev/disk/by-uuid";
export const VOLUME_NAME = /^(?:apple|linux):[A-Za-z0-9-]{4,64}$/;

/** What `diskutil` says about one disk (`disk3s5`) or one volume UUID, only when both answers name the same volume. */
async function appleVolume(selector: string) {
  const { stdout } = await run("/usr/sbin/diskutil", ["info", "-plist", selector], {
    encoding: "utf8",
    env: {},
    timeout: 5000,
    maxBuffer: 262144,
  });
  const value = (key: string) =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(stdout)?.[1];
  const node = value("DeviceNode");
  const uuid = value("VolumeUUID");
  if (!node || !uuid || !/^\/dev\/disk\d+(?:s\d+)*$/.test(node) || !/^[0-9A-F-]{36}$/.test(uuid)) return null;
  const { rdev } = await lstat(node, { bigint: true });
  return { name: `apple:${uuid}`, device: rdev };
}

const missing = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return null;
};

/** The lasting name of the mounted volume with this device number, or null when the system gives none (a network or
 * btrfs mount): then the number is all there is, as before. Throws when the system did not answer, which says nothing
 * about the volume. */
export async function volumeName(device: bigint): Promise<string | null> {
  if (process.platform === "darwin") {
    for (const disk of (await readdir("/dev")).filter((name) => /^disk\d+(?:s\d+)*$/.test(name))) {
      // Another disk may be taken out while this looks.
      const node = await lstat(join("/dev", disk), { bigint: true }).catch(missing);
      if (node?.rdev !== device) continue;
      const volume = await appleVolume(disk);
      return volume?.device === device ? volume.name : null;
    }
  }
  if (process.platform === "linux") {
    // Without udev (a container) there is no such folder and no names.
    for (const uuid of (await readdir(LINUX_DISKS).catch(missing)) ?? []) {
      const disk = await stat(join(LINUX_DISKS, uuid), { bigint: true }).catch(missing);
      const name = `linux:${uuid}`;
      if (disk?.isBlockDevice() && disk.rdev === device && VOLUME_NAME.test(name)) return name;
    }
  }
  return null;
}

/** The device number that volume has now, or null while it is not connected. */
export async function volumeDevice(name: string): Promise<bigint | null> {
  try {
    if (!VOLUME_NAME.test(name)) return null;
    const uuid = name.slice(name.indexOf(":") + 1);
    if (process.platform === "darwin" && name.startsWith("apple:")) {
      const volume = await appleVolume(uuid);
      return volume?.name === name ? volume.device : null;
    }
    if (process.platform === "linux" && name.startsWith("linux:")) {
      const disk = await stat(join(LINUX_DISKS, uuid), { bigint: true });
      return disk.isBlockDevice() ? disk.rdev : null;
    }
  } catch {
    /* Not connected. */
  }
  return null;
}
