// ADR-0107: the host-side rules for the absolute root and vault the helper pins,
// checked for Windows on every OS (the helper repeats them natively).
import { describe, expect, it } from "vitest";
import { folderHostPathRefusal, hostMode, ownerOnly, samePhysical } from "./native.js";

describe("Windows root paths", () => {
  it.each([
    "C:\\Users\\ana\\Data",
    "d:\\datasets\\2026 survey",
    "C:\\Users\\ana\\Documents\\Año fiscal",
    "C:\\Users\\ana\\.ocw\\folders\\vault",
    "C:\\Users\\ana\\con-files",
    "C:\\Users\\ana\\console",
  ])("accepts the drive-letter path %s", (path) => {
    expect(folderHostPathRefusal(path, "win32")).toBeNull();
  });

  it.each([
    ["UNC share", "\\\\server\\share\\data"],
    ["device namespace", "\\\\.\\C:\\data"],
    ["verbatim prefix", "\\\\?\\C:\\data"],
    ["relative", "Users\\ana"],
    ["drive relative", "C:Users\\ana"],
    ["drive root", "C:\\"],
    ["forward slash", "C:/Users/ana"],
    ["mixed separators", "C:\\Users/ana"],
    ["empty component", "C:\\Users\\\\ana"],
    ["dot", "C:\\Users\\.\\ana"],
    ["dot dot", "C:\\Users\\..\\Administrator"],
    ["alternate stream", "C:\\Users\\ana\\data:hidden"],
    ["stream type", "C:\\Users\\ana\\data::$INDEX_ALLOCATION"],
    ["device name", "C:\\Users\\ana\\CON"],
    ["device name with extension", "C:\\Users\\ana\\nul.txt"],
    ["device name with spaces", "C:\\Users\\ana\\aux .log"],
    ["serial device", "C:\\Users\\ana\\COM1"],
    ["superscript device", "C:\\Users\\ana\\LPT¹"],
    ["console device", "C:\\Users\\ana\\CONOUT$"],
    ["trailing dot", "C:\\Users\\ana\\data."],
    ["trailing space", "C:\\Users\\ana\\data "],
    ["wildcard", "C:\\Users\\ana\\d*ta"],
    ["control character", "C:\\Users\\ana\\da\u0001ta"],
    ["overlong component", `C:\\Users\\${"a".repeat(256)}`],
  ])("refuses a %s", (_, path) => {
    expect(folderHostPathRefusal(path, "win32")).toBe("invalid");
  });

  it("keeps POSIX roots absolute", () => {
    expect(folderHostPathRefusal("/Users/ana/data", "darwin")).toBeNull();
    expect(folderHostPathRefusal("/", "linux")).toBe("invalid");
    expect(folderHostPathRefusal("relative", "linux")).toBe("invalid");
    expect(folderHostPathRefusal("C:\\Users\\ana", "darwin")).toBe("invalid");
  });
});

describe("Windows host metadata", () => {
  it("stores only the writable bit", () => {
    expect(hostMode(0o600, "win32")).toBe(0o600);
    expect(hostMode(0o644, "win32")).toBe(0o600);
    expect(hostMode(0o755, "win32")).toBe(0o600);
    expect(hostMode(0o444, "win32")).toBe(0o400);
    expect(hostMode(0o644, "linux")).toBe(0o644);
  });

  it("leaves owner privacy to the profile ACL and the helper on Windows only", () => {
    const shared = { mode: 0o40755, uid: 0 };
    expect(ownerOnly(shared, "win32")).toBe(true);
    expect(ownerOnly(shared, "linux")).toBe(false);
    expect(ownerOnly({ mode: 0o40700, uid: process.getuid?.() ?? -1 }, "darwin")).toBe(
      process.platform !== "win32",
    );
  });

  it("compares Windows physical paths without case only", () => {
    expect(samePhysical("C:\\Users\\Ana\\Data", "c:\\users\\ana\\data", "win32")).toBe(true);
    expect(samePhysical("C:\\Users\\Ana\\Other", "C:\\Users\\Ana\\Data", "win32")).toBe(false);
    expect(samePhysical("/Users/Ana", "/users/ana", "darwin")).toBe(false);
  });
});
