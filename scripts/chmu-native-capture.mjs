// Inspect only bounded, non-interlaced, 8-bit RGB(A) device captures.
// A valid image still needs manual privacy and accessibility review.
import assert from "node:assert/strict";
import { crc32, inflateSync } from "node:zlib";

const metadata = new Set(["bKGD", "cHRM", "cICP", "gAMA", "iCCP", "pHYs", "sBIT", "sRGB", "tIME"]);
function decode(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length >= 1024 && bytes.length <= 16 * 1024 * 1024);
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  let width, height, channels;
  const parts = [];
  for (let offset = 8; offset < bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    assert.ok(end + 4 <= bytes.length);
    const name = bytes.toString("latin1", offset + 4, offset + 8);
    assert.equal(crc32(bytes.subarray(offset + 4, end)), bytes.readUInt32BE(end));
    const data = bytes.subarray(offset + 8, end);
    if (offset === 8) {
      assert.equal(name, "IHDR");
      assert.equal(size, 13);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.ok(width >= 640 && width <= 2048 && height > width && height <= 4096);
      assert.ok(data[8] === 8 && (data[9] === 2 || data[9] === 6) && data.subarray(10).every((x) => x === 0));
      channels = data[9] === 6 ? 4 : 3;
    } else if (name === "IDAT") {
      assert.ok(parts.length < 8192);
      parts.push(data);
    } else if (name === "IEND") {
      assert.equal(size, 0);
      assert.ok(end + 4 === bytes.length && parts.length > 0);
      const compressed = Buffer.concat(parts);
      const length = height * (1 + width * channels);
      const { buffer, engine } = inflateSync(compressed, { maxOutputLength: length, info: true });
      assert.equal(engine.bytesWritten, compressed.length);
      assert.equal(buffer.length, length);
      return { width, height, channels, buffer };
    } else {
      assert.ok(metadata.has(name));
    }
    offset = end + 4;
  }
  throw Error("Incomplete device capture");
}
function paeth(a, b, c) {
  const pa = Math.abs(b - c),
    pb = Math.abs(a - c),
    pc = Math.abs(a + b - 2 * c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
export function screenProof(bytes, platform) {
  assert.ok(platform === "ios" || platform === "android");
  const { width, height, channels, buffer } = decode(bytes);
  const stride = 1 + width * channels;
  let first,
    changed = false;
  for (let row = 0; row < buffer.length; row += stride) {
    const filter = buffer[row];
    assert.ok(filter <= 4);
    for (let x = 1; x < stride; x++) {
      const i = row + x;
      const left = x > channels ? buffer[i - channels] : 0;
      const above = row ? buffer[i - stride] : 0;
      if (filter === 1) buffer[i] += left;
      if (filter === 2) buffer[i] += above;
      if (filter === 3) buffer[i] += (left + above) >> 1;
      if (filter === 4)
        buffer[i] += paeth(left, above, row && x > channels ? buffer[i - stride - channels] : 0);
      if (x % channels !== 0 || (channels === 4 && buffer[i] !== 255)) continue;
      const rgb = buffer.readUIntBE(i + 1 - channels, 3);
      first ??= rgb;
      changed ||= first !== rgb;
    }
  }
  assert.ok(changed, "No visible screen content");
  return { width, height };
}
