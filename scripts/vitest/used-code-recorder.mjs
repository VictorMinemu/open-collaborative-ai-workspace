// Vitest coverage provider that records which functions of this repository each API integration test runs
// (V8 precise coverage) and what it uses of the database (`used-database-recorder.mjs`), for `pnpm verify`
// (`used-code-store.mjs`). It reports no coverage.
//
// `OCW_VERIFY_USED_DIR` gets one JSON file per test file, one per shared fixture seed, and in `scripts/` each compiled
// module once. A fixture template is seeded by the first test that needs it and cloned by the others, so what the seed
// ran counts for all of them: `packages/db/src/testing.ts` reports both through `globalThis.__ocwUsedCode`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeUses } from "../used-database.mjs";
import { DatabaseRecorder } from "./used-database-recorder.mjs";

const OUT = process.env.OCW_VERIFY_USED_DIR;
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RECORDED = /^apps\/api\/.*\.int\.test\.ts$/;
const INITIALIZER = /^<(?:instance_members|static)_initializer>$/;

/** Written whole or not at all: other workers and `verify.mjs` read these files meanwhile. */
function write(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function relativePath(url) {
  let path;
  try {
    path = url.startsWith("file:") ? fileURLToPath(url) : url;
  } catch {
    return null;
  }
  path = path.split("?")[0];
  return path.startsWith(ROOT) && !path.includes("/node_modules/") ? path.slice(ROOT.length) : null;
}

class Recorder {
  #session = new Session();
  #modules = new Map();
  #fixtures = new Set();
  #database = new DatabaseRecorder(ROOT);
  /** What the seeds this test ran did, part of what it did itself. */
  #seeded = [];

  constructor() {
    mkdirSync(join(OUT, "scripts"), { recursive: true });
    this.#session.connect();
    this.#post("Profiler.enable");
    this.#post("Debugger.enable");
    this.#start();
  }

  /**
   * V8 reports a function once from here on, not at every `#take`. Counting its calls would keep it from optimizing any
   * code: twice the time in a test that computes a lot.
   */
  #start() {
    this.#post("Profiler.startPreciseCoverage", { callCount: false, detailed: false });
  }

  #post(method, params) {
    let result;
    let error;
    this.#session.post(method, params, (e, r) => {
      error = e;
      result = r;
    });
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  }

  /** The script as V8 ran it, stored once per file content (`length` guards against a different transform). */
  #script(file, scriptId, length) {
    const hash = createHash("sha256")
      .update(readFileSync(join(ROOT, file)))
      .digest("hex");
    const name = `${createHash("sha256").update(`${file}\0${hash}\0${length}`).digest("hex")}.js`;
    const path = join(OUT, "scripts", name);
    if (!existsSync(path)) write(path, this.#post("Debugger.getScriptSource", { scriptId }).scriptSource);
    return { hash, name };
  }

  /** Adds what ran for the first time since `#start` to `into`. */
  #take(into) {
    for (const { url, scriptId, functions } of this.#post("Profiler.takePreciseCoverage").result) {
      const file = relativePath(url);
      if (file === null || functions.length === 0) continue;
      let module = into.get(file);
      if (!module) {
        const known = into === this.#modules ? undefined : this.#modules.get(file);
        const length = Math.max(...functions.map((f) => f.ranges[0].endOffset));
        module = { ...(known ?? this.#script(file, scriptId, length)), ran: new Set() };
        into.set(file, module);
      }
      for (const f of functions) {
        const [range] = f.ranges;
        if (range.count > 0 && !INITIALIZER.test(f.functionName))
          module.ran.add(`${range.startOffset}:${range.endOffset}`);
      }
    }
  }

  #plain = (modules) =>
    [...modules].map(([file, { hash, name, ran }]) => ({ file, hash, script: name, ran: [...ran].sort() }));

  /** The test is done with its database at `url`, about to be dropped. */
  closing(url) {
    return this.#database.read(url);
  }

  /**
   * Runs the seed of a shared fixture in the database at `url`; what it runs is kept under the fixture's key, and counts
   * for this test too.
   */
  async seed(key, url, run) {
    this.#take(this.#modules);
    this.#post("Profiler.stopPreciseCoverage");
    this.#start(); // so that what ran before is reported again if the seed runs it too
    const meta = await run();
    await this.#database.read(url); // with what prepared that database just before
    const database = this.#database.take();
    this.#seeded.push(database);
    const ran = new Map();
    this.#take(ran);
    for (const [file, module] of ran) {
      const mine = this.#modules.get(file);
      if (mine) for (const range of module.ran) mine.ran.add(range);
      else this.#modules.set(file, { ...module, ran: new Set(module.ran) });
    }
    write(
      join(OUT, `fixture-${key}-${process.pid}.json`),
      JSON.stringify({ modules: this.#plain(ran), database }),
    );
    return meta;
  }

  cloned(key) {
    this.#fixtures.add(key);
  }

  finish() {
    this.#take(this.#modules);
    this.#post("Profiler.stopPreciseCoverage");
    this.#session.disconnect();
    this.#database.stop();
    const test = [...this.#modules.keys()].find((file) => RECORDED.test(file));
    if (!test) return;
    const name = createHash("sha256").update(test).digest("hex");
    const uses = [...this.#seeded, this.#database.take()];
    const record = {
      test,
      fixtures: [...this.#fixtures],
      modules: this.#plain(this.#modules),
      database: uses.includes(null) ? null : mergeUses(uses),
    };
    write(join(OUT, `test-${name}.json`), JSON.stringify(record));
  }
}

export default {
  startCoverage() {
    const files = globalThis.__vitest_worker__?.ctx?.files ?? [];
    const wanted = files.some((f) => RECORDED.test(relativePath(f.filepath ?? f) ?? ""));
    // One object per worker: Vitest loads this module twice, once natively and once through Vite.
    if (OUT && wanted) globalThis.__ocwUsedCode = new Recorder();
  },
  takeCoverage() {
    globalThis.__ocwUsedCode?.finish();
    globalThis.__ocwUsedCode = undefined;
  },
  stopCoverage() {},
  getProvider() {
    return {
      name: "used-code",
      initialize(ctx) {
        this.ctx = ctx;
      },
      resolveOptions() {
        return this.ctx.config.coverage;
      },
      clean() {},
      onAfterSuiteRun() {},
      generateCoverage: () => ({}),
      reportCoverage() {},
    };
  },
};
