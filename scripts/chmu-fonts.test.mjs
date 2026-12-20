import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verifyFonts } from "./chmu-fonts.mjs";

test("PDFKit and bundled Unicode fonts match the reviewed API artifact", () => {
  const files = verifyFonts();
  assert.deepEqual(
    files.map((f) => f.family),
    ["Liberation Sans", "Noto Naskh Arabic"],
  );
  for (const f of files) assert.ok(f.font.length > 100000 && f.license.length > 4000);
  assert.ok(
    readFileSync(new URL("../apps/api/Dockerfile", import.meta.url), "utf8").includes("chmu-fonts.mjs"),
  );
});
test("a missing license, mismatched bytes, unreviewed dependency or path is rejected before any release", () => {
  for (const disturbance of ["license", "font", "manifest", "pdfkit"]) {
    assert.throws(() =>
      verifyFonts((file, path) => {
        if (file === disturbance)
          return Buffer.from(file === "manifest" ? '{"files":["https://example.invalid/a.ttf"]}' : "changed");
        return readFileSync(path);
      }),
    );
  }
});
