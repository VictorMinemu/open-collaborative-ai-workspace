import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const hash = (message: string) => createHash("sha256").update(message).digest("hex");
const hex = /^[a-f0-9]{32}$/u;
function requireValid(ok: boolean) {
  if (!ok) throw new Error("Missing or inconsistent synthetic probe set");
}

export function privatePrompt(marker: string) {
  requireValid(hex.test(marker));
  return [
    marker.slice(0, 8),
    marker.slice(8, 12),
    marker.slice(12, 16),
    marker.slice(16, 20),
    marker.slice(20),
  ].join("-");
}

export function syntheticAnswer(prompt: string) {
  return "response-" + hash("reply:" + privatePrompt(prompt));
}

/** The controlled run shares a disposable seed through the child environment.
 * Independent tests make a fresh local set. No seed belongs in a command, fixture or report. */
export function runProbes(seed = process.env.OCW_CHMU_PROBE_RUN ?? randomUUID().replaceAll("-", "")) {
  requireValid(hex.test(seed));
  const marker = (purpose: string) => hash("chmu-1:" + purpose + ":" + seed).slice(0, 32);
  const prompt = marker("prompt");
  return {
    quote: marker("quote"),
    earlier: marker("earlier"),
    prompt,
    answer: syntheticAnswer(prompt).slice(9, 41),
    speech: marker("speech"),
    event: marker("event"),
    meeting: marker("meeting"),
    notice: marker("notice"),
  };
}

/** An interrupted run can resume only with the original signal set and source.
 * Keep a single commitment, never a probe, a seed, or a per-message hash. */
export function bindProbes(
  root: string,
  revision: string,
  probes: ReturnType<typeof runProbes>,
  initial: boolean,
) {
  const entries = Object.entries(probes).sort(([a], [b]) => a.localeCompare(b, "en"));
  requireValid(
    /^[a-f0-9]{64}$/u.test(revision) &&
      entries.length === 8 &&
      entries.map(([name]) => name).join(",") === "answer,earlier,event,meeting,notice,prompt,quote,speech" &&
      entries.every(([, value]) => hex.test(value)) &&
      new Set(Object.values(probes)).size === 8 &&
      syntheticAnswer(probes.prompt).startsWith("response-" + probes.answer),
  );
  const commitment = hash(JSON.stringify(["chmu-1", revision, entries]));
  const file = join(root, "probe-set.json");
  const value = JSON.stringify({ revision, commitment }) + "\n";
  if (initial && !lstatSync(file, { throwIfNoEntry: false }))
    writeFileSync(file, value, { flag: "wx", mode: 0o600 });
  const stat = lstatSync(file, { throwIfNoEntry: false });
  requireValid(
    !!stat &&
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size === Buffer.byteLength(value) &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o077) === 0,
  );
  requireValid(readFileSync(file, "utf8") === value);
}
