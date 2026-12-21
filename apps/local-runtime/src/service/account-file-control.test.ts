import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { serviceControlAuthority } from "../control-secret.js";
import { controlSocketPath, serviceControlClient } from "../control-socket.js";
import { Daemon } from "../daemon.js";
import { silentLogger } from "../logger.js";
import { resolvePairingAuthority } from "../pair.js";
import { ACCOUNT_FILE_DIR, registerAccountFileCustody } from "./account-file-custody.js";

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
});
