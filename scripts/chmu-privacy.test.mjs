import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";
import { scanEvidence } from "./chmu-privacy.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ocw-chmu-probes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const markers = Object.fromEntries(
    ["quote", "earlier", "prompt", "answer", "speech", "event", "meeting", "notice"].map((key) => [
      key,
      randomUUID().replaceAll("-", ""),
    ]),
  );
  const diagnostics = join(root, "restricted"),
    images = join(root, "reviewed");
  for (const dir of [diagnostics, images, join(images, "A")]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(diagnostics, "check.log"), "12 tests passed");
  // A transparent pixel supplied by the fixture. Pixel review is a separate human step.
  writeFileSync(
    join(images, "A", "safe.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  return { root, markers, diagnostics, images };
}
test("protected screenshots refuse embedded color profiles and malformed chunk metadata before review", async (t) => {
  const { readFileSync } = await import("node:fs");
  const { checkEvidencePng } = await import("./chmu-privacy.mjs");
  const f = fixture(t);
  const file = join(f.images, "A", "safe.png");
  const clean = readFileSync(file);
  const badCrc = Buffer.from(clean);
  badCrc[badCrc.length - 1] ^= 1;
  writeFileSync(file, badCrc);
  assert.throws(() => scanEvidence(f), /Unsafe or incomplete evidence set/);
  assert.doesNotThrow(() => checkEvidencePng(clean));
  for (const name of ["iCCP", "tEXt", "sRG\xc2"]) {
    const chunk = Buffer.alloc(13);
    chunk.writeUInt32BE(1);
    chunk.write(name, 4, "latin1");
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 9)), 9);
    const bytes = Buffer.concat([clean.subarray(0, 33), chunk, clean.subarray(33)]);
    writeFileSync(file, bytes);
    assert.throws(() => checkEvidencePng(bytes), /Unsafe or incomplete evidence set/);
    assert.throws(() => scanEvidence(f), /Unsafe or incomplete evidence set/);
  }
});

test("detects every injected probe without reporting its content, path or fingerprint", (t) => {
  const f = fixture(t);
  const report = scanEvidence(f);
  assert.deepEqual(report, { files: 2, images: 1, probes: 8, controls: 8 });
  for (const marker of Object.values(f.markers)) {
    for (const form of [
      marker,
      Buffer.from(marker).toString("base64"),
      createHash("sha256").update(marker).digest("hex"),
    ]) {
      writeFileSync(join(f.diagnostics, "check.log"), "x".repeat(65534) + form);
      assert.throws(
        () => scanEvidence(f),
        (error) => error.message === "Private marker present in retained evidence",
      );
    }
  }
});
test("refuses an unprobed, duplicate, unreadable or hidden surface", (t) => {
  const f = fixture(t);
  assert.throws(() => scanEvidence({ ...f, markers: {} }));
  assert.throws(() => scanEvidence({ ...f, markers: { ...f.markers, notice: f.markers.answer } }));
  assert.throws(() => scanEvidence({ ...f, images: f.diagnostics }));
  assert.throws(() => scanEvidence({ ...f, images: tmpdir() }));
  writeFileSync(join(f.diagnostics, ".hidden"), "artifact");
  assert.throws(() => scanEvidence(f));
});
test("refuses linked files, disguised captures, secrets and unsupported attachments", (t) => {
  for (const name of ["linked.log", "upload.har", "image.png", "check.log"]) {
    const f = fixture(t);
    if (name === "linked.log") symlinkSync(join(f.diagnostics, "check.log"), join(f.diagnostics, name));
    else if (name === "image.png") writeFileSync(join(f.images, "A", name), "fake");
    else writeFileSync(join(f.diagnostics, name), "-----BEGIN PRIVATE KEY-----");
    assert.throws(() => scanEvidence(f));
  }
});

import { spawnSync } from "node:child_process";

test("protected browser and Electron runners isolate and discard Playwright failure context", (t) => {
  const f = fixture(t);
  for (const config of ["./e2e/playwright.config.ts", "./apps/desktop/e2e/playwright.config.ts"]) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `
      import { realpathSync, statSync } from "node:fs";
      import { dirname, isAbsolute, relative, sep } from "node:path";
      const mod=await import(process.argv[1]);
      const c=mod.default.default??mod.default;
      const path=c.outputDir, parent=dirname(path);
      let isolated=false;
      if(isAbsolute(path)&&statSync(parent,{throwIfNoEntry:false})?.isDirectory()) {
        const rel=relative(realpathSync(process.env.TMPDIR),realpathSync(parent));
        isolated=!!rel&&!rel.startsWith(".."+sep)&&rel!==".."&&!isAbsolute(rel)&&(statSync(parent).mode&0o077)===0;
      }
      process.stdout.write(JSON.stringify({
        isolated, automaticContext:process.env.PLAYWRIGHT_NO_COPY_PROMPT==="1",
        noRetention:c.preserveOutput==="never", noRetry:(c.retries??0)===0,
        off:["trace","video","screenshot"].every(key=>c.use[key]==="off"),
        reporter:c.reporter.length===1&&c.reporter[0][0].endsWith("chmu-reporter.ts"),
      }));
    `,
        config,
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, TMPDIR: f.root, HOME: f.root, CI: "true", OCW_CHMU_EVIDENCE: "1" },
        timeout: 15000,
        maxBuffer: 8192,
      },
    );
    assert.equal(result.status, 0, "Unable to load the protected runner");
    assert.deepEqual(JSON.parse(result.stdout), {
      isolated: true,
      automaticContext: true,
      noRetention: true,
      noRetry: true,
      off: true,
      reporter: true,
    });
  }
});

test("the run binds eight compartmentalized fixture probes before starting and cannot accept substitutes", async (t) => {
  const f = fixture(t);
  const { readFileSync } = await import("node:fs");
  const { runProbes, privatePrompt, bindProbes } = await import("./chmu-probes.ts");
  const seed = randomUUID().replaceAll("-", "");
  const revision = createHash("sha256").update("source").digest("hex");
  const markers = runProbes(seed);
  assert.equal(new Set(Object.values(markers)).size, 8);
  assert.deepEqual(Object.keys(markers).sort(), Object.keys(f.markers).sort());
  assert.ok(Object.values(markers).every((mark) => /^[a-f0-9]{32}$/u.test(mark) && mark !== seed));
  assert.throws(() => runProbes("bad"));
  const id = privatePrompt(markers.prompt);
  assert.equal(id.replaceAll("-", ""), markers.prompt);
  const answer = createHash("sha256")
    .update("reply:" + id)
    .digest("hex");
  assert.equal(answer.startsWith(markers.answer), true);
  assert.throws(() => bindProbes(f.root, revision, markers, false));
  bindProbes(f.root, revision, markers, true);
  bindProbes(f.root, revision, runProbes(seed), false);
  const data = readFileSync(join(f.root, "probe-set.json"), "utf8");
  assert.equal(
    [seed, ...Object.values(markers)].some((mark) => data.includes(mark)),
    false,
  );
  assert.throws(() => bindProbes(f.root, revision, { ...markers, answer: f.markers.answer }, true));
  assert.throws(() => bindProbes(f.root, revision, runProbes(f.markers.quote), false));
  assert.throws(() => bindProbes(f.root, "0".repeat(64), markers, false));
});

test("a UUID prompt, its wrapped form and the actual synthetic answer are detected in retained text", (t) => {
  const f = fixture(t);
  const id = randomUUID();
  f.markers.prompt = id.replaceAll("-", "");
  const input = "[[private:" + id + "]]";
  const output =
    "response-" +
    createHash("sha256")
      .update("reply:" + id)
      .digest("hex");
  f.markers.answer = output.slice(9, 41);
  for (const value of [
    id,
    input,
    output,
    createHash("sha256").update(input).digest("hex"),
    createHash("sha256").update(output).digest("hex"),
  ]) {
    writeFileSync(join(f.diagnostics, "check.log"), value);
    assert.throws(
      () => scanEvidence(f),
      (error) => error.message === "Private marker present in retained evidence",
    );
  }
});
