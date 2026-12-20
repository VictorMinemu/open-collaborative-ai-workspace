import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const MANIFEST_SHA256 = "012e8cd6d2c5dd86fd0072518085e1c34b57ffb7eb2dd1cec29c8de421198867";
const FONT_DIR = new URL("../../../assets/export-fonts/", import.meta.url);
const fingerprint = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Both the Docker artifact gate and each isolated render check the exact bytes
// before parsing any font. The renderer has no font discovery or system fallback.
export function checkedFonts(read = (_kind, url) => readFileSync(url)) {
  const manifest = JSON.parse(read("manifest", new URL("manifest.json", FONT_DIR)).toString("utf8"));
  if (fingerprint(JSON.stringify(manifest)) !== MANIFEST_SHA256)
    throw new Error("PDF font manifest mismatch");
  return manifest.map((entry) => {
    const font = read("font", new URL(entry.file, FONT_DIR));
    const license = read("license", new URL(entry.license, FONT_DIR));
    if (fingerprint(font) !== entry.sha256 || fingerprint(license) !== entry.licenseSha256)
      throw new Error("Missing or changed PDF font or license");
    return { family: entry.family, font, license };
  });
}
