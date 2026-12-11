import { describe, expect, it } from "vitest";
import {
  decodeFileRoute,
  encodeFileRoute,
  FILE_ROOT_KEYS,
  type FileLocator,
  fileInPath,
  filesPath,
  isValidFileRef,
  locatorKey,
  REF_MAX_CHARS,
} from "./file-refs";

/**
 * 07.25-11 Task 2 (D-01, D-24; UI-SPEC § Routes, R1; T-0725-11-T): every file has one URL made of ids and root-relative
 * paths only, and every ref read back from a URL or storage is validated (the server stays the authority on reads).
 */

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ID = "01a11635-d6e7-7c87-9f17-0000000000f1";
const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000a1";

describe("isValidFileRef", () => {
  it("a sandbox path with .. or a leading / is refused", () => {
    expect(isValidFileRef("sandbox", "../etc/passwd")).toBe(false);
    expect(isValidFileRef("sandbox", "reports/../../etc")).toBe(false);
    expect(isValidFileRef("sandbox", "/workspace/a")).toBe(false);
    expect(isValidFileRef("sandbox", "a//b")).toBe(false);
    expect(isValidFileRef("sandbox", "a\\b")).toBe(false);
    expect(isValidFileRef("sandbox", "./a")).toBe(false);
    expect(isValidFileRef("sandbox", "")).toBe(false);
    expect(isValidFileRef("sandbox", "/")).toBe(false);
    expect(isValidFileRef("sandbox", "a".repeat(REF_MAX_CHARS + 1))).toBe(false);
    expect(isValidFileRef("sandbox", "a".repeat(REF_MAX_CHARS))).toBe(true);
    expect(isValidFileRef("sandbox", "reports/q3.md")).toBe(true);
    expect(isValidFileRef("sandbox", "reports/")).toBe(true);
    expect(isValidFileRef("sandbox", "reports//")).toBe(false);
  });

  it("memory refs are <scopeId>/<path> with memory's own path rules", () => {
    expect(isValidFileRef("memory", `${SCOPE}/notes/a.md`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/MEMORY.md`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/notes/`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/`)).toBe(true);
    expect(isValidFileRef("memory", `${SCOPE}/notes/a.txt`)).toBe(false);
    expect(isValidFileRef("memory", `${SCOPE}/../a.md`)).toBe(false);
    expect(isValidFileRef("memory", `${SCOPE}`)).toBe(false);
    expect(isValidFileRef("memory", "not-a-uuid/a.md")).toBe(false);
    expect(isValidFileRef("memory", `/${SCOPE}/a.md`)).toBe(false);
    expect(isValidFileRef("memory", `${SCOPE}/a%20b.md`)).toBe(false);
  });

  it("attachment refs are ids; saved refs are ids or /-ended folders", () => {
    expect(isValidFileRef("attachment", ID)).toBe(true);
    expect(isValidFileRef("attachment", "x")).toBe(false);
    expect(isValidFileRef("attachment", `${ID}/`)).toBe(false);
    expect(isValidFileRef("saved", ID)).toBe(true);
    expect(isValidFileRef("saved", "contracts/2026/")).toBe(true);
    expect(isValidFileRef("saved", "contracts/2026")).toBe(false);
    expect(isValidFileRef("saved", "contracts/../")).toBe(false);
    expect(isValidFileRef("saved", "./")).toBe(false);
    expect(isValidFileRef("saved", "/a/")).toBe(false);
    expect(isValidFileRef("saved", "a\\b/")).toBe(false);
    expect(isValidFileRef("saved", "a\u0007/")).toBe(false);
    expect(isValidFileRef("saved", "/")).toBe(false);
  });

  it("refuses unknown roots and non-strings", () => {
    expect(isValidFileRef("secrets", ID)).toBe(false);
    expect(isValidFileRef("sandbox", 42)).toBe(false);
    expect(isValidFileRef("sandbox", null)).toBe(false);
    expect(FILE_ROOT_KEYS).toEqual(["memory", "sandbox", "attachment", "saved"]);
  });
});

describe("encodeFileRoute / decodeFileRoute", () => {
  const roundTrip = (locator: FileLocator, folder: boolean) => {
    const route = encodeFileRoute(locator);
    expect(decodeFileRoute(BOT, route.root, route.ref)).toEqual({ root: locator.root, locator, folder });
  };

  it("uploads/<id>, saved/<id> and saved/<folder…>/ round-trip", () => {
    expect(encodeFileRoute({ root: "attachment", agentId: BOT, ref: ID })).toEqual({
      root: "uploads",
      ref: [ID],
    });
    expect(decodeFileRoute(BOT, "uploads", [ID])).toEqual({
      root: "attachment",
      locator: { root: "attachment", agentId: BOT, ref: ID },
      folder: false,
    });
    roundTrip({ root: "attachment", agentId: BOT, ref: ID }, false);
    roundTrip({ root: "saved", agentId: BOT, ref: ID }, false);
    expect(encodeFileRoute({ root: "saved", agentId: BOT, ref: "contracts/2026/" })).toEqual({
      root: "saved",
      ref: ["contracts", "2026", ""],
    });
    roundTrip({ root: "saved", agentId: BOT, ref: "contracts/2026/" }, true);
    roundTrip({ root: "memory", agentId: BOT, ref: `${SCOPE}/notes/a.md` }, false);
    roundTrip({ root: "memory", agentId: BOT, ref: `${SCOPE}/notes/` }, true);
    roundTrip({ root: "sandbox", agentId: BOT, ref: "reports/q3 final.md" }, false);
    roundTrip({ root: "sandbox", agentId: BOT, ref: "reports/" }, true);
  });

  it("builds the Files paths, each segment encoded", () => {
    expect(filesPath(BOT)).toBe(`/agent/${BOT}/files`);
    expect(filesPath(BOT, "attachment")).toBe(`/agent/${BOT}/files/uploads`);
    expect(filesPath(BOT, "attachment", ID)).toBe(`/agent/${BOT}/files/uploads/${ID}`);
    expect(filesPath(BOT, "saved", ID)).toBe(`/agent/${BOT}/files/saved/${ID}`);
    expect(filesPath(BOT, "saved", "contracts/2026/")).toBe(`/agent/${BOT}/files/saved/contracts/2026/`);
    expect(filesPath(BOT, "sandbox", "reports/q3 final.md")).toBe(
      `/agent/${BOT}/files/sandbox/reports/q3%20final.md`,
    );
    expect(filesPath(BOT, "sandbox", "a#b?c.md")).toBe(`/agent/${BOT}/files/sandbox/a%23b%3Fc.md`);
    expect(filesPath(BOT, "memory", `${SCOPE}/notes/a.md`)).toBe(
      `/agent/${BOT}/files/memory/${SCOPE}/notes/a.md`,
    );
  });

  it("an unknown root is null", () => {
    expect(decodeFileRoute(BOT, "secrets", [])).toBeNull();
    expect(decodeFileRoute(BOT, "attachment", [ID])).toBeNull();
    expect(decodeFileRoute(BOT, "memory", ["not-a-uuid", "a.md"])).toBeNull();
    expect(decodeFileRoute(BOT, "memory", [SCOPE, "notes", "a.txt"])).toBeNull();
    expect(decodeFileRoute(BOT, "uploads", ["x"])).toBeNull();
    expect(decodeFileRoute(BOT, "uploads", [ID, "extra"])).toBeNull();
    expect(decodeFileRoute(BOT, "sandbox", ["..", "etc"])).toBeNull();
    expect(decodeFileRoute(BOT, "saved", ["contracts", "2026"])).toBeNull();
    expect(decodeFileRoute(BOT, null, ["x"])).toBeNull();
    expect(decodeFileRoute("not-a-bot", "uploads", [ID])).toBeNull();
  });

  it("the Files home and a bare root name no file", () => {
    expect(decodeFileRoute(BOT, null, [])).toEqual({ root: null, locator: null, folder: null });
    expect(decodeFileRoute(BOT, "uploads", [])).toEqual({ root: "attachment", locator: null, folder: null });
    expect(decodeFileRoute(BOT, "sandbox", [])).toEqual({ root: "sandbox", locator: null, folder: null });
  });
});

describe("locatorKey and fileInPath", () => {
  const a: FileLocator = { root: "sandbox", agentId: BOT, ref: "reports/q3.md" };

  it("is equal for equal locators and differs per root, agent and ref", () => {
    expect(locatorKey(a)).toBe(locatorKey({ ...a }));
    expect(locatorKey(a)).toBe(locatorKey({ ...a, agentId: BOT.toUpperCase() }));
    expect(locatorKey(a)).not.toBe(locatorKey({ ...a, ref: "reports/q4.md" }));
    expect(locatorKey(a)).not.toBe(locatorKey({ ...a, agentId: ID }));
    expect(locatorKey(a)).not.toBe(locatorKey({ ...a, agentId: null }));
    expect(locatorKey({ root: "saved", agentId: BOT, ref: ID })).not.toBe(
      locatorKey({ root: "attachment", agentId: BOT, ref: ID }),
    );
    expect(locatorKey({ root: "saved", agentId: BOT, ref: ID })).toBe(
      locatorKey({ root: "saved", agentId: BOT, ref: ID.toUpperCase() }),
    );
  });

  it("fileInPath reads the Files URL of a file, and nothing else", () => {
    expect(fileInPath(`/agent/${BOT}/files/sandbox/reports/q3.md`)).toEqual(a);
    expect(fileInPath(`/agent/${BOT}/files/sandbox/reports/q3%20final.md`)).toEqual({
      ...a,
      ref: "reports/q3 final.md",
    });
    expect(fileInPath(`/agent/${BOT}/files/uploads/${ID}`)).toEqual({
      root: "attachment",
      agentId: BOT,
      ref: ID,
    });
    expect(fileInPath(`/agent/${BOT}/files/saved/contracts/`)).toEqual({
      root: "saved",
      agentId: BOT,
      ref: "contracts/",
    });
    expect(fileInPath(`/agent/${BOT}/files`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/sandbox`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/c/${ID}`)).toBeNull();
    expect(fileInPath(`/chat/dm/${ID}`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/sandbox/%E0%A4%A`)).toBeNull();
    expect(fileInPath(`/agent/${BOT}/files/sandbox/..%2Fetc`)).toBeNull();
  });
});
