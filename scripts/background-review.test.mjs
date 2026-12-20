import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { checkPng, checkVariants, reviewNames } from "./background-review.mjs";

// Construct a packet in memory. Fixture bytes never go to the capture directory.
function chunk(type, body) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length);
  header.write(type, 4, 4, "ascii");
  const packet = Buffer.concat([header, body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(packet.subarray(4)));
  return Buffer.concat([packet, crc]);
}
function fixture(width, height, value) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const size = width * 3 + 1;
  const scanlines = Buffer.alloc(size * height, value);
  for (let r = 0; r < height; r++) scanlines[r * size] = 0;
  scanlines[7] = 0x22;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(scanlines)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
test("checks the physical image dimensions, PNG structure, compressed scanlines and checksums", () => {
  const png = fixture(780, 1688, 0xaa);
  assert.equal(checkPng(png, 390).length, 64);
  assert.throws(() => checkPng(png, 1440));
  assert.throws(() => checkPng(fixture(780, 1689, 0xaa), 390));
  const broken = Buffer.from(png);
  broken[60] ^= 1;
  for (const invalid of [broken, png.subarray(0, -12), Buffer.alloc(9000), Buffer.concat([png, png])])
    assert.throws(() => checkPng(invalid, 390));
});
test("requires one of each theme and width, rejecting the same pixels twice even in differently named files", () => {
  const files = reviewNames();
  assert.equal(files.length, 84);
  assert.equal(new Set(files).size, 84);
  assert.ok(files.includes("0732-mission-complete-1440-dark.png"));
  const digest = (name) => name;
  assert.throws(() => checkVariants(files.slice(1), digest));
  assert.throws(() => checkVariants([...files, files[0]], digest));
  assert.throws(() => checkVariants([...files, "0732-unknown-390.png"], digest));
  assert.throws(() => checkVariants(files, (name) => name.replace("-dark", "")));
  assert.equal(checkVariants(files, digest).length, 84);
});
