import { expect, it, vi } from "vitest";
import { api } from "./api";
import { canRestoreSnapshot, fetchSnapshotFile, restoreRequest, snapshotPath } from "./snapshot-queries";

const id = "01a11635-d6e7-7c87-9f17-0000000000f1";
const url = `/api/v1/agents/${id}/sandbox/turns`;
const hash = "a".repeat(64);
it("uses only the person's turn and path and decodes earlier bytes", async () => {
  expect(snapshotPath(id, undefined, "notes/a ?#.md")).toBe(url + "?path=notes%2Fa%20%3F%23.md");
  const get = vi.spyOn(api, "get").mockResolvedValueOnce({ data: "Zm9v" });
  try {
    const file = await fetchSnapshotFile(id, id, "dir/a");
    expect(get).toHaveBeenCalledWith(
      url + "/" + id + "/file?path=dir%2Fa",
      expect.objectContaining({ schema: expect.any(Object) }),
    );
    expect(new TextDecoder().decode(file)).toBe("foo");
  } finally {
    get.mockRestore();
  }
});
it("only restores bytes that were shown and binds every path to the confirmed hash", () => {
  const change = { kind: "modified", path: "r", sha256: hash, hasCopy: true } as const;
  expect(canRestoreSnapshot(change)).toBe(true);
  expect(canRestoreSnapshot({ ...change, hasCopy: false })).toBe(false);
  expect(canRestoreSnapshot({ ...change, kind: "added", hasCopy: false })).toBe(true);
  expect(canRestoreSnapshot({ ...change, kind: "added", hasCopy: false, sha256: null })).toBe(false);
  expect(restoreRequest([change, { kind: "deleted", hasCopy: true, path: "d", sha256: null }])).toEqual({
    paths: ["r", "d"],
    ifSha: { r: hash, d: null },
  });
  expect(() =>
    restoreRequest(Array.from({ length: 51 }, (_, i) => ({ ...change, path: String(i) }))),
  ).toThrow();
});
