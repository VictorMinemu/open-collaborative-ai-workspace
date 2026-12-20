import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { privatePrompt, syntheticAnswer } from "./chmu-probes.ts";

const probes = ["quote", "earlier", "prompt", "answer", "speech", "event", "meeting", "notice"];
const unsafe = () => {
  throw new Error("Unsafe or incomplete evidence set");
};
const leak = () => {
  throw new Error("Private marker present in retained evidence");
};
const credential =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:Bearer|Basic)\s+[a-zA-Z0-9._~+/=-]{10,}|(?:set-cookie|authorization|x-api-key|cookie)\s*:|\b(?:ocwdt_|ocw\.session_token=)[a-zA-Z0-9_-]{8,}|\beyJ[a-zA-Z0-9_-]{8,}\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)/iu;

function detector(markers) {
  const tags = Object.values(markers);
  if (
    tags.length !== probes.length ||
    new Set(tags).size !== probes.length ||
    probes.some((name) => typeof markers[name] !== "string" || !/^[0-9a-f]{32}$/u.test(markers[name]))
  )
    unsafe();
  // Browser and API controls send the UUID form to the synthetic engine.
  // Check those exact wrapped bytes and the full reply as well as each tag.
  const id = privatePrompt(markers.prompt);
  const needles = [
    ...tags,
    id,
    "[[private:" + id + "]]",
    "[[private:" + id + "]] [[http:500]]",
    syntheticAnswer(markers.prompt),
  ];
  const patterns = needles.flatMap((tag) => [
    Buffer.from(tag),
    Buffer.from(tag, "utf16le"),
    Buffer.from(Buffer.from(tag).toString("base64").replace(/=+$/u, "")),
    Buffer.from(createHash("sha256").update(tag).digest("hex")),
    createHash("sha256").update(tag).digest(),
  ]);
  const exposed = (bytes) =>
    patterns.some((pattern) => bytes.includes(pattern)) || credential.test(bytes.toString("latin1"));
  // Positive controls in memory, never appended to the files being reviewed.
  for (const tag of needles) if (!exposed(Buffer.from("probe=" + tag))) unsafe();
  return exposed;
}

function directory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) unsafe();
}
function readOne(path) {
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 16 * 1024 * 1024) unsafe();
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const after = fstatSync(file);
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || !after.isFile())
      unsafe();
    const bytes = readFileSync(file);
    if (bytes.length !== before.size) unsafe();
    return bytes;
  } finally {
    closeSync(file);
  }
}
export function checkEvidencePng(bytes) {
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) unsafe();
  let offset = 8,
    header = false,
    image = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const chunk = bytes.toString("latin1", offset + 4, offset + 8);
    if (
      offset + 12 + size > bytes.length ||
      crc32(bytes.subarray(offset + 4, offset + 8 + size)) !== bytes.readUInt32BE(offset + 8 + size) ||
      !["IHDR", "IDAT", "PLTE", "tRNS", "sRGB", "pHYs", "IEND", "gAMA", "cHRM"].includes(chunk)
    )
      unsafe();
    if (!header && chunk !== "IHDR") unsafe();
    if (chunk === "IHDR") {
      if (header || size !== 13) unsafe();
      header = true;
    }
    if (chunk === "IDAT") image = true;
    offset += size + 12;
    if (chunk === "IEND" && size === 0 && image && offset === bytes.length) return;
  }
  unsafe();
}

/** Only two explicit children of the execution-owned private directory are
 * readable. A hidden entry, unknown format or file link fails the whole scan.
 * PNG checks do not replace reviewing the visible pixels. */
export function scanEvidence({ root, markers, diagnostics, images }) {
  try {
    if (
      !isAbsolute(root) ||
      root !== resolve(root) ||
      diagnostics !== join(root, "restricted") ||
      images !== join(root, "reviewed")
    )
      unsafe();
    directory(root);
    directory(diagnostics);
    directory(images);
    if ((lstatSync(root).mode & 0o077) !== 0 || realpathSync(images) === realpathSync(diagnostics)) unsafe();
    const exposed = detector(markers);
    let count = 0,
      total = 0,
      pictures = 0;
    function scan(dir, reviewed, depth = 0) {
      if (depth > 3) unsafe();
      for (const name of readdirSync(dir)) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/u.test(name)) unsafe();
        if (exposed(Buffer.from(name))) leak();
        const path = join(dir, name);
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) unsafe();
        if (stat.isDirectory()) {
          if (reviewed && (depth !== 0 || !/^[QIEMCUAV]$/u.test(name))) unsafe();
          scan(path, reviewed, depth + 1);
          continue;
        }
        count++;
        total += stat.size;
        if (count > 8192 || total > 1024 * 1024 * 1024) unsafe();
        if (reviewed ? depth !== 1 || !name.endsWith(".png") : !/[.](?:log|json|jsonl|txt)$/u.test(name))
          unsafe();
        const bytes = readOne(path);
        if (exposed(bytes)) leak();
        if (reviewed) {
          checkEvidencePng(bytes);
          pictures++;
        } else if (bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes)) unsafe();
      }
    }
    scan(diagnostics, false);
    scan(images, true);
    if (!pictures || pictures === count) unsafe();
    return { files: count, images: pictures, probes: probes.length, controls: probes.length };
  } catch (error) {
    if (error?.message === "Private marker present in retained evidence") leak();
    unsafe();
  }
}
