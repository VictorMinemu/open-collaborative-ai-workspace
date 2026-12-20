import { randomUUID } from "node:crypto";
import { ConversationExport } from "@ocw/contracts";
import { expect, it } from "vitest";
import { portableText, renderMarkdown, safeFileLabel } from "./export-markdown";

const request = { format: "markdown", destination: "download" };
it("rejects an ambiguous destination, path, hidden data or forged identity", () => {
  expect(ConversationExport.parse(request)).toEqual(request);
  for (const extra of [
    { format: "html" },
    { destination: "shared" },
    { ownerUserId: randomUUID() },
    { includeDeleted: true },
    { name: "copy.md" },
    { ids: [] },
  ])
    expect(ConversationExport.safeParse({ ...request, ...extra }).success).toBe(false);
  const save = { format: "pdf", destination: "saved", requestId: randomUUID(), name: "Meeting.pdf" };
  expect(ConversationExport.safeParse(save).success).toBe(true);
  for (const change of [
    { name: "../bad.pdf" },
    { name: "bad.exe" },
    { name: "bad.md" },
    { requestId: "x" },
    { fromAttachmentId: randomUUID() },
  ])
    expect(ConversationExport.safeParse({ ...save, ...change }).success).toBe(false);
});
it("leaves no hidden destinations, tracking pixels, HTML, link secrets or host paths", () => {
  const text = portableText(
    "![agenda](https://third.example/a.png) [label](https://secret.example/name) <!-- secret --> <img src='https://third.example/x'> [view][a]\n[a]: https://third.example/y\nhttps://files.example/a?X-Amz-Signature=hidden",
  );
  for (const secret of ["third.example", "secret.example", "hidden", "img src", "<!--"])
    expect(text).not.toContain(secret);
  expect(text).toContain("agenda");
  expect(text).toContain("label");
  expect(safeFileLabel("C:\\tmp\\path\\notes\u202e.pdf")).toBe("notes.pdf");
  expect(safeFileLabel("../a\nb.txt")).toBe("ab.txt");
});
it("preserves current prose, edited state, Unicode and code boundaries without internal ids", () => {
  const body = portableText("¡Hola! مرحبا 🌱\n\n```ts\nconst a = 2 < 3 ? 'x' : 'y';\n```");
  const rows = [
    {
      author: "Alex",
      at: "2026-12-13T20:00:00.000Z",
      edited: true,
      body,
      reply: null,
      quote: null,
      files: ["notes.pdf"],
    },
    {
      author: "Jamie",
      at: "2026-12-13T20:00:01.000Z",
      edited: false,
      body: "Received.",
      reply: 1,
      quote: "Original message unavailable",
      files: [],
    },
  ];
  const first = renderMarkdown(rows);
  expect(first.equals(renderMarkdown(rows))).toBe(true);
  const out = first.toString();
  for (const s of [
    "Alex",
    "Jamie",
    "Edited",
    "20:00:00",
    "UTC",
    "¡Hola!",
    "مرحبا",
    "🌱",
    "const a = 2 < 3",
    "notes.pdf",
    "Reply to #1",
    "Original message unavailable",
  ])
    expect(out).toContain(s);
});
