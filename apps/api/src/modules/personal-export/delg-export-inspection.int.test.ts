import { PersonalExportChoices } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { withExportOwner } from "../../testing-exports";
import { makeNote, replaceNote, sharingFixture } from "../../testing-sharing";
import { ownedSavedExport } from "../files";
import { inspectSource } from "./documents";

const get = sharingFixture();
it("reads complete originals from Garage outside the owner transaction and compares every byte", async () => {
  const f = get(),
    { storage } = f.stack.built;
  if (!storage) throw new Error("Storage unavailable");
  const content = "A private list of books. ".repeat(3000);
  const note = await makeNote(f.sam, "Books.txt", "", content);
  const source = await withExportOwner(f, (tx) => ownedSavedExport(tx, note.id));
  const location = source?.entries[0]?.location;
  if (!source || location?.kind !== "object") throw new Error("Missing original");
  const signal = AbortSignal.timeout(30000);
  expect(await inspectSource(storage, source, signal)).toEqual({
    eligible: true,
    bytes: Buffer.byteLength(content),
  });
  expect(await inspectSource(storage, { ...source, label: "/home/alice/notes.md" }, signal)).toEqual({
    eligible: false,
    reason: "sensitive",
  });
  await storage.put(location.key, Buffer.from(content.replace("books", "films")), "text/plain");
  await expect(inspectSource(storage, source, signal)).rejects.toThrow();
  await storage.remove([location.key]);
  await expect(inspectSource(storage, source, signal)).rejects.toThrow();
});

it("checks the full choices page after its last read, even when an earlier document was replaced", async () => {
  const f = get(),
    { storage } = f.stack.built;
  if (!storage) throw new Error("Storage unavailable");
  const first = await makeNote(f.alex, "Reading list.txt");
  const second = await makeNote(f.alex, "Other books.txt");
  const earlier = first.id < second.id ? first : second;
  const later = first.id < second.id ? second : first;
  const choices = () => f.alex.request("GET", "/api/v1/me/exports/choices?category=files");
  const read = storage.stream.bind(storage);
  const inspected = new Set<string>();
  let writing = false;
  const reads = vi.spyOn(storage, "stream").mockImplementation(async (...args) => {
    // An edit reads its own before-image. Count the two original inspections
    // without mistaking that independent write's read for a third choice.
    if (writing) return read(...args);
    inspected.add(args[0]);
    if (inspected.size === 2) {
      writing = true;
      try {
        const replacement = await replaceNote(
          f.alex,
          earlier.id,
          earlier.version,
          "Private location /home/alice/notes.md",
        );
        expect(replacement.version).toBe(earlier.version + 1);
      } finally {
        writing = false;
      }
    }
    return read(...args);
  });
  try {
    const stale = await choices();
    expect(inspected.size).toBe(2);
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).not.toContain(earlier.name);
  } finally {
    reads.mockRestore();
  }
  const retry = await choices();
  expect(retry.status).toBe(200);
  const current = PersonalExportChoices.parse(retry.body);
  expect(current.items.map((item) => item.id)).toEqual([later.id]);
  expect(current.nextCursor).toBeNull();
});
