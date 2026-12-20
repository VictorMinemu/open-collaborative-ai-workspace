// Local, read-only inventory. Every mobile journey uses an authenticated
// 390 x 844 context at scale 2 and every desktop context is 1440 x 900.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { backgroundScreenshots } from "../e2e/support/background-screens.ts";

const MAX_BYTES = 12 * 1024 * 1024;
export const reviewNames = backgroundScreenshots;

function valid(ok) {
  if (!ok) throw new Error("Invalid background screenshot");
}
function paeth(left, up, shared) {
  const p = left + up - shared;
  const a = Math.abs(p - left),
    b = Math.abs(p - up),
    c = Math.abs(p - shared);
  if (a <= b && a <= c) return left;
  return b <= c ? up : shared;
}

/** Verify the chunk structure, CRCs and inflated geometry before comparing
 * RGB pixels. Different metadata or compression cannot produce two themes. */
export function checkPng(bytes, size) {
  const [width, height] = size === 390 ? [780, 1688] : [1440, 900];
  valid(
    (size === 390 || size === 1440) &&
      Buffer.isBuffer(bytes) &&
      bytes.length >= 1000 &&
      bytes.length <= MAX_BYTES,
  );
  valid(bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a");
  let position = 8,
    channels = 0,
    ended = false;
  const parts = [];
  while (position < bytes.length) {
    valid(position + 12 <= bytes.length && !ended);
    const length = bytes.readUInt32BE(position);
    const from = position + 8;
    const to = from + length;
    valid(to + 4 <= bytes.length);
    const type = bytes.toString("ascii", position + 4, from);
    valid(crc32(bytes.subarray(position + 4, to)) === bytes.readUInt32BE(to));
    if (type === "IHDR") {
      valid(position === 8 && length === 13);
      valid(bytes.readUInt32BE(from) === width && bytes.readUInt32BE(from + 4) === height);
      const color = bytes[from + 9];
      valid(bytes[from + 8] === 8 && (color === 2 || color === 6) && bytes.readUIntBE(from + 10, 3) === 0);
      channels = color === 2 ? 3 : 4;
    } else {
      valid(channels > 0);
      if (type === "IDAT") parts.push(bytes.subarray(from, to));
      else if (type === "IEND") {
        valid(length === 0 && parts.length > 0);
        ended = true;
      } else valid(/^[a-z][a-zA-Z]{3}$/.test(type));
    }
    position = to + 4;
  }
  valid(ended);
  const stride = 1 + width * channels;
  const expected = height * stride;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: expected });
  valid(raw.length === expected);
  const rgb = Buffer.alloc(width * height * 3);
  let offset = 0;
  for (let row = 0; row < height; row++) {
    const start = row * stride;
    const filter = raw[start];
    valid(filter <= 4);
    for (let col = 0; col < stride - 1; col++) {
      const at = start + 1 + col;
      const left = col >= channels ? raw[at - channels] : 0;
      const up = row ? raw[at - stride] : 0;
      const shared = row && col >= channels ? raw[at - stride - channels] : 0;
      if (filter === 1) raw[at] += left;
      else if (filter === 2) raw[at] += up;
      else if (filter === 3) raw[at] += Math.floor((left + up) / 2);
      else if (filter === 4) raw[at] += paeth(left, up, shared);
      if (col % channels === 3) valid(raw[at] === 255);
      else rgb[offset++] = raw[at];
    }
  }
  valid(rgb.some((value, i) => value !== rgb[i % 3]));
  return createHash("sha256").update(rgb).digest("hex");
}
export function checkVariants(files, read) {
  const found = files.filter((name) => name.startsWith("0732-"));
  const expected = reviewNames();
  if (found.length !== expected.length || expected.some((name) => !found.includes(name)))
    throw new Error("Missing, extra or duplicate review filename");
  const digests = new Map();
  for (const name of expected) {
    const width = name.includes("-390") ? 390 : 1440;
    const checksum = read(name, width);
    if (digests.has(checksum)) throw new Error(`Same image for ${digests.get(checksum)} and ${name}`);
    digests.set(checksum, name);
  }
  return [...digests].map(([checksum, name]) => ({ name, checksum }));
}

if (import.meta.main) {
  const dir = process.env.OCW_E2E_SCREENSHOT_DIR;
  if (!dir || !lstatSync(dir).isDirectory()) throw new Error("Select a local review directory");
  const records = checkVariants(readdirSync(dir), (name, width) => {
    const file = join(dir, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(`Invalid file for ${name}`);
    try {
      return checkPng(readFileSync(file), width);
    } catch {
      throw new Error(`Invalid image for ${name}`);
    }
  });
  for (const { name, checksum } of records) console.log(`${checksum}  ${name}`);
  console.log(`Checked ${records.length} distinct screenshots`);
}
