import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkedFonts } from "../apps/api/src/modules/chat/export-fonts.mjs";

export function verifyFonts(read = (_kind, url) => readFileSync(url)) {
  const renderer = new URL("../apps/api/node_modules/pdfkit/package.json", import.meta.url);
  const { name, version } = JSON.parse(read("pdfkit", renderer).toString("utf8"));
  if (name !== "pdfkit" || version !== "0.20.2") throw new Error("Unexpected PDFKit version");
  const dependency = JSON.parse(readFileSync(new URL("../apps/api/package.json", import.meta.url), "utf8"));
  if (dependency.dependencies.pdfkit !== version) throw new Error("Expected the reviewed PDFKit pin");
  return checkedFonts(read);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(
    "Verified PDFKit and bundled fonts",
    verifyFonts().map((f) => f.family),
  );
}
