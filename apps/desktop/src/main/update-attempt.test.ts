import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failedAttempt, recordUpdateAttempt } from "./update-attempt";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ocw-attempt-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("the version an install was started for", () => {
  it("still running an older version at the next start means it was not installed, said once", async () => {
    recordUpdateAttempt(dir, "0.8.1");
    if (process.platform !== "win32")
      expect((await stat(join(dir, "update-attempt.json"))).mode & 0o777).toBe(0o600);
    expect(await failedAttempt(dir, "0.8.0")).toBe("0.8.1");
    expect(await readdir(dir)).toEqual([]);
    expect(await failedAttempt(dir, "0.8.0")).toBeNull();
  });

  it("the new version, or a newer one installed by hand, is a success", async () => {
    for (const running of ["0.8.1", "0.9.0"]) {
      recordUpdateAttempt(dir, "0.8.1");
      expect(await failedAttempt(dir, running)).toBeNull();
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it("knows Staging versions", async () => {
    recordUpdateAttempt(dir, "0.8.0-staging.3");
    expect(await failedAttempt(dir, "0.8.0-staging.2")).toBe("0.8.0-staging.3");
  });

  it("ignores anything that is not a version and never throws", async () => {
    recordUpdateAttempt(dir, "../../etc");
    expect(await readdir(dir)).toEqual([]);
    recordUpdateAttempt(join(dir, "missing"), "0.8.1");
    for (const text of ["not json", "{}", '{"version":"../x"}', '{"version":"0.9.0","more":1}']) {
      await writeFile(join(dir, "update-attempt.json"), text);
      expect(await failedAttempt(dir, "0.8.0")).toBeNull();
    }
  });
});
