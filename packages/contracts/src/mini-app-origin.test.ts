import { describe, expect, it } from "vitest";
import { isolatedAppOrigin, MiniAppOrigin } from "./mini-app-origin";

describe("isolated host configuration", () => {
  it("canonicalizes host case, IDNA and default ports, allowing loopback only in a local harness", () => {
    expect(MiniAppOrigin.parse("HTTPS://BÜCHER.example:443/")).toBe("https://xn--bcher-kva.example");
    expect(isolatedAppOrigin("http://viewer.localhost:6790", [], true)).toBe("http://viewer.localhost:6790");
    expect(isolatedAppOrigin("http://viewer.localhost:6790", [], false)).toBeNull();
    expect(isolatedAppOrigin("http://viewer.example", [], true)).toBeNull();
  });
  it("rejects credentials and path, protocol, cookie-domain and IP aliases", () => {
    for (const host of [
      "https://viewer.test.",
      "https://viewer.test//",
      "https://viewer.test/../",
      "https://user@viewer.test",
      "https://viewer.test#",
      "https://viewer.test?",
      "https://*.test",
      "https://v%69ewer.test",
      "https://viewer.test\\",
      "file:///",
      "https://0x7f000001",
      "https://127.1",
      "https://127.0.0.1:4430",
      "https://xn--bcher-kva.example",
      "https://child.login.test",
      "https://example.org",
      "https://VIEWER.test:443",
    ]) {
      expect(
        isolatedAppOrigin(
          host,
          [
            "https://127.0.0.1",
            "https://bücher.example",
            "https://login.test",
            "https://web.example.org",
            "http://viewer.test.:3100",
          ],
          true,
        ),
        host,
      ).toBeNull();
    }
  });
});
