import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { runProbes } from "../../../../../scripts/chmu-probes";
import { meetingAudio } from "../../testing-meeting-audio";
import { startMeetingWorld } from "../../testing-meetings";

it("keeps PCM, transcript and untrusted labels out of jobs, data, audit, cache and diagnostics", async () => {
  const w = await startMeetingWorld();
  try {
    const { open, upload, status } = meetingAudio(w);
    const id = await open(1);
    const marker = "FAKE:MEETING-" + runProbes().speech;
    const first = await upload(id, 0, 1, { marker });
    const content = "Synthetic meeting decision.";
    expect(first.body.text === content).toBe(true);
    expect((await status(id)).frames).toBe(16000);
    const probe = await w.su.query("select count(*) from app.dictation_usage_records where user_id=$1", [
      w.samId,
    ]);
    expect(probe.rows[0].count).toBe("1");
    const searches = [marker, content];
    const tables = await w.su.query(
      "select format('%I.%I',schemaname,tablename) as name from pg_tables where schemaname in ('app','pgboss')",
    );
    expect(tables.rowCount).toBeGreaterThan(20);
    for (const { name } of tables.rows) {
      const r = await w.su.query(
        `select exists(select 1 from ${name} r where to_jsonb(r)::text like any($1::text[])) as found`,
        [searches.map((s) => "%" + s + "%")],
      );
      expect(r.rows[0].found, String(name)).toBe(false);
    }
    const bus = w.core.bus.pub;
    const positive = randomUUID();
    await bus.set("audio-control", positive, { EX: 60 });
    let found = false;
    for (const key of await bus.keys("*")) {
      const data = await bus.dump(key);
      const text = key + String(data);
      found ||= text.includes(positive);
      expect(searches.some((n) => text.includes(n))).toBe(false);
    }
    expect(found).toBe(true);
    expect(w.logs.some((line) => searches.some((n) => line.includes(n)))).toBe(false);
    expect((await w.control()).transcriptions).toBe(1);
    expect((await w.control()).inferences).toBe(0);
  } finally {
    await w.stop();
  }
}, 240000);
