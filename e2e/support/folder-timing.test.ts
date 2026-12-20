import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { FolderTiming, isFolderIdentityRequest } from "../../apps/desktop/e2e/support/folder-timing";

function socket() {
  const seen: Buffer[] = [];
  const timing = new FolderTiming((_id, b) => seen.push(b));
  const open = Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n");
  const frame = (kind: string, payload: object = {}) => {
    const body = Buffer.from(
      JSON.stringify({ type: "command", kind, payload, id: randomUUID(), padding: "x".repeat(128) }),
    );
    const header = Buffer.from([0x81, 126, 0, 0]);
    header.writeUInt16BE(body.length, 2);
    return Buffer.concat([header, body]);
  };
  return { seen, timing, open, frame };
}

it.each(["stage", "start", "stop"] as const)(
  "delays only the actual %s frame and preserves the exact bytes across splits",
  (step) => {
    const { seen, timing, frame, open } = socket();
    const target =
      step === "start"
        ? frame("session.start", { folderExecution: {} })
        : frame("folder.command", { action: step });
    const unrelated = frame("session.start", {});
    timing.receiving(1, open);
    timing.holdNext(step);
    timing.receiving(1, target.subarray(0, 3));
    timing.receiving(1, Buffer.concat([target.subarray(3), unrelated]));
    expect(timing.waiting).toBe(true);
    expect(seen).toEqual([open, unrelated]);
    timing.resume();
    expect(seen).toEqual([open, unrelated, target]);
    timing.holdNext(step);
    timing.receiving(1, target);
    timing.forget(1);
    expect(timing.waiting).toBe(false);
    expect(() => timing.resume()).toThrow();
  },
);

it("drops only a matching response and never supplies a synthetic receipt", () => {
  const { seen, timing } = socket();
  const posted: Buffer[] = [];
  const path = "/api/v1/runtime/local-folders/stages/" + randomUUID() + "/staged";
  const request = Buffer.from("POST " + path + " HTTP/1.1\r\n\r\n");
  const unrelated = Buffer.from("HTTP/1.1 200 OK\r\n\r\n");
  const write = (b: Buffer) => posted.push(b);
  timing.loseNext("staged");
  timing.sending(1, request, write);
  timing.receiving(2, unrelated);
  expect(timing.dropped).toBe(false);
  timing.receiving(1, unrelated);
  expect(timing.dropped).toBe(true);
  expect(seen).toEqual([unrelated]);
  expect(posted).toEqual([request]);
  timing.forget(1);
  timing.holdStagedUpload();
  timing.sending(3, request, write);
  const body = Buffer.from("{}");
  timing.sending(3, body, write);
  expect(timing.stagedUpload).toBe(true);
  expect(posted).toHaveLength(1);
  timing.continueStagedUpload();
  expect(posted).toEqual([request, request, body]);
  expect(() => timing.continueStagedUpload()).toThrow();
});

it("keeps only the original account check reachable during a daemon outage", () => {
  const id = randomUUID();
  const get = (path: string) => Buffer.from("GET " + path + " HTTP/1.1\r\n\r\n");
  const route = "/api/v1/local-folders/desktop/";
  expect(isFolderIdentityRequest(get(route + id), id)).toBe(true);
  for (const bytes of [
    get(route + randomUUID()),
    get(route + id + "/other"),
    get("/api/v1/runtime/local-folders/identity"),
    get("/api/v1/runtime/link"),
    get(route + id).subarray(0, 6),
    Buffer.from("POST " + route + id + " HTTP/1.1\r\n\r\n"),
  ])
    expect(isFolderIdentityRequest(bytes, id)).toBe(false);
});

it("holds a real folder start carrying the generation and dispatch deadline", () => {
  const { seen, timing, frame, open } = socket();
  const preparationId = randomUUID();
  const folderGeneration = { preparationId, generation: 2 };
  const folderDeadline = new Date(Date.now() + 1000).toISOString();
  const projectLocalId = "folder:" + preparationId;
  const start = frame("session.start", { folderGeneration, folderDeadline, projectLocalId });
  const prompt = frame("prompt", { folderGeneration, folderDeadline });
  const ordinary = frame("session.start", { projectLocalId: randomUUID() });
  const stop = frame("folder.command", { action: "stop" });
  timing.receiving(1, open);
  timing.holdNext("start");
  timing.receiving(1, Buffer.concat([prompt, ordinary, start.subarray(0, 5)]));
  timing.receiving(1, Buffer.concat([start.subarray(5), stop]));
  expect(timing.waiting).toBe(true);
  expect(seen).toEqual([open, prompt, ordinary, stop]);
  timing.resume();
  expect(seen).toEqual([open, prompt, ordinary, stop, start]);
});
