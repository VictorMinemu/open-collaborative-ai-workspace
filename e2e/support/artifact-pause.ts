import { lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertArtifactProof, readProofFile } from "./artifact-proof.ts";

// One worker and one private directory per run. Only an empty marker moves
// between these states. Neither the signed URL nor the bytes enter the controls.
const states = ["2", "1", "held", "resume", "done"] as const;
type State = (typeof states)[number];
type Hold = { held: () => Promise<void>; release: () => Promise<void> };

function marker(dir: string, state: State) {
  const path = join(dir, state);
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  if (readProofFile(path) !== "") throw new Error("Invalid read pause");
  return true;
}

async function waitForMarker(dir: string, state: State) {
  const until = performance.now() + 15_000;
  const inode = lstatSync(dir).ino;
  while (performance.now() < until && lstatSync(dir, { throwIfNoEntry: false })?.ino === inode) {
    if (marker(dir, state)) return;
    await delay(10);
  }
  throw new Error("Artifact read pause interrupted");
}

/** Called only by the isolated loopback edge on a successful candidate GET. */
export async function pauseCandidateRead(proof: string) {
  const dir = join(proof, "read-pause");
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (
    !st.isDirectory() ||
    realpathSync(dir) !== dir ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o777) !== 0o700
  )
    throw new Error("Invalid read pause directory");
  if (marker(dir, "2")) {
    renameSync(join(dir, "2"), join(dir, "1"));
  } else if (marker(dir, "1")) {
    renameSync(join(dir, "1"), join(dir, "held"));
    await waitForMarker(dir, "resume");
    renameSync(join(dir, "resume"), join(dir, "done"));
  }
}

/** Arm after publication and before the reader action. No public control route. */
export async function withArtifactReadHeld<T>(nth: 1 | 2, fn: (hold: Hold) => Promise<T>): Promise<T> {
  const { root } = assertArtifactProof("web");
  const dir = join(root, "proof", "read-pause");
  if (nth !== 1 && nth !== 2) throw new Error("Invalid artifact read number");
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeFileSync(join(dir, String(nth)), "", { mode: 0o600, flag: "wx" });
    const held = () => waitForMarker(dir, "held");
    const release = async () => {
      if (marker(dir, "done")) return;
      if (!marker(dir, "held")) throw new Error("No paused artifact read");
      renameSync(join(dir, "held"), join(dir, "resume"));
      await waitForMarker(dir, "done");
    };
    const result = await fn({ held, release });
    if (!marker(dir, "done")) throw new Error("Expected a paused and released artifact read");
    return result;
  } finally {
    // On test failure disarm the pending marker. A blocked response is
    // destroyed by the TLS fixture if this directory disappears.
    for (const state of states) rmSync(join(dir, state), { force: true });
    rmdirSync(dir);
  }
}
