import { createServer } from "node:net";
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
  try {
    const busy = (server.address() as { port: number }).port;
    const candidates = [busy, busy, 20_123];
    expect((await testPort(80, () => candidates.shift() ?? 20_124)).host).not.toBe(busy);
  } finally {
    server.close();
  }
});
