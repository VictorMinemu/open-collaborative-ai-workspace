import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { zipBytes } from "../../apps/api/src/testing-xlsx.ts";

/** Deterministic PCM, so browsers without licensed decoders exercise the same native controls. */
export function chime() {
  const rate = 8000,
    seconds = 7;
  const bytes = Buffer.alloc(44 + seconds * rate * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < rate * seconds; i++) {
    const t = i / rate;
    bytes.writeInt16LE(
      Math.floor(Math.sin(t * Math.PI * 2 * 440) * Math.exp(-6 * (t % 1)) * 1200),
      44 + 2 * i,
    );
  }
  return { name: "Studio motif.wav", bytes, contentType: "audio/wav" };
}

/** Record a short original chart using the same Chromium codecs as the player. No system ffmpeg dependency. */
export async function chartVideo(page: Page) {
  const data = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 540;
    const stream = canvas.captureStream(12);
    const ctx = canvas.getContext("2d")!;
    const recording = new MediaRecorder(stream, {
      mimeType: "video/webm;codecs=vp8",
      videoBitsPerSecond: 350_000,
    });
    const parts: Blob[] = [];
    recording.ondataavailable = (event) => parts.push(event.data);
    const stopped = new Promise<void>((resolve) => {
      recording.onstop = () => resolve();
    });
    recording.start();
    for (let i = 0; i < 10; i++) {
      ctx.fillStyle = "#132D33";
      ctx.fillRect(0, 0, 960, 540);
      ctx.fillStyle = "#9AD9C5";
      ctx.font = "26px system-ui";
      ctx.fillText("Autofy Labs     /     Sales review", 54, 74);
      ctx.fillStyle = "#F7FFFA";
      ctx.font = "bold 46px system-ui";
      ctx.fillText("Orders by month", 54, 149);
      [101, 124, 111, 148, 136, 154, 178, 174, 194, 208, 222, 231].forEach((height, index) => {
        const h = height * (0.75 + 0.025 * i);
        ctx.fillStyle = index === 11 ? "#F1BA76" : "#70CDC0";
        ctx.fillRect(58 + index * 71, 419 - h, 52, h);
      });
      ctx.fillStyle = "#EAF4F4";
      ctx.font = "22px system-ui";
      ctx.fillText("Jan", 56, 460);
      ctx.fillText("Dec", 838, 460);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    recording.stop();
    await stopped;
    for (const track of stream.getTracks()) track.stop();
    return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
  });
  return { name: "Sales review.webm", bytes: Buffer.from(data), contentType: "video/webm" };
}

/** A new document per run also exercises the uncached 202 path on the second Playwright project. */
export function documentFile(name: string) {
  const bytes = zipBytes([
    {
      name: "[Content_Types].xml",
      data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    },
    {
      name: "_rels/.rels",
      data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: "word/document.xml",
      data:
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Sales review ' +
        randomUUID() +
        "</w:t></w:r></w:p></w:body></w:document>",
    },
  ]);
  return {
    name,
    bytes: Buffer.from(bytes),
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
}
