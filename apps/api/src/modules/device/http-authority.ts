import { Transform } from "node:stream";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { unauthorized } from "../../lib/errors";
import { assertCurrentDeviceAuthority, DeviceAuthorityLost } from "./auth";
import type { DeviceRef } from "./hub";

/** Keep the original request identity across user lenses. Complete external I/O
 * before opening this transaction and check again if the handler had to wait. */
export async function withDeviceHttp<T>(
  core: Pick<Core, "db">,
  device: DeviceRef,
  userId: string | null,
  perform: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    return await core.db.withTenant({ organizationId: device.organizationId, userId }, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device, "http");
      const value = await perform(tx);
      await assertCurrentDeviceAuthority(tx, device, "http");
      return value;
    });
  } catch (error) {
    if (error instanceof DeviceAuthorityLost) throw unauthorized("Invalid device token");
    throw error;
  }
}

/** A stream may be idle while the connection changes. Never keep a transaction
 * open waiting for the object store, the next chunk, or a slow reader. */
export async function checkDeviceHttp(core: Pick<Core, "db">, device: DeviceRef): Promise<void> {
  try {
    await core.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
      assertCurrentDeviceAuthority(tx, device, "http"),
    );
  } catch (error) {
    if (error instanceof DeviceAuthorityLost) throw unauthorized("Invalid device token");
    throw error;
  }
}

export function deviceStreamGuard(core: Pick<Core, "db">, device: DeviceRef): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      void checkDeviceHttp(core, device).then(
        () => done(null, chunk),
        (error: unknown) => done(error instanceof Error ? error : unauthorized()),
      );
    },
  });
}
