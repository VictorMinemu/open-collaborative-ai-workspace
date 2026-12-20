import { MessageCopy } from "@ocw/contracts";
import { api } from "@/lib/api";

export function plainMessage(markdown: string) {
  const code: string[] = [];
  const source = markdown
    .replaceAll("\u0000", "")
    .replace(
      /^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*$|(`+)([^\n]+?)\3/gm,
      (_match, _fence, block, _ticks, inline) => `\u0000${code.push(block ?? inline) - 1}\u0000`,
    );
  return source
    .replace(/^ {0,3}(?:#{1,6}|>|[-+*])\s/gm, "")
    .replace(/(\*\*|~~|__)([^\n]+?)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}])([*_])([^\n]+?)\1(?![\p{L}\p{N}])/gu, "$2")
    .split("\u0000")
    .map((part, index) => (index % 2 === 0 ? part : (code[Number(part)] ?? "")))
    .join("");
}

type Format = "text" | "markdown";
export async function copyMessage(
  format: Format,
  read: () => Promise<MessageCopy>,
  clipboard: Pick<Clipboard, "writeText"> & Partial<Pick<Clipboard, "write">>,
) {
  const content = read().then(({ markdown }) => (format === "markdown" ? markdown : plainMessage(markdown)));
  if (typeof ClipboardItem !== "undefined" && clipboard?.write) {
    const blob = content.then((text) => new Blob([text], { type: "text/plain" }));
    // Some browsers reject the write before ever resolving its item.
    void blob.catch(() => {});
    await clipboard.write([new ClipboardItem({ "text/plain": blob })]);
  } else {
    const text = await content;
    await clipboard.writeText(text);
  }
}
export function copyCurrentMessage(id: string, format: Format) {
  return copyMessage(
    format,
    () => api.get(`/api/v1/messages/${id}/copy-message`, { schema: MessageCopy }),
    navigator.clipboard,
  );
}
