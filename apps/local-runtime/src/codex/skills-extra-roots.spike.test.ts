// 07.27-07 (D-24, D-57): the Codex per-session skills spike. Replays the offline recording of the pinned codex-cli
// 0.172.0 app-server (`record-codex-fixture.ts --offline --scenario skills-extra-roots`) and checks that the
// D-57 answer in 07.27-SPIKES.md agrees with it:
//   (a) `skills/extraRoots/set` after `initialize` and before `thread/start` lists the bundle skill, leaves the
//       account slot's CODEX_HOME and the repository untouched, and does not reach a second app-server (Pitfall 7);
//   (b) anything else, including a pinned binary that could not run on the recording machine (the fixture then
//       holds only `{ "meta": { "unavailable": "<reason>" } }`): `skill_read` on `ocw_session` is the path.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redact } from "../sanitize.js";

const FIXTURE = join(import.meta.dirname, "__fixtures__", "codex-0.172.0.skills-extra-roots.rpc.jsonl");
const SPIKES = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  ".planning",
  "phases",
  "07.27-platform-skills",
  "07.27-SPIKES.md",
);

const CANARY = "ocw-canary";
const CANARY_DESCRIPTION = "OCW canary skill for the 0.172.0 spike";

interface Meta {
  unavailable?: string;
  codexVersion?: string;
  codexHomeUnchanged?: boolean;
  repoUnchanged?: boolean;
  secondProcessSeesRoots?: boolean;
}

/** A recorded JSON-RPC frame; `proc: 2` marks the second app-server of the Pitfall 7 check. */
type Frame = { dir: "in" | "out"; proc?: 2; msg: Record<string, unknown> };

const lines = readFileSync(FIXTURE, "utf8")
  .split("\n")
  .filter((l) => l.trim().length > 0);
const parsed = lines.map((l) => JSON.parse(l) as Frame | { meta: Meta });
const metaLines = parsed.filter((p): p is { meta: Meta } => "meta" in p);
const meta: Meta = metaLines.at(-1)?.meta ?? {};
const allFrames = parsed.filter((p): p is Frame => "dir" in p);
/** The session's own app-server (the first process). */
const frames = allFrames.filter((f) => f.proc === undefined);
const available = meta.unavailable === undefined;
const spikes = readFileSync(SPIKES, "utf8");
const answer = /^D-57 answer: \((a|b)\)$/m.exec(spikes)?.[1];

const outIndex = (method: string) => frames.findIndex((f) => f.dir === "out" && f.msg.method === method);
const responseTo = (method: string) => {
  const i = outIndex(method);
  const id = i >= 0 ? frames[i]?.msg.id : undefined;
  return frames.find((f) => f.dir === "in" && f.msg.id === id && ("result" in f.msg || "error" in f.msg))
    ?.msg;
};

describe("Codex skills/extraRoots/set spike (07.27-07, D-57)", () => {
  it("the fixture holds exactly one meta line, last", () => {
    expect(metaLines).toHaveLength(1);
    expect("meta" in (parsed.at(-1) ?? {})).toBe(true);
  });

  it("the fixture carries no secret and no host path (redact() parity)", () => {
    for (const line of lines) {
      expect(line).not.toMatch(/Bearer |sk-[A-Za-z0-9]|\/Users\/|\/home\/|[A-Za-z]:\\\\/);
      expect(line).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      expect(redact(line)).toBe(line);
    }
  });

  it("SPIKES.md agrees with the fixture", () => {
    expect(answer, "07.27-SPIKES.md needs a line `D-57 answer: (a)` or `D-57 answer: (b)`").toBeDefined();
    const proven =
      available &&
      meta.codexVersion === "0.172.0" &&
      meta.codexHomeUnchanged === true &&
      meta.repoUnchanged === true &&
      meta.secondProcessSeesRoots === false;
    expect(answer).toBe(proven ? "a" : "b");
  });

  describe.runIf(!available)("the pinned binary could not run: fallback (b)", () => {
    it("the fixture records only the reason, and SPIKES.md records it with the (b) answer", () => {
      expect(allFrames).toHaveLength(0);
      expect(meta.unavailable?.trim().length ?? 0).toBeGreaterThan(0);
      expect(answer).toBe("b");
      expect(spikes).toContain(meta.unavailable);
    });
  });

  describe.runIf(available)("the pinned binary ran: the replay", () => {
    it("is codex-cli 0.172.0", () => {
      expect(meta.codexVersion).toBe("0.172.0");
    });

    it("shows extraRoots accepted before thread/start and skills/list returning the bundle skill with its description", () => {
      expect(frames[0]?.dir).toBe("out");
      expect(frames[0]?.msg.method).toBe("initialize");
      const set = outIndex("skills/extraRoots/set");
      const start = outIndex("thread/start");
      expect(set).toBeGreaterThan(0);
      expect(start).toBeGreaterThan(set);
      const params = frames[set]?.msg.params as { extraRoots?: unknown };
      expect(Array.isArray(params.extraRoots)).toBe(true);
      const roots = params.extraRoots as string[];
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatch(/^<tmp>\/.*\/skills$/);
      const setResponse = responseTo("skills/extraRoots/set");
      expect(setResponse).toBeDefined();
      expect(setResponse).not.toHaveProperty("error");
      const list = outIndex("skills/list");
      expect(list).toBeGreaterThan(set);
      expect(list).toBeLessThan(start);
      const listed = responseTo("skills/list") as {
        result?: { data?: Array<{ skills?: Array<{ name?: string; description?: string }> }> };
      };
      const skills = (listed.result?.data ?? []).flatMap((e) => e.skills ?? []);
      expect(skills).toContainEqual(
        expect.objectContaining({ name: CANARY, description: CANARY_DESCRIPTION }),
      );
      expect(responseTo("thread/start")).not.toHaveProperty("error");
    });

    it("leaves the account slot's CODEX_HOME and the repository untouched", () => {
      expect(meta.codexHomeUnchanged).toBe(true);
      expect(meta.repoUnchanged).toBe(true);
    });

    it("a second app-server process does not see the first one's roots (Pitfall 7)", () => {
      expect(meta.secondProcessSeesRoots).toBe(false);
      const second = allFrames.filter((f) => f.proc === 2);
      expect(second.some((f) => f.dir === "out" && f.msg.method === "skills/list")).toBe(true);
    });
  });
});
