import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_FOLDER_UNAVAILABLE } from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { awaitProjectFolder } from "./project-folder.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ocw-project-folder-")));
  dirs.push(d);
  return d;
};

/** A fake clock: `sleep` advances it and runs `onSleep` (the folder can appear meanwhile). */
function clock(onSleep: (slept: number[]) => void = () => undefined) {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: async (ms: number) => {
      slept.push(ms);
      now += ms;
      onSleep(slept);
    },
  };
}

describe("awaitProjectFolder", () => {
  it("returns at once when the folder is there", async () => {
    const c = clock();
    await awaitProjectFolder(tmp(), { live: () => true, ...c });
    expect(c.slept).toEqual([]);
  });

  it("waits with backoff for a folder that appears (a disk mounted after the daemon started)", async () => {
    const root = tmp();
    const project = join(root, "mnt", "project");
    const c = clock((slept) => {
      if (slept.length === 3) mkdirSync(project, { recursive: true });
    });
    await awaitProjectFolder(project, { live: () => true, ...c });
    expect(c.slept).toEqual([1_000, 2_000, 4_000]);
  });

  it("fails with the path-free code once the bounded wait is over", async () => {
    const root = tmp();
    const project = join(root, "missing");
    const c = clock();
    const err = await awaitProjectFolder(project, { live: () => true, deadlineMs: 120_000, ...c }).catch(
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(PROJECT_FOLDER_UNAVAILABLE);
    expect((err as Error).message).not.toContain(root);
    expect(c.now()).toBeGreaterThanOrEqual(120_000);
    expect(c.now()).toBeLessThanOrEqual(120_000 + 15_000);
    expect(Math.max(...c.slept)).toBeLessThanOrEqual(15_000);
  });

  it("treats a file where the folder should be (ENOTDIR on the way) as missing", async () => {
    const root = tmp();
    writeFileSync(join(root, "mnt"), "");
    const c = clock();
    await expect(
      awaitProjectFolder(join(root, "mnt", "project"), { live: () => true, deadlineMs: 3_000, ...c }),
    ).rejects.toThrow(PROJECT_FOLDER_UNAVAILABLE);
    expect(c.slept.length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "waits for an unreadable folder (EACCES) too",
    async () => {
      const root = tmp();
      const parent = join(root, "locked");
      mkdirSync(join(parent, "project"), { recursive: true });
      chmodSync(parent, 0o000);
      const c = clock((slept) => {
        if (slept.length === 2) chmodSync(parent, 0o700);
      });
      try {
        await awaitProjectFolder(join(parent, "project"), { live: () => true, ...c });
      } finally {
        chmodSync(parent, 0o700);
      }
      expect(c.slept).toEqual([1_000, 2_000]);
    },
  );

  it("stops waiting as soon as the start is no longer current (the caller's own check refuses)", async () => {
    let live = true;
    const c = clock(() => {
      live = false;
    });
    await awaitProjectFolder(join(tmp(), "missing"), { live: () => live, ...c });
    expect(c.slept).toHaveLength(1);
  });
});
