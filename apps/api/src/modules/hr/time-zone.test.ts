import { describe, expect, it } from "vitest";
import { localDateOf, localNow, localTimeOf, localTimeToInstant, personZone } from "./time-zone";

/**
 * 07.20-04 (D-22, PD-03, PD-10): the person's zone and the conversions between instants and person-local dates and
 * times. Every expectation names its zone explicitly, so the results never depend on the machine's `TZ`.
 */

describe("personZone (D-22)", () => {
  it("is the person's own zone when set, else the organization's HR zone", () => {
    expect(personZone({ timeZone: "America/Bogota" }, { timeZone: "Europe/Madrid" })).toBe("America/Bogota");
    expect(personZone({ timeZone: null }, { timeZone: "Europe/Madrid" })).toBe("Europe/Madrid");
  });
});

describe("instant → local date and time", () => {
  it("localDateOf an instant past UTC midnight is still the previous day in Bogota", () => {
    expect(localDateOf("2027-03-04T03:30:00Z", "America/Bogota")).toBe("2027-03-03");
    expect(localDateOf(new Date("2027-03-04T03:30:00Z"), "UTC")).toBe("2027-03-04");
  });

  it("localTimeOf uses a 24-hour clock (midnight is 00:00, never 24:00)", () => {
    expect(localTimeOf("2027-03-04T05:00:00Z", "America/Bogota")).toBe("00:00");
    expect(localTimeOf("2027-03-03T23:02:00Z", "America/Bogota")).toBe("18:02");
  });

  it("localNow gives both", () => {
    expect(localNow("Europe/Madrid", new Date("2027-07-01T21:59:00Z"))).toEqual({
      date: "2027-07-01",
      time: "23:59",
    });
  });
});

describe("localTimeToInstant (PD-10 DST rule)", () => {
  it("an ordinary wall time", () => {
    expect(localTimeToInstant("2027-03-03", "18:00", "America/Bogota")).toBe("2027-03-03T23:00:00.000Z");
  });

  it("a wall time inside the spring-forward gap moves one hour later", () => {
    expect(localTimeToInstant("2027-03-28", "02:30", "Europe/Madrid")).toBe("2027-03-28T01:30:00.000Z");
  });

  it("a wall time inside the autumn overlap takes the first occurrence", () => {
    expect(localTimeToInstant("2027-10-31", "02:30", "Europe/Madrid")).toBe("2027-10-31T00:30:00.000Z");
  });

  it("midnight and the last minute of the day stay on their date", () => {
    expect(localTimeToInstant("2027-03-03", "00:00", "America/Bogota")).toBe("2027-03-03T05:00:00.000Z");
    expect(localTimeToInstant("2027-03-03", "23:59", "Europe/Madrid")).toBe("2027-03-03T22:59:00.000Z");
  });

  it("round-trips through localDateOf and localTimeOf on ordinary times", () => {
    for (const [date, time, tz] of [
      ["2027-01-15", "09:02", "Europe/Madrid"],
      ["2027-07-15", "21:45", "Asia/Tokyo"],
      ["2027-12-31", "23:30", "America/Los_Angeles"],
    ] as const) {
      const at = localTimeToInstant(date, time, tz);
      expect(localDateOf(at, tz)).toBe(date);
      expect(localTimeOf(at, tz)).toBe(time);
    }
  });

  it("refuses a malformed date or time", () => {
    expect(() => localTimeToInstant("2027-02-30", "09:00", "UTC")).toThrow();
    expect(() => localTimeToInstant("2027-03-03", "24:00", "UTC")).toThrow();
  });
});
