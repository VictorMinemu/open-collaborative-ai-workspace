import { vi } from "vitest";
import type { TestClient } from "./testing";
import { FakeDevice, registerTestDevice, rotateTestDevice } from "./testing-device";
import { pairSignedDevice } from "./testing-device-grant";
import type { DeviceReplicas } from "./testing-device-replicas";

export const deviceChanges = ["reconnect", "rotate", "replace", "revoke"] as const;
export type DeviceChange = (typeof deviceChanges)[number];

/** Commit a change on the second API while the first misses just the link
 * invalidation. Other traffic, including lease events, crosses real Redis. */
export async function changeDevice(
  stack: DeviceReplicas,
  owner: TestClient,
  paired: { deviceId: string; token: string },
  change: DeviceChange,
  options: Parameters<typeof FakeDevice.connect>[3] = {},
  sessions?: string[],
) {
  const peer = { ...stack, ...stack.peer, peer: stack };
  const client = stack.clientOnPeer(owner);
  const bus = peer.built.core.bus;
  const publish = bus.publish.bind(bus);
  let missed = 0;
  const mute = vi.spyOn(bus, "publish").mockImplementation((channel, body) => {
    if (channel === `ocw:device:${paired.deviceId}`) {
      const { op } = JSON.parse(body) as { op?: string };
      if (op === "close" || op === "replaced") {
        missed++;
        return Promise.resolve();
      }
    }
    return publish(channel, body);
  });
  let fresh: FakeDevice | undefined;
  try {
    if (change === "revoke") {
      const result = await client.request("DELETE", `/api/v1/devices/${paired.deviceId}`);
      if (result.status !== 200) throw new Error("Fixture removal did not commit");
    } else {
      let handle = paired.token;
      if (change === "rotate") handle = (await rotateTestDevice(peer, handle)).token;
      if (change === "replace") {
        const signed = await pairSignedDevice(peer, client, {
          intent: "replace_lost_key",
          deviceId: paired.deviceId,
        });
        handle = registerTestDevice(peer, signed).token;
      }
      fresh = await FakeDevice.connect(peer.baseUrl, handle, sessions, options);
    }
    if (!missed) throw new Error("Expected a link invalidation");
    return fresh;
  } catch (error) {
    await fresh?.close().catch(() => {});
    throw error;
  } finally {
    mute.mockRestore();
  }
}
