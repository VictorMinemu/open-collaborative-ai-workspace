import { expect, it } from "vitest";
import { archiveDate } from "./wayback";

it("uses only an exact UTC capture instant on an available successful snapshot", () => {
  const response = (timestamp: string, status: string | number = "200", available = true) => ({
    archived_snapshots: { closest: { available, status, timestamp, url: "https://untrusted.example.test/" } },
  });
  expect(archiveDate(response("20240229120001", 200))?.toISOString()).toBe("2024-02-29T12:00:01.000Z");
  for (const malformed of [
    null,
    { archived_snapshots: {} },
    response("20240229120001", "404"),
    response("20240229120001", 200, false),
    response("20230229120001"),
    response("20240230240000"),
    response("20241231240000"),
    response("2024022912000"),
    response("2024022912000Z"),
  ]) {
    expect(archiveDate(malformed)).toBeNull();
  }
});
