import { expect, it } from "vitest";
import { folderPathRefusal, folderTextAllowed, folderTreeAllowed } from "./folder-policy";

it("recognizes one portable spelling and refuses every unsafe segment", () => {
  expect(folderPathRefusal("docs/café.txt")).toBeNull();
  for (const name of [
    "..",
    "a/../b",
    "/tmp/x",
    "C:/file",
    "\\\\host\\name",
    "file.txt:ads",
    "dir/COM¹.txt",
    "con .log",
    "a/.env/b",
    "a/.git/b",
    "a/.ssh/key",
    "CLAUDE.md",
    "a/.ocw/state",
    "a/AGENTS.md",
    "a/.codex/file",
    "n\u200bote",
    "x.",
    "e\u0301.txt",
    "dir//file",
    "a/".repeat(32) + "x",
    "á".repeat(256),
  ])
    expect(folderPathRefusal(name), name).not.toBeNull();
  expect(folderTreeAllowed(["a/x", "a/y"])).toBe(true);
  for (const tree of [
    ["a", "a/b"],
    ["a/b", "a"],
    ["x/A", "x/a"],
    ["Docs/a", "docs/b"],
    ["a", "a"],
  ])
    expect(folderTreeAllowed(tree)).toBe(false);
});
it("requires exact safe UTF-8 and counts bytes before disclosure", () => {
  expect(folderTextAllowed("café", 5)).toBe(true);
  expect(folderTextAllowed("café", 4)).toBe(false);
  for (const text of [
    "a\0b",
    "\ud800",
    "path=/Users/synthetic/private",
    "/var/tmp/data",
    "C:\\temp\\item",
    "\\\\server\\files",
    "-----BEGIN PRIVATE KEY-----",
    "Bearer " + "a".repeat(60),
  ])
    expect(folderTextAllowed(text, 1024)).toBe(false);
});

it("distinguishes a closing tag from local paths within markup", () => {
  expect(folderTextAllowed("Saved <b>text</b>")).toBe(true);
  for (const s of [
    "<b>/opt/work</b>",
    "<code>/tmp/example</code>",
    'href="/path/to/file"',
    "</Users/other/file>",
    "<b>file:///absolute</b>",
    "</b>/home/example",
    "Bearer syntheticTestStringTooLong",
  ])
    expect(folderTextAllowed(s)).toBe(false);
});
