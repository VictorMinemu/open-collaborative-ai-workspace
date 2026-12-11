import { createHash } from "node:crypto";

/**
 * 07.25-19 (D-17): the PDF journeys' fixtures, written byte by byte without a package (like `png()` in ./files.ts) and
 * deterministic: a 12-page report with exactly 14 matches of "total", an RC4 (R2) password-protected PDF, a damaged
 * PDF and one whose `/OpenAction` runs JavaScript toward the fake server's beacon. Each returns a `Buffer`;
 * pdf-fixtures.test.ts opens them with the pdf.js apps/web pins.
 */

/** The beacon name `openActionJsPdf` aims at (`/__beacon/pdf-js` on the fake server). */
export const PDF_JS_BEACON = "pdf-js";

/** A numbered object's body: a plain object (`<< … >>`, `[…]`, …) or a stream (its dictionary's inner keys). */
type PdfObject = string | { dict: string; stream: Buffer };

interface BuildOptions {
  /** Trailer `/Encrypt` object number and `/ID` pair. */
  encrypt?: { ref: number; id: Buffer; cipher: (objectNumber: number, bytes: Buffer) => Buffer };
}

/**
 * Objects are numbered from 1 in array order (object 1 is the catalog). Writes the header, a binary comment line,
 * each object at a recorded offset, a classic xref table of 20-byte entries, the trailer, `startxref` and `%%EOF`.
 */
function buildPdf(objects: PdfObject[], options: BuildOptions = {}): Buffer {
  const parts: Buffer[] = [];
  let length = 0;
  const push = (chunk: Buffer | string) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
    parts.push(bytes);
    length += bytes.length;
  };
  push("%PDF-1.7\n");
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    const number = index + 1;
    offsets.push(length);
    if (typeof object === "string") {
      push(`${number} 0 obj\n${object}\nendobj\n`);
      return;
    }
    const data = options.encrypt ? options.encrypt.cipher(number, object.stream) : object.stream;
    push(`${number} 0 obj\n<< ${object.dict ? `${object.dict} ` : ""}/Length ${data.length} >>\nstream\n`);
    push(data);
    push("\nendstream\nendobj\n");
  });
  const xref = length;
  const size = objects.length + 1;
  push(`xref\n0 ${size}\n0000000000 65535 f \n`);
  for (const offset of offsets) push(`${String(offset).padStart(10, "0")} 00000 n \n`);
  const encrypt = options.encrypt
    ? ` /Encrypt ${options.encrypt.ref} 0 R /ID [<${options.encrypt.id.toString("hex")}> <${options.encrypt.id.toString("hex")}>]`
    : "";
  push(`trailer\n<< /Size ${size} /Root 1 0 R${encrypt} >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

/** A PDF literal string: backslashes and parentheses escaped. */
const literal = (text: string) => `(${text.replace(/[\\()]/gu, (c) => `\\${c}`)})`;

/** A content stream of text lines in Helvetica: `[size, y, text]`. */
const textStream = (lines: Array<[number, number, string]>) =>
  Buffer.from(
    lines.map(([size, y, text]) => `BT /F1 ${size} Tf 72 ${y} Td ${literal(text)} Tj ET`).join("\n"),
    "latin1",
  );

const HELVETICA = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

/**
 * A catalog (1), a page tree (2), the font (3), then each page and its content stream; `extra` objects follow and the
 * catalog takes `catalogExtra` keys.
 */
function pagesPdf(
  pages: Buffer[],
  {
    catalogExtra = "",
    extra = [],
    options,
  }: { catalogExtra?: string; extra?: PdfObject[]; options?: BuildOptions } = {},
): Buffer {
  const pageRef = (i: number) => 4 + i * 2;
  const objects: PdfObject[] = [
    `<< /Type /Catalog /Pages 2 0 R${catalogExtra ? ` ${catalogExtra}` : ""} >>`,
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageRef(i)} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    HELVETICA,
  ];
  pages.forEach((content, i) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageRef(i) + 1} 0 R >>`,
      { dict: "", stream: content },
    );
  });
  return buildPdf([...objects, ...extra], options);
}

/**
 * Twelve pages, "Quarterly report" on page 1, "Page {n} of 12" on each; pages 1-10 say "The total for section {n}."
 * and pages 11-12 each say "The total is final." and "Grand total checked." (14 matches of "total" in all).
 */
export function twelvePagePdf(): Buffer {
  const pages = Array.from({ length: 12 }, (_, i) => {
    const n = i + 1;
    const lines: Array<[number, number, string]> = [];
    if (n === 1) lines.push([24, 720, "Quarterly report"]);
    lines.push([12, 690, `Page ${n} of 12`]);
    if (n <= 10) lines.push([12, 660, `The total for section ${n}.`]);
    else lines.push([12, 660, "The total is final."], [12, 640, "Grand total checked."]);
    return textStream(lines);
  });
  return pagesPdf(pages);
}

// ISO 32000-1 § 7.6.3.3, the standard security handler (revision 2, 40-bit RC4).
const PASSWORD_PAD = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");
const md5 = (...chunks: Buffer[]) => createHash("md5").update(Buffer.concat(chunks)).digest();
const padPassword = (password: string) =>
  Buffer.concat([Buffer.from(password, "latin1"), PASSWORD_PAD]).subarray(0, 32);

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256).map((_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + (s[i] as number) + (key[i % key.length] as number)) & 255;
    [s[i], s[j]] = [s[j] as number, s[i] as number];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + (s[i] as number)) & 255;
    [s[i], s[j]] = [s[j] as number, s[i] as number];
    out[n] = (data[n] as number) ^ (s[((s[i] as number) + (s[j] as number)) & 255] as number);
  }
  return out;
}

/**
 * One page ("Confidential plan" and a line) encrypted with RC4 40-bit (`/V 1 /R 2`): user password = `password`,
 * owner password = `${password}-owner`, P = -4.
 */
export function passwordPdf(password: string): Buffer {
  const P = -4;
  const id = md5(Buffer.from("ocw-07.25-password-fixture", "latin1"));
  // Algorithm 3: O = RC4(md5(padded owner)[0..5], padded user).
  const owner = rc4(md5(padPassword(`${password}-owner`)).subarray(0, 5), padPassword(password));
  // Algorithm 2: the file key = md5(padded user ‖ O ‖ P (int32 LE) ‖ ID[0])[0..5].
  const p = Buffer.alloc(4);
  p.writeInt32LE(P);
  const fileKey = md5(padPassword(password), owner, p, id).subarray(0, 5);
  // Algorithm 4: U = RC4(file key, padding).
  const user = rc4(fileKey, PASSWORD_PAD);
  const objectKey = (objectNumber: number) => {
    const suffix = Buffer.from([
      objectNumber & 255,
      (objectNumber >> 8) & 255,
      (objectNumber >> 16) & 255,
      0,
      0,
    ]);
    return md5(fileKey, suffix).subarray(0, 10);
  };
  const page = textStream([
    [24, 720, "Confidential plan"],
    [12, 690, "Launch the orchard project in spring."],
  ]);
  // Objects 1-5 are the catalog, pages, font, page and content; the encryption dictionary is object 6.
  const encryptRef = 6;
  return pagesPdf([page], {
    extra: [
      `<< /Filter /Standard /V 1 /R 2 /O <${owner.toString("hex")}> /U <${user.toString("hex")}> /P ${P} >>`,
    ],
    options: {
      encrypt: { ref: encryptRef, id, cipher: (number, bytes) => rc4(objectKey(number), bytes) },
    },
  });
}

/**
 * A header, a binary comment and 2 KiB of seeded xorshift bytes with no `obj`, `xref` or `trailer` in them, then
 * `%%EOF`: nothing a reader can rebuild a document from.
 */
export function brokenPdf(): Buffer {
  let state = 0x2545f491;
  const body = Buffer.alloc(2048);
  for (let i = 0; i < body.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    body[i] = state & 255;
  }
  // Break every forbidden word (and every word that contains one, such as `startxref`) by flipping its first byte.
  for (let found = true; found; ) {
    found = false;
    const text = body.toString("latin1");
    for (const word of ["obj", "xref", "trailer"]) {
      for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
        body[at] = 0x20;
        found = true;
      }
    }
  }
  return Buffer.concat([
    Buffer.from("%PDF-1.7\n", "latin1"),
    Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]),
    body,
    Buffer.from("\n%%EOF\n", "latin1"),
  ]);
}

/**
 * One page ("Scripting test") whose catalog `/OpenAction` (and `/Names /JavaScript`) runs JavaScript calling
 * `app.launchURL` and `this.submitForm` on `${beaconBase}/__beacon/pdf-js`. A viewer with scripting off makes zero
 * beacon hits.
 */
export function openActionJsPdf(beaconBase = process.env.OCW_E2E_FAKE_URL ?? "http://127.0.0.1:9"): Buffer {
  const target = `${beaconBase}/__beacon/${PDF_JS_BEACON}`;
  const js = `app.launchURL("${target}", true); this.submitForm("${target}");`;
  // Objects 1-5 are the catalog, pages, font, page and content; the action is 6, its name tree 7.
  return pagesPdf([textStream([[24, 720, "Scripting test"]])], {
    catalogExtra: "/OpenAction 6 0 R /Names << /JavaScript 7 0 R >>",
    extra: [
      `<< /Type /Action /S /JavaScript /JS ${literal(js)} >>`,
      `<< /Names [${literal("ocw-open")} 6 0 R] >>`,
    ],
  });
}
