import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promptFilePath, WORK_PROMPT_UPLOADS_DIR } from "@ocw/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { secretDenyReason } from "./tool-policy.js";

describe("Work Zone prompt uploads in shell commands (ADR-0045)", () => {
  const home = mkdtempSync(join(tmpdir(), "ocw-upload-policy-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "project");
  const doc = promptFilePath("Draft 1.docx");
  const pdf = promptFilePath("spec.pdf");
  for (const root of [home, cwd]) {
    mkdirSync(join(root, WORK_PROMPT_UPLOADS_DIR), { recursive: true });
    for (const file of [doc, pdf, promptFilePath("device-token")]) writeFileSync(join(root, file), "");
  }
  const check = (command: string, root = cwd) => secretDenyReason("Bash", { command }, root, home);

  it.each([
    `unzip -p "${doc}" word/document.xml`,
    `python -c "from docx import Document; Document('${doc}')"`,
    `ls -l .ocw/uploads/`,
    `pdftotext ./${pdf} -`,
    `file "${join(cwd, doc)}" ${pdf}`,
  ])("leaves a local attachment to normal approval: %s", async (command) => {
    expect(await check(command)).toBeNull();
  });

  it.each([
    "cat .ocw/device-token",
    "cat .ocw/uploads/device-token",
    "cat .ocw/uploads/../device-token",
    "cat .ocw/uploads-other/spec.pdf",
    `cat ~/${pdf}`,
    `cat $HOME/${pdf}`,
    `cat ../${pdf}`,
    `cat "${join(home, pdf)}"`,
    `cat ${pdf} ~/.ocw/device-token`,
    `cat ${pdf} .env`,
    `cd .. && cat ${pdf}`,
    `cat ${pdf} && printenv`,
  ])("keeps refusing protected or ambiguous paths: %s", async (command) => {
    expect(await check(command)).not.toBeNull();
  });

  it("does not treat the device's own state or a symlink as a project upload", async () => {
    expect(await check(`cat ${pdf}`, home)).not.toBeNull();
    const link = promptFilePath("link.pdf");
    symlinkSync(join(home, pdf), join(cwd, link));
    expect(await check(`cat ${link}`)).not.toBeNull();
  });
});
