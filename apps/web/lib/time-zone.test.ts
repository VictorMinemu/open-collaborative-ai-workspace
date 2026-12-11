import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceTimeZone, ensureTimeZoneOnce, resetTimeZoneAttempt } from "./time-zone";

/**
 * The person's zone on the web (07.24 D-18, D-32; UI-SPEC § 10.1): when `/me` says `timeZone: null`, the browser's IANA
 * zone is sent once per session, silently; a stored zone (or an older API without the field) is never touched, an
 * unknown zone is never sent and a failed send is not retried. The hook's body is `ensureTimeZoneOnce`, tested pure.
 */

beforeEach(() => resetTimeZoneAttempt());
afterEach(() => vi.restoreAllMocks());

describe("ensureTimeZoneOnce", () => {
  it("useEnsureTimeZone PUTs the Intl zone once when /me.timeZone is null and never when it is set", async () => {
    const put = vi.fn(async (_zone: string) => undefined);
    await ensureTimeZoneOnce(null, "Europe/Madrid", put);
    await ensureTimeZoneOnce(null, "Europe/Madrid", put);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith("Europe/Madrid");

    resetTimeZoneAttempt();
    const untouched = vi.fn(async (_zone: string) => undefined);
    await ensureTimeZoneOnce("Europe/Madrid", "America/New_York", untouched);
    // `undefined`: an older API that does not send the field; it is not "unset".
    await ensureTimeZoneOnce(undefined, "America/New_York", untouched);
    expect(untouched).not.toHaveBeenCalled();
  });

  it("an unknown Intl zone is not sent", async () => {
    const put = vi.fn(async (_zone: string) => undefined);
    await ensureTimeZoneOnce(null, "Mars/Olympus", put);
    await ensureTimeZoneOnce(null, null, put);
    await ensureTimeZoneOnce(null, "", put);
    expect(put).not.toHaveBeenCalled();
  });

  it("a set zone does not spend the session's attempt", async () => {
    const put = vi.fn(async (_zone: string) => undefined);
    await ensureTimeZoneOnce("Europe/Madrid", "America/New_York", put);
    await ensureTimeZoneOnce(null, "Mars/Olympus", put);
    // Neither call above sent anything, so a later null with a known zone still sends once.
    await ensureTimeZoneOnce(null, "America/New_York", put);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith("America/New_York");
  });

  it("a failed PUT is not retried in the session", async () => {
    const put = vi.fn(async (_zone: string): Promise<void> => {
      throw new Error("network");
    });
    await expect(ensureTimeZoneOnce(null, "Europe/Madrid", put)).resolves.toBeUndefined();
    await ensureTimeZoneOnce(null, "Europe/Madrid", put);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("a PUT that throws synchronously is swallowed too", async () => {
    const put = vi.fn((_zone: string): Promise<void> => {
      throw new Error("boom");
    });
    await expect(ensureTimeZoneOnce(null, "Europe/Madrid", put)).resolves.toBeUndefined();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("two calls in the same tick send once (the flag is set before the request)", async () => {
    const put = vi.fn(async (_zone: string) => undefined);
    await Promise.all([
      ensureTimeZoneOnce(null, "Asia/Tokyo", put),
      ensureTimeZoneOnce(null, "Asia/Tokyo", put),
    ]);
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe("deviceTimeZone", () => {
  it("deviceTimeZone reads Intl and never falls back", () => {
    const real = Intl.DateTimeFormat;
    const resolved = (timeZone: string) =>
      vi
        .spyOn(Intl, "DateTimeFormat")
        .mockImplementation(
          () =>
            ({ resolvedOptions: () => ({ ...real().resolvedOptions(), timeZone }) }) as Intl.DateTimeFormat,
        );

    resolved("Europe/Madrid");
    expect(deviceTimeZone()).toBe("Europe/Madrid");
    vi.restoreAllMocks();

    resolved("");
    expect(deviceTimeZone()).toBeNull();
    vi.restoreAllMocks();

    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new RangeError("no Intl");
    });
    expect(deviceTimeZone()).toBeNull();
  });
});
