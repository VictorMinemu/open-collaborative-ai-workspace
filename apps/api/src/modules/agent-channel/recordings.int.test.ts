import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { ATTACHMENT_READ_LIMITS, ATTACHMENT_READ_SENTENCES } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { type AttachmentRow, type ObjectStorage, untrustedFileBlock } from "../artifact";
import {
  createRecordings,
  RECORDING_CUT,
  RECORDING_NOTE,
  RECORDING_SENTENCES,
  RECORDING_TIMING,
} from "./recordings";

/**
 * ADR-0164: a bot reads an audio or video file of its conversation as text. The same route, decision, budget, taint and
 * audit as every other file (07.15); the engine is the operator's own container, here a fake that speaks the same
 * OpenAI-compatible request. Real PostgreSQL, Redis and Garage.
 */

const READ = "ocw_attachment_read";
const SPEECH = "Buenas tardes. Empezamos con las ventas de noviembre.";

interface Engine {
  server: Server;
  url: string;
  /** Requests the engine accepted, and the most it ever had open at once. */
  seen: string[];
  peak: number;
  answer: () => { status: number; body: unknown };
  /** While set, answers wait for it. */
  gate: Promise<void> | null;
}

const spoken = (text = SPEECH, plain = false) => ({
  status: 200,
  body: {
    task: "transcribe",
    text,
    duration: 3725,
    segments: (plain
      ? []
      : [
          [0.4, 6.1, "Buenas tardes."],
          [3671.2, 3700, "Empezamos con las ventas de noviembre."],
        ]
    ).map(([start, end, line], id) => ({
      id,
      seek: 0,
      start,
      end,
      text: line,
      tokens: [],
      temperature: 0,
      avg_logprob: 0,
      compression_ratio: 0,
      no_speech_prob: 0,
    })),
  },
});
const refusal = (status: number) => ({ status, body: { error: { message: "x", type: "x" } } });

async function startEngine(): Promise<Engine> {
  let open = 0;
  const bodyOf = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("latin1");
  };
  const engine = { seen: [], peak: 0, answer: spoken, gate: null } as unknown as Engine;
  engine.server = createServer(async (req, res) => {
    engine.seen.push(await bodyOf(req));
    open++;
    engine.peak = Math.max(engine.peak, open);
    await engine.gate;
    open--;
    const { status, body } = engine.answer();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => engine.server.listen(0, "127.0.0.1", resolve));
  engine.url = `http://127.0.0.1:${(engine.server.address() as AddressInfo).port}`;
  return engine;
}

let storage: TestStorage;
let engine: Engine;
let s: SandboxStack;
let bot: { id: string; dm: string };

const read = (ev: Json, attachmentId: string, to = bot) =>
  s.cell("/attachments/read", { eventId: ev.eventId, agentId: to.id, attachmentId });

/** The smallest bytes `file-type` recognises as an MP3 (an ID3 header), with a marker of their own. */
const recording = (marker: string) =>
  Buffer.concat([
    Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00", "latin1"),
    Buffer.from(marker),
    Buffer.alloc(64),
  ]);

async function sent(marker: string, to = bot) {
  const upload = { name: "reunion.mp3", type: "audio/mpeg", bytes: recording(marker) };
  const file = await uploadAttachment(s.sam, to.dm, upload);
  const ev = await s.turnOf(s.sam, to.dm, to.id, { body: "transcribe esto", attachmentIds: [file] });
  return { file, ev };
}

const turnRow = async (ev: Json) =>
  (
    await s.su.query(
      "select tainted, attachment_reads, attachment_chars from app.agent_turns where event_id = $1",
      [ev.eventId],
    )
  ).rows[0] as Json;

beforeAll(async () => {
  Object.assign(RECORDING_TIMING, { waitMs: 1_500, pollMs: 50 });
  storage = await startTestStorage();
  engine = await startEngine();
  s = await startSandboxStack({
    env: { ...storage.env, OCW_TRANSCRIBE_URL: engine.url, OCW_TRANSCRIBE_MAX_MINUTES: "90" },
  });
  bot = await s.newBot("Listener");
}, 240_000);

afterAll(async () => {
  await s?.stop();
  engine?.server.closeAllConnections();
  engine?.server.close();
  await storage?.stop();
});

beforeEach(() => {
  engine.seen.length = 0;
  engine.peak = 0;
  engine.answer = spoken;
  engine.gate = null;
});
afterEach(async () => {
  // Every job ended: the slot is free again for the next case.
  await expect
    .poll(() => s.stack.built.core.bus.pub.get("ocw:recordings:slot").catch(() => null), { timeout: 10_000 })
    .toBeNull();
});

describe("a recording attached in the conversation", () => {
  it("is listed as readable, read as a timed transcript, tainting and counted like any other file", async () => {
    const { file, ev } = await sent("one");
    expect(ev.turn.tools).toContain(READ);
    expect((ev.turn.attachments as Json[]).find((a) => a.id === file)).toMatchObject({
      kind: "other",
      access: "read",
    });

    const lines = "[0:00:00] Buenas tardes.\n[1:01:11] Empezamos con las ventas de noviembre.";
    const res = await ok(read(ev, file));
    expect(res).toEqual({
      kind: "text",
      attachmentId: file,
      name: "reunion.mp3",
      text: `${RECORDING_NOTE}\n${untrustedFileBlock("reunion.mp3", lines)}`,
      chars: lines.length,
      truncated: false,
    });
    expect(await turnRow(ev)).toEqual({ tainted: true, attachment_reads: 1, attachment_chars: lines.length });
    expect(engine.seen).toHaveLength(1);
    expect(engine.seen[0]).toContain("one");

    // Asked again within the hour: the same text, without the engine.
    expect((await ok(read(ev, file))).text).toBe(res.text);
    expect(engine.seen).toHaveLength(1);
  });

  it("leaves no transcript in the audit, the database or the logs", async () => {
    const { rows } = await s.su.query("select metadata::text as m from app.audit_events");
    const audited = rows.map((r) => r.m as string).join("\n");
    for (const hay of [audited, s.logs.join("\n")]) expect(hay).not.toContain("ventas de noviembre");
  });

  it("takes longer than one call: the bot is told to come back, the job goes on, the next call has the text", async () => {
    let open = () => {};
    engine.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { file, ev } = await sent("slow");
    const waiting = await ok(read(ev, file));
    expect(waiting).toEqual({
      kind: "refused",
      attachmentId: file,
      code: "busy",
      sentence: RECORDING_SENTENCES.working,
    });
    // Nothing failed: the call is not shown as an error.
    const { rows } = await s.su.query("select status from app.agent_tool_calls where event_id = $1", [
      ev.eventId,
    ]);
    expect(rows).toEqual([{ status: "ok" }]);
    expect((await turnRow(ev)).attachment_chars).toBe(0);

    open();
    const done = await ok(read(ev, file));
    expect(done.kind).toBe("text");
    expect(engine.seen).toHaveLength(1);
  });

  it("only one recording is transcribed at a time; the second starts once the first ends", async () => {
    let open = () => {};
    engine.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const a = await sent("first");
    // A private chat has one live turn at a time, so the second recording goes to another bot.
    const other = await s.newBot("Second listener");
    const b = await sent("second", other);
    const [ra, rb] = await Promise.all([ok(read(a.ev, a.file)), ok(read(b.ev, b.file, other))]);
    expect([ra.code, rb.code]).toEqual(["busy", "busy"]);
    expect([ra.sentence, rb.sentence].sort()).toEqual(
      [RECORDING_SENTENCES.working, RECORDING_SENTENCES.queued].sort(),
    );
    expect(engine.seen).toHaveLength(1);
    open();
    expect((await ok(read(b.ev, b.file, other))).kind).toBe("text");
    expect((await ok(read(a.ev, a.file))).kind).toBe("text");
    expect(engine.peak).toBe(1);
  });

  it.each([
    [413, "too_large", RECORDING_SENTENCES.tooLong(90)],
    [422, "extraction_failed", RECORDING_SENTENCES.unreadable],
    [500, "unavailable", RECORDING_SENTENCES.down],
  ] as const)(
    "the engine answers %i: a fixed sentence, never the engine's words",
    async (status, code, sentence) => {
      engine.answer = () => refusal(status);
      const { file, ev } = await sent(`status-${status}`);
      expect(await ok(read(ev, file))).toEqual({ kind: "refused", attachmentId: file, code, sentence });
    },
  );

  it("without speech it says so", async () => {
    engine.answer = () => ({ status: 200, body: { text: "", duration: 60, segments: [] } });
    const { file, ev } = await sent("silence");
    expect(await ok(read(ev, file))).toMatchObject({
      code: "extraction_failed",
      sentence: RECORDING_SENTENCES.noSpeech,
    });
  });

  it("a message deleted while the engine worked gives nothing back", async () => {
    let open = () => {};
    engine.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { file, ev } = await sent("deleted");
    const pending = read(ev, file) as Promise<Res>;
    await expect.poll(() => engine.seen.length).toBe(1);
    await s.su.query("update app.messages set deleted_at = now() where id = $1", [ev.message.id]);
    open();
    expect(await ok(pending)).toMatchObject({
      code: "not_found",
      sentence: ATTACHMENT_READ_SENTENCES.not_found,
    });
  });

  it("another conversation's bot never reaches it, even once it is transcribed", async () => {
    const { file, ev } = await sent("private");
    expect((await ok(read(ev, file))).kind).toBe("text");
    // That bot has a recording of its own, so its turn carries the tool and only the row rule stands in the way.
    const other = await s.newBot("Outsider");
    const own = await sent("own", other);
    expect(await ok(read(own.ev, file, other))).toEqual({
      kind: "refused",
      attachmentId: file,
      code: "not_found",
      sentence: ATTACHMENT_READ_SENTENCES.not_found,
    });
    expect(engine.seen).toHaveLength(1);
  });

  it("a transcript too long to show whole says so, inside the answer's bounds", async () => {
    engine.answer = () => spoken("palabra ".repeat(20_000), true);
    const { file, ev } = await sent("long");
    const res = await ok(read(ev, file));
    expect(res).toMatchObject({ kind: "text", truncated: true, chars: ATTACHMENT_READ_LIMITS.charsPerFile });
    expect(String(res.text).startsWith(RECORDING_NOTE + RECORDING_CUT)).toBe(true);
  });

  it("the bounds hold with the longest file name", () => {
    const text = untrustedFileBlock("n".repeat(120), "x".repeat(ATTACHMENT_READ_LIMITS.charsPerFile));
    expect(`${RECORDING_NOTE}${RECORDING_CUT}\n${text}`.length).toBeLessThanOrEqual(
      ATTACHMENT_READ_LIMITS.charsPerFile + 512,
    );
    for (const sentence of Object.values(RECORDING_SENTENCES))
      expect((typeof sentence === "string" ? sentence : sentence(90)).length).toBeLessThanOrEqual(300);
  });

  it("what is wrong with the file outlives a long task's wait; the engine being down is tried again", async () => {
    const redis = s.stack.built.core.bus.pub;
    const ttl = async (file: string) => redis.ttl(`ocw:recordings:text:${s.orgA}:${file}`);
    for (const [status, low, high] of [
      [422, 7_000, 7_200],
      [500, 200, 300],
    ] as const) {
      engine.answer = () => refusal(status);
      const { file, ev } = await sent(`ttl-${status}`);
      await ok(read(ev, file));
      expect(await ttl(file)).toBeGreaterThan(low);
      expect(await ttl(file)).toBeLessThanOrEqual(high);
    }
  });

  it("an engine still busy for a replica that died is not a failure", async () => {
    engine.answer = () => refusal(503);
    const { file, ev } = await sent("busy-engine");
    expect(await ok(read(ev, file))).toMatchObject({ code: "busy" });
    engine.answer = spoken;
    await expect
      .poll(async () => (await ok(read(ev, file))).kind, { timeout: 15_000, interval: 100 })
      .toBe("text");
  });

  it("a replica that died holds the slot only until its lease ends", async () => {
    await s.stack.built.core.bus.pub.set("ocw:recordings:slot", "gone:1", {
      expiration: { type: "PX", value: 2_000 },
    });
    const { file, ev } = await sent("after-a-crash");
    expect(await ok(read(ev, file))).toMatchObject({ sentence: RECORDING_SENTENCES.queued });
    expect((await ok(read(ev, file))).kind).toBe("text");
  });

  it("a store that stalls ends with the API, and the slot is free at once", async () => {
    const recordings = createRecordings(s.stack.built.core);
    const stalled = { stream: async () => new Readable({ read() {} }) } as unknown as ObjectStorage;
    const row = {
      id: randomUUID(),
      organizationId: s.orgA,
      conversationId: bot.dm,
      sizeBytes: 10,
    } as AttachmentRow;
    expect(await recordings?.read(stalled, row, 10)).toMatchObject({ code: "busy", pending: true });
    recordings?.close();
    await recordings?.closed();
    expect(await s.stack.built.core.bus.pub.get("ocw:recordings:slot")).toBeNull();
  });

  // Last: it closes the API.
  it("closing the API answers a call that waits instead of waiting for it", async () => {
    RECORDING_TIMING.waitMs = 60_000;
    engine.gate = new Promise<void>(() => {});
    const { file, ev } = await sent("closing");
    const waiting = read(ev, file) as Promise<Res>;
    await expect.poll(() => engine.seen.length).toBe(1);
    const started = Date.now();
    const closing = s.stack.built.app.close();
    expect(await ok(waiting)).toMatchObject({ code: "busy" });
    expect(Date.now() - started).toBeLessThan(8_000);
    // The test client's idle keep-alive sockets, not a request (as in the harness's own stop).
    s.stack.built.app.server.closeAllConnections();
    await closing;
  });
});
