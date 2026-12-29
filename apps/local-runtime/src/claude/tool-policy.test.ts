import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promptFilePath, WORK_PROMPT_UPLOADS_DIR } from "@ocw/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { readOnlyDenyReason, readOnlyDenyRules, secretDenyReason } from "./tool-policy.js";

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

describe("a session that only reads its project (ADR-0173)", () => {
  const home = mkdtempSync(join(tmpdir(), "ocw-read-only-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "project");
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(join(home, "project-two"));
  writeFileSync(join(cwd, "src", "a.ts"), "");
  writeFileSync(join(home, "outside.txt"), "");
  writeFileSync(join(home, "project-two", "b.ts"), "");
  symlinkSync(join(home, "outside.txt"), join(cwd, "link.txt"));
  symlinkSync(home, join(cwd, "up"));
  for (const name of [".env", ".env.staging", ".npmrc", ".mcp.json"]) writeFileSync(join(cwd, name), "");
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(cwd, ".git", "config"), "");
  symlinkSync(join(cwd, ".env.staging"), join(cwd, "notes.txt"));

  it.each([
    ["Read", { file_path: "src/a.ts" }],
    ["Read", { file_path: join(cwd, "src", "a.ts") }],
    ["Glob", { pattern: "**/*.{ts,tsx}" }],
    ["Glob", { pattern: "*.ts", path: "src" }],
    ["Grep", { pattern: "/api/v1|\\.\\./", glob: "*.ts" }],
    ["Grep", { pattern: "x", path: cwd }],
  ])("reads inside the project: %s %j", async (tool, input) => {
    expect(await readOnlyDenyReason(cwd, tool, input)).toBeNull();
  });

  it.each([
    "Bash",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "WebFetch",
    "WebSearch",
    "Agent",
    "Task",
    "Skill",
    "ExitPlanMode",
    "mcp__ocw_session__rename",
    "mcp__github__create_issue",
    "SomethingNew",
  ])("has no %s", async (tool) => {
    expect(await readOnlyDenyReason(cwd, tool, { command: "ls", file_path: "src/a.ts" })).toMatch(
      /only read/,
    );
  });

  it.each([
    ["Read", {}],
    ["Read", { file_path: "../outside.txt" }],
    ["Read", { file_path: join(home, "outside.txt") }],
    ["Read", { file_path: join(home, "project-two", "b.ts") }],
    ["Read", { file_path: "link.txt" }],
    ["Read", { file_path: "up/outside.txt" }],
    ["Read", { file_path: "~/.ssh/id_rsa" }],
    ["Read", { file_path: "src/missing.ts" }],
    ["Glob", { pattern: "../**" }],
    ["Glob", { pattern: "src/{a,../..}/*" }],
    ["Glob", { pattern: "/etc/*" }],
    ["Glob", { pattern: "~/*" }],
    ["Glob", { pattern: "C:\\Users\\*" }],
    ["Glob", { pattern: "*", path: "up" }],
    ["Grep", { pattern: "x", path: ".." }],
    ["Grep", { pattern: "x", glob: "../*" }],
  ])("stays inside the project: %s %j", async (tool, input) => {
    expect(await readOnlyDenyReason(cwd, tool, input)).not.toBeNull();
  });

  it.each([
    ["Read", { file_path: ".env" }],
    ["Read", { file_path: "notes.txt" }],
    ["Read", { file_path: ".npmrc" }],
    ["Read", { file_path: ".mcp.json" }],
    ["Read", { file_path: ".git/config" }],
    ["Grep", { pattern: "url", path: ".git" }],
    ["Grep", { pattern: "x", path: ".env.staging" }],
    ["Grep", { pattern: "x", glob: ".env.staging" }],
    ["Grep", { pattern: "x", glob: "**/.env*" }],
    ["Grep", { pattern: "x", glob: "{*.ts,.npmrc}" }],
    ["Grep", { pattern: "x", glob: "*.ts .npmrc" }],
    ["Grep", { pattern: "x", glob: "*.pem" }],
  ])("reads no secret of the project: %s %j", async (tool, input) => {
    expect(await readOnlyDenyReason(cwd, tool, input)).toMatch(/cannot read that part/);
  });

  it("keeps a search without a name away from every secret name", () => {
    const rules = readOnlyDenyRules();
    for (const name of [
      ".env",
      ".env.*",
      "*.pem",
      ".npmrc",
      ".netrc",
      "credentials.json",
      ".git/**",
      ".mcp.json",
    ])
      expect(rules).toContain(`Read(**/${name})`);
  });
});
