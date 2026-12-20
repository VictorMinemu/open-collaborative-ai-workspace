import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { screenProof } from "./chmu-native-run.mjs";

function chunk(name, bytes) {
  const packet = Buffer.alloc(bytes.length + 12);
  packet.writeUInt32BE(bytes.length);
  packet.write(name, 4, "ascii");
  bytes.copy(packet, 8);
  packet.writeUInt32BE(crc32(packet.subarray(4, -4)), packet.length - 4);
  return packet;
}

function sample({
  height = 896,
  filter = 0,
  empty = false,
  clear = false,
  extra = false,
  interlace = false,
} = {}) {
  const width = 640;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[12] = Number(interlace);
  const stride = 1 + 4 * width;
  const pixels = Buffer.alloc(stride * 896);
  for (let row = 0; row < 896; row++) {
    const start = row * stride;
    pixels[start] = filter;
    for (let col = 0; col < width; col++) {
      const pixel = start + 1 + col * 4;
      if (!empty) pixels[pixel] = (col + row) % 256;
      if (!clear) pixels[pixel + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
    Buffer.alloc(Number(extra)),
  ]);
}
test("captures need complete, bounded, visible pixels with valid PNG checksums", () => {
  const good = sample();
  assert.deepEqual(screenProof(good, "android"), { width: 640, height: 896 });
  const damaged = Buffer.from(good);
  damaged[40] ^= 1;
  for (const bytes of [
    sample({ empty: true }),
    sample({ clear: true }),
    sample({ extra: true }),
    sample({ filter: 5 }),
    sample({ interlace: true }),
    sample({ height: 800 }),
    sample({ height: 980 }),
    damaged,
    good.subarray(0, -1),
  ]) {
    assert.throws(() => screenProof(bytes, "ios"));
  }
});

test("an allowed device capture needs the original authorized challenge and the digest of its bytes", async () => {
  const { createHash } = await import("node:crypto");
  const { challenge, measuredCapture } = await import("./chmu-native-observe.mjs");
  const binding = {
    platform: "ios",
    scenario: "startup",
    run: "a".repeat(32),
    revision: "b".repeat(64),
    build: "c".repeat(64),
  };
  const request = challenge(binding, 1),
    image = sample();
  const proof = {
    ...request,
    action: "signed-out",
    sha256: createHash("sha256").update(image).digest("hex"),
  };
  const row = measuredCapture(request, proof, image);
  assert.equal(row.file, "A/ios-signed-out.png");
  assert.equal(row.sha256, proof.sha256);
  assert.ok(!("reviewed" in row));
  for (const patch of [
    { revision: binding.build },
    { screen: "unexpected" },
    { action: "inbox" },
    { sha256: binding.build },
    { nonce: "0".repeat(32) },
  ])
    assert.throws(() => measuredCapture(request, { ...proof, ...patch }, image));
  assert.throws(() => measuredCapture(challenge(binding, 2), proof, image));
  assert.throws(() => measuredCapture(request, proof, sample({ clear: true })));
});
