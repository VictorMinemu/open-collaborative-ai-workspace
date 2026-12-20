import { expect, it } from "vitest";
import { appSequence, parseAppCsv, type SeenAppEvent } from "./mini-app-data";

it("accepts only the quoted CSV dialect, including embedded newlines and escaped quotes", () => {
  expect(parseAppCsv('"Title","Status"\r\n"Text: =SUM(1,2)","He said ""yes""\nnext"\r\n')).toEqual([
    ["Title", "Status"],
    ["Text: =SUM(1,2)", 'He said "yes"\nnext'],
  ]);
  for (const invalid of ["", '"a",b\r\n', '"a"\n', '"a"', '"a","b"\r\n"1"\r\n', '"a"\r\n"2",'])
    expect(() => parseAppCsv(invalid)).toThrow();
});

it("counts only committed mount refreshes in sequence, refusing unknown fields or gaps", () => {
  const event: SeenAppEvent = {
    topic: "map:one",
    type: "mini_app.changed",
    seq: 1,
    data: { kind: "refresh" },
  };
  expect(appSequence([{ ...event, topic: "map:two" }, event, { ...event, seq: 2 }], "one")).toEqual([1, 2]);
  for (const invalid of [
    event,
    { ...event, seq: 3 },
    { ...event, type: "unknown", seq: 2 },
    { ...event, seq: 2, data: { kind: "refresh", value: "unreviewed" } },
  ])
    expect(() => appSequence([event, invalid], "one")).toThrow();
});
