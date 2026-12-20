import { PERSONAL_EXPORT_LIMITS as limits } from "@ocw/contracts";
import { expect, it } from "vitest";
import { inspectExportEntry, privateTextIssue } from "./inspection";

const signal = new AbortController().signal;
const split = (body: Buffer, at: number, name = "Daily.md", type = "text/markdown") => ({
  name,
  type,
  bytes: body.length,
  async *open() {
    yield body.subarray(0, at);
    yield body.subarray(at);
  },
});

it("inspects the complete stream at every split without rewriting legitimate Unicode", async () => {
  for (const body of [
    "# Meeting notes\nRésumé for Monday — no changes. ✓",
    "token count for the training notes: twelve.",
    "Monday’s draft",
  ]) {
    const bytes = Buffer.from(body);
    for (let i = 0; i <= bytes.length; i++) {
      const result = await inspectExportEntry(split(bytes, i), signal);
      expect(result).toMatchObject({ eligible: true, extension: "md" });
    }
  }
});
it("returns a reason only and detects sensitive input independently of chunk boundaries", async () => {
  const secret = `sk-${"a9".repeat(30)}`;
  for (const hidden of [
    secret,
    "https://local.invalid/file?X-Amz-Signature=not-a-real-signature",
    "/Users/sample/Documents/notes",
    String.raw`C:\Users\sample\work`,
    "file:///home/sample/meeting",
    "https://example.invalid/?token=NONE",
    "secret://org/test",
    "PROFILE.md",
    `px1.${"A".repeat(43)}`,
    `Bearer ${"z".repeat(32)}`,
    "8b6ad955-650d-47ad-a050-1298ab444d2d",
  ]) {
    const bytes = Buffer.from(`Résumé ✓\n${hidden}\nEnd.`);
    for (let i = 0; i < bytes.length; i++) {
      const result = await inspectExportEntry(split(bytes, i), signal);
      expect(result).toEqual({ eligible: false, reason: "sensitive" });
      expect(JSON.stringify(result).includes(hidden)).toBe(false);
    }
  }
  expect(privateTextIssue("a".repeat(8193))).toBe("sensitive");
  expect((await inspectExportEntry(split(Buffer.from("safe"), 1, `${secret}.md`), signal)).eligible).toBe(
    false,
  );
});
it("rejects malformed, hidden, active and mislabelled bytes, including structured-field encodings", async () => {
  for (const bytes of [
    Buffer.from([0x41, 0xff, 0xc3]),
    Buffer.from("PK\u0003\u0004archive"),
    Buffer.from("safe\0hidden"),
    Buffer.from("%PDF-1.7"),
    Buffer.from("<svg onload='run()'/>"),
    Buffer.from("ok\u202e.txt"),
  ])
    expect((await inspectExportEntry(split(bytes, 1), signal)).eligible).toBe(false);
  for (const [name, type, body] of [
    ["report.md", "application/pdf", "plain"],
    ["picture.png", "text/plain", "plain"],
    ["active.html", "application/octet-stream", "plain"],
    ["account.json", "application/json", String.raw`{"note":"\u002fUsers\u002fx\u002fhidden"}`],
    ["account.json", "application/json", "not valid JSON"],
    ["data.csv", "text/csv", "name,=RUN()"],
  ] as const)
    expect((await inspectExportEntry(split(Buffer.from(body), 1, name, type), signal)).eligible).toBe(false);
});
it("does not hide a short read, a storage error or cancellation under an exclusion", async () => {
  const entry = split(Buffer.from("ok"), 1);
  await expect(inspectExportEntry({ ...entry, bytes: 3 }, signal)).rejects.toThrow();
  await expect(inspectExportEntry({ ...entry, bytes: 1 }, signal)).rejects.toThrow();
  await expect(inspectExportEntry({ ...entry, bytes: limits.itemBytes + 1 }, signal)).rejects.toBeInstanceOf(
    RangeError,
  );
  await expect(
    inspectExportEntry(
      {
        ...entry,
        async *open() {
          yield Buffer.from("o");
          throw new Error("Read unavailable");
        },
      },
      signal,
    ),
  ).rejects.toThrow();
  await expect(inspectExportEntry(entry, AbortSignal.abort())).rejects.toThrow();
});
