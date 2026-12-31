import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { installation, serviceControlAuthority } from "../control-secret.js";
import { controlSocketPath, serviceControlClient } from "../control-socket.js";
import { Daemon } from "../daemon.js";
import { silentLogger } from "../logger.js";
import { resolvePairingAuthority } from "../pair.js";
import { ACCOUNT_FILE_DIR, accountFileProfile, registerAccountFileCustody } from "./account-file-custody.js";

/** ADR-0110: with no qualified supervisor, the CLI entry registers account-file custody, and the
 * protected runtime control (ADR-0083) works on a service host: CLI commands reach the daemon. */

const posix = process.platform !== "win32" && typeof process.getuid === "function";
const root = mkdtempSync(join(tmpdir(), "ocw-afc-"));
const home = join(root, ".ocw");
mkdirSync(home, { mode: 0o700 });
chmodSync(home, 0o700);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.runIf(posix)("account-file custody registration and control", () => {
  it("registers once, for this home only, and creates nothing until used", async () => {
    expect(registerAccountFileCustody(home)).toBe(true);
    expect(registerAccountFileCustody(home)).toBe(false);
    expect(existsSync(join(home, ACCOUNT_FILE_DIR))).toBe(false);
    await expect(
      resolvePairingAuthority({ home: join(root, "other"), origin: "https://ocw.example.test" }),
    ).rejects.toThrow();
  });

  it("serves the local control socket to CLI commands instead of refusing them", async () => {
    await expect(serviceControlAuthority(home)).rejects.toThrow("Protected runtime control unavailable");
    const daemon = await Daemon.create({
      home,
      env: { OCW_RUNTIME_HOST: "service" },
      runtimes: [],
      logger: silentLogger,
      config: { serverUrl: "http://127.0.0.1:9" },
    });
    try {
      await daemon.start();
      const authority = await serviceControlAuthority(home);
      expect(authority.control()?.generation).toBe(1);
      const status = await serviceControlClient(home)(controlSocketPath(home), { cmd: "status" });
      expect(status.ok).toBe(true);
    } finally {
      await daemon.stop();
    }
    // The record persists across a restart: the same installation keeps its credential.
    expect((await serviceControlAuthority(home)).control()?.generation).toBe(1);
  });

  describe("a record from a version that wrote the disk's number into it (ADR-0199)", () => {
    const file = join(home, ACCOUNT_FILE_DIR, "control.json");
    const rewrite = (scope: string) => {
      const record = { ...JSON.parse(readFileSync(file, "utf8")), scope };
      writeFileSync(file, JSON.stringify(record));
      return record.credential.token as string;
    };
    it("stays valid as it is while the disk keeps its number", async () => {
      const token = rewrite(installation(home, accountFileProfile(), true));
      const before = readFileSync(file, "utf8");
      expect((await serviceControlAuthority(home)).control()?.token).toBe(token);
      expect(readFileSync(file, "utf8")).toBe(before);
    });
    it("authorizes nobody once the number changed, and the daemon starts with a new credential", async () => {
      const token = rewrite("0".repeat(64));
      await expect(serviceControlAuthority(home)).rejects.toThrow("Protected runtime control unavailable");
      const daemon = await Daemon.create({
        home,
        env: { OCW_RUNTIME_HOST: "service" },
        runtimes: [],
        logger: silentLogger,
        config: { serverUrl: "http://127.0.0.1:9" },
      });
      try {
        await daemon.start();
        const authority = await serviceControlAuthority(home);
        expect(authority.control()?.token).not.toBe(token);
        expect((await serviceControlClient(home)(controlSocketPath(home), { cmd: "status" })).ok).toBe(true);
      } finally {
        await daemon.stop();
      }
    });
  });
});
