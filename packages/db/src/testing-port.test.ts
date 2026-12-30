import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { testPort } from "./testing";

it("a test container gets a free host port that neither macOS nor Docker hands out by itself", async () => {
  for (let i = 0; i < 20; i++) {
    const { container, host } = await testPort(5432);
    expect(container).toBe(5432);
    expect(host).toBeGreaterThanOrEqual(20_000);
    // Docker hands out 32768–60999 and macOS 49152–65535: in the overlap both take one port, and the wrong one answers.
    expect(host).toBeLessThan(32_768);
  }
});

it("a port that already answers is not used", async () => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // Its own claims: the machine's keep a fixed port for ten minutes, and a third run would look for one forever.
  const claims = mkdtempSync(join(tmpdir(), "ocw-test-claims-"));
  try {
    const busy = (server.address() as { port: number }).port;
    const candidates = [busy, busy, 20_123];
    expect((await testPort(80, () => candidates.shift() ?? 20_124, claims)).host).not.toBe(busy);
  } finally {
    server.close();
    rmSync(claims, { recursive: true, force: true });
  }
});

it("containers that start at the same time never pick the same port, in this process or another", async () => {
  const ports = [21_001, 21_002, 21_003];
  const claims = mkdtempSync(join(tmpdir(), "ocw-test-claims-"));
  try {
    let n = 0;
    const pick = () => ports[Math.floor(n++ / 3) % 3]!; // each port is offered three times in a row
    const picked = await Promise.all(ports.map(() => testPort(80, pick, claims)));
    expect(new Set(picked.map((p) => p.host)).size).toBe(3);
    // A claim is only for the time a container takes to open its port.
    utimesSync(join(claims, "21002"), new Date(0), new Date(0));
    expect((await testPort(80, pick, claims)).host).toBe(21_002);
  } finally {
    rmSync(claims, { recursive: true, force: true });
  }
});
