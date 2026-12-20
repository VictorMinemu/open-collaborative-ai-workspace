// Shared by the HR and Files workbook subprocesses. Check the ZIP directory before decoding any worksheet.
for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;

const [excelUrl, limitsArg] = process.argv.slice(2);
const limits = JSON.parse(limitsArg);

process.stdout.on("error", () => process.exit(0));

function answer(message) {
  let json = JSON.stringify(message);
  if (Buffer.byteLength(json) > limits.answerBytes) json = JSON.stringify({ ok: false, error: "too_large" });
  process.stdout.write(json, () => process.exit(0));
}

/** A limit breached: the walk stops and the answer is this code. */
class Refused extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** The workbook from stdin into one fresh buffer, refused past maxBytes (the parent already checked the size). */
async function input() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > limits.maxBytes) throw new Refused("too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

const CFB = 0xd0cf11e0; // an OLE container: a password-protected workbook or a legacy .xls
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const MAX_ENTRIES = 10_000;

/**
 * The zip's central directory, read before anything is inflated: an OOXML workbook (`[Content_Types].xml` and
 * `xl/workbook.xml`), no encrypted entry, no zip64, and the entries' declared uncompressed sizes within
 * `limits.inflatedBytes` (a header that lies is still stopped by the parent's heap and memory bounds).
 */
function checkZip(data) {
  if (data.length >= 4 && data.readUInt32BE(0) === CFB) throw new Refused("not_xlsx");
  if (data.length < 22 || data.readUInt32LE(0) !== LOCAL) throw new Refused("not_xlsx");
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (data.readUInt32LE(i) === END) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Refused("not_xlsx");
  const count = data.readUInt16LE(end + 10);
  const offset = data.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Refused("not_xlsx");
  if (count > MAX_ENTRIES) throw new Refused("too_large");
  let at = offset;
  let declared = 0;
  let contentTypes = false;
  let workbook = false;
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== CENTRAL) throw new Refused("not_xlsx");
    const flags = data.readUInt16LE(at + 8);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    if (next > data.length) throw new Refused("not_xlsx");
    if (flags & 1) throw new Refused("not_xlsx");
    if (size === 0xffffffff) throw new Refused("too_large");
    declared += size;
    if (declared > limits.inflatedBytes) throw new Refused("too_large");
    const name = data.toString("utf8", at + 46, at + 46 + nameLength).replace(/^\//u, "");
    if (name === "[Content_Types].xml") contentTypes = true;
    if (name === "xl/workbook.xml") workbook = true;
    at = next;
  }
  if (!contentTypes || !workbook) throw new Refused("not_xlsx");
}

function refusal(err, fallback) {
  if (err instanceof Refused) return err.code;
  // An allocation the engine could not make (an array or string past its maximum): the workbook is too large.
  if (err && typeof err === "object" && err.name === "RangeError") return "too_large";
  return fallback;
}

export { answer, checkZip, excelUrl, input, limits, Refused, refusal };
