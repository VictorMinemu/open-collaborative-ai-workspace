// A single text-only job. The parent supplies the fixed, reviewed PDFKit ESM entry and its
// read-only dependency closure. Stdin contains just five display fields per message.
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { checkedFonts } from "./export-fonts.mjs";

const START = process.cpuUsage();
const MiB = 1024 * 1024;
const reject = () => {
  throw new Error("Network disabled");
};
Socket.prototype.connect = reject;
globalThis.fetch = reject;
syncBuiltinESMExports();

function validLimit(n, max) {
  return Number.isSafeInteger(n) && n >= 1 && n <= max;
}
async function envelope() {
  let length = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 50 * MiB) throw new Error("limit");
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (
    Object.keys(input).sort().join(",") !== "bytes,lines,pages" ||
    !validLimit(input.bytes, 32 * MiB) ||
    !validLimit(input.pages, 500) ||
    !Array.isArray(input.lines) ||
    input.lines.length > 5000
  )
    throw new Error("limit");
  let text = 0;
  for (const row of input.lines) {
    if (!Array.isArray(row) || row.length !== 5) throw new Error("invalid");
    for (const [i, value] of row.entries()) {
      if (value === null && (i === 1 || i === 2)) continue;
      if (typeof value !== "string" || value.length > 200000) throw new Error("invalid");
      text += Buffer.byteLength(value);
    }
    if (text > 8 * MiB) throw new Error("limit");
  }
  return input;
}
const isArabic = /\p{Script=Arabic}/u;
const isRtl = /[\p{Script=Arabic}\p{Script=Hebrew}]/u;
const word = /\p{Letter}/u;

// A missing glyph is an explicit code point, never an invisible gap or an unlabelled tofu box.
// Bound each shaping call independently, even for long URLs and pathological unbroken text.
function runs(line, fontMaps) {
  const out = [];
  for (const character of line.replaceAll("\t", "    ")) {
    const cp = character.codePointAt(0);
    const arabic = isArabic.test(character);
    const index = arabic ? 1 : 0;
    const found = fontMaps[index].hasGlyphForCodePoint(cp);
    const font = found ? index : 0;
    const value = found ? character : `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`;
    const prev = out.at(-1);
    if (prev && prev.font === font && prev.text.length < 512) prev.text += value;
    else out.push({ font, text: value });
  }
  return out;
}

async function render() {
  const { lines, bytes, pages } = await envelope();
  let fonts;
  try {
    fonts = checkedFonts();
  } catch {
    return { error: "font" };
  }
  const { PDFDocument } = await import(process.argv[2]);
  const doc = new PDFDocument({
    autoFirstPage: false,
    margin: 48,
    size: "A4",
    font: fonts[0].font,
    fontLayoutCache: false,
    info: {
      Title: "Conversation",
      Creator: "Tandem",
      Producer: "Tandem",
      CreationDate: new Date(0),
      ModDate: new Date(0),
    },
  });
  const maps = fonts.map((f) => {
    doc.registerFont(f.family, f.font);
    doc.font(f.family);
    return doc._font.font;
  });
  let n = 0,
    length = 0;
  const chunks = [];
  doc.on("pageAdded", () => {
    if (++n > pages) throw new Error("limit");
  });
  doc.on("data", (chunk) => {
    length += chunk.length;
    if (length > bytes) doc.destroy(new Error("limit"));
    else chunks.push(chunk);
  });
  doc.addPage();
  const done = once(doc, "end");
  const left = 48,
    right = doc.page.width - 48;
  function write(line, size, color, x = left) {
    const rtl = isRtl.test(Array.from(line).find((c) => word.test(c)) ?? "");
    const parts = runs(line, maps);
    if (!parts.length) {
      doc.y += size + 5;
      return;
    }
    doc.fillColor(color).fontSize(size);
    for (const [i, p] of parts.entries()) {
      doc.font(fonts[p.font].family);
      doc.text(p.text, i ? undefined : x, undefined, {
        width: right - x,
        continued: i !== parts.length - 1,
        align: rtl ? "right" : "left",
        lineGap: 2,
      });
    }
  }
  write("Conversation", 21, "#1d2939");
  doc.moveDown(0.8);
  for (const [heading, reply, quote, body, files] of lines) {
    const now = process.cpuUsage(START);
    if (now.user + now.system > 29000000) throw new Error("timeout");
    if (doc.y > doc.page.height - 112) doc.addPage();
    write(heading, 11, "#234759");
    if (reply) write(reply, 10, "#586471");
    if (quote) write(quote, 10, "#586471", left + 10);
    for (const line of body.split("\n")) write(line, 11, "#18242e");
    if (files) for (const line of files.split("\n")) write(line, 10, "#47586a");
    doc.moveDown(0.9);
  }
  doc.end();
  await done;
  return { data: Buffer.concat(chunks).toString("base64") };
}
try {
  process.stdout.write(JSON.stringify(await render()));
} catch (error) {
  if (!["limit", "timeout"].includes(error.message)) process.exitCode = 1;
  else process.stdout.write(JSON.stringify({ error: error.message }));
}
