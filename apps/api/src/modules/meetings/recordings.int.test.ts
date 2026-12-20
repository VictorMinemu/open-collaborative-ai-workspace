import { MeetingRecordingPage, RecordingSelection } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { type MeetingWorld, meetingsPath, startMeetingWorld } from "../../testing-meetings";
import { readSelectedTranscript } from "./recordings";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});

it("offers only the member's explicit accounts and never exposes a generated transcript in the picker", async () => {
  const r = await fetch(w.stack.baseUrl + meetingsPath + "/sources", {
    headers: { cookie: w.sam.cookieHeader },
  });
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(r.status).toBe(200);
  const key = await w.source();
  const list = await ok(w.invoke("POST", "/recordings", key));
  expect(MeetingRecordingPage.parse(list).items.map((r) => r.status)).toContain("not_transcribed");
  expect(JSON.stringify(list)).not.toMatch(/transcript text|fixture-atlas|secretId|ranges|\\btoken\\b/u);
  for (const other of [w.alex, w.victor, w.eve]) {
    expect((await other.request("POST", meetingsPath + "/recordings", key)).status).toBe(404);
    expect((await ok(other.request("GET", meetingsPath + "/sources"))).accounts).toHaveLength(0);
  }
  const n = await w.count();
  for (const extra of [
    { url: "https://other.invalid" },
    { tool: "other" },
    { credentials: "no" },
    { name: "Work" },
    { account: "default" },
  ])
    expect((await w.invoke("POST", "/recordings", { ...key, ...extra })).status).toBe(400);
  expect((await w.invoke("POST", "/recordings", { ...key, cursor: "forged" })).status).toBe(409);
  expect(await w.count()).toBe(n);
});
it("reassembles two bounded selected pages once and rejects a changed revision without using a replacement", async () => {
  const source = await w.source();
  const { items } = MeetingRecordingPage.parse(await ok(w.invoke("POST", "/recordings", source)));
  await w.setDefault(w.summit);
  let consumed = 0;
  const select = (i: number) =>
    RecordingSelection.parse({ ...source, id: items[i]!.id, revision: items[i]!.revision });
  const read = (i: number) =>
    readSelectedTranscript(w.core, w.viewer, select(i), async (ranges) => {
      consumed++;
      expect(ranges.map((r) => r.id)).toEqual(["r1", "r2"]);
      expect(ranges[0]?.text.includes("atlas")).toBe(true);
      return true;
    });
  expect(await read(0)).toBe(true);
  for (let i = 1; i < items.length; i++) await expect(read(i)).rejects.toThrow();
  await w.control({ breakPage: true });
  await expect(read(0)).rejects.toThrow();
  await w.control({ breakPage: false, revision: 2 });
  await expect(read(0)).rejects.toMatchObject({ code: "meeting_changed" });
  expect(consumed).toBe(1);
  expect((await w.control()).inferences).toBe(0);
  expect(w.logs.join("")).not.toContain("transcript text");
});
it("requires the original grant after reconnect and shows disconnected accounts safely", async () => {
  const source = await w.source();
  await w.control({ revoked: true });
  expect((await w.invoke("POST", "/recordings", source)).body).toMatchObject({
    error: { code: "meeting_needs_reconnect" },
  });
  await ok(w.sam.request("DELETE", w.path + "/" + w.atlas));
  expect((await w.invoke("POST", "/recordings", source)).status).toBe(404);
});
