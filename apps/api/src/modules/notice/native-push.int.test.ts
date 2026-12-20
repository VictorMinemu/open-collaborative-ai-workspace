import { expect, it } from "vitest";
import { localNativeProvider } from "../../testing-native-provider";
import { sendNativePush } from "./native-push";

it("performs loopback TLS delivery with a signed HTTP/2 request, OAuth renewal, key rotation, provider errors and no redirects", async () => {
  const target = { environment: "sandbox", appId: "dev.ocw.mobile.synthetic" } as const;
  const ios = { ...target, platform: "ios" as const, token: "fe".repeat(32) };
  const android = { ...target, platform: "android" as const, token: "synthetic:" + "x".repeat(144) };
  const receipts: string[] = [];
  const fixture = await localNativeProvider((platform, token) => {
    const expected = platform === "ios" ? ios.token : android.token;
    receipts.push(expected === token ? platform : "wrong");
  });
  try {
    const send = (device: typeof ios | typeof android) => sendNativePush(fixture, device, fixture.transport);
    for (const device of [ios, android]) {
      fixture.outcome("ok");
      expect(await send(device)).toBe("accepted");
      fixture.rotate();
      expect(await send(device)).toBe("accepted");
      for (const [value, outcome] of [
        ["retry", "retry"],
        ["gone", "gone"],
        ["unavailable", "retry"],
        ["redirect", "failed"],
        ["timeout", "unknown"],
      ] as const) {
        fixture.outcome(value);
        expect(await send(device)).toBe(outcome);
      }
    }
    expect(fixture.counts).toMatchObject({ ios: 7, android: 7, wrong: 0, malformed: 0 });
    expect(fixture.counts.oauth).toBeGreaterThanOrEqual(2);
    expect(receipts).toEqual(["ios", "ios", "android", "android"]);
    expect(await sendNativePush(fixture, { ...ios, appId: "dev.ocw.mobile" }, fixture.transport)).toBe(
      "failed",
    );
    expect(await sendNativePush(fixture, { ...ios, token: "invalid" }, fixture.transport)).toBe("failed");
    expect(
      await sendNativePush(fixture, android, { ...fixture.transport, certificate: Buffer.from("invalid") }),
    ).not.toBe("accepted");
    expect(fixture.counts).toMatchObject({ ios: 7, android: 7, wrong: 0, malformed: 0 });
  } finally {
    await fixture.stop();
  }
}, 30000);
