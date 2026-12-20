import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type EditorQualifier, type EditorRegistration, editorFileUri } from "./session-editor.js";

type Editor = EditorRegistration["application"];

interface NativeEditorBridge {
  inspect(editor: Editor): Promise<string | null>;
  current(editor: Editor, identity: string): boolean;
  open(editor: Editor, identity: string, uri: string): Promise<boolean>;
}

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);

function exactDestination(editor: Editor, uri: string) {
  const prefix = `${editor}://file`;
  if (!uri.startsWith(`${prefix}/`) || uri.length > 8192) return false;
  const local = decodeURIComponent(uri.slice(prefix.length));
  return editorFileUri(editor, process.platform === "win32" ? local.slice(1) : local) === uri;
}

/** A native fingerprint stays local. SessionEditor compares its opaque symbol
 * across the two independent registration checks on either side of the claim. */
export function nativeEditorQualifier(
  editors: readonly Editor[],
  bridge: NativeEditorBridge,
): EditorQualifier {
  const known = new Map<Editor, { key: string; identity: symbol }>();
  return async (editor, signal) => {
    if (signal.aborted || !editors.includes(editor)) return null;
    try {
      const key = fingerprint.parse(await bridge.inspect(editor));
      if (signal.aborted) return null;
      const previous = known.get(editor);
      const registration = previous?.key === key ? previous : { key, identity: Symbol() };
      known.set(editor, registration);
      let used = false;
      const current = () => {
        if (signal.aborted || known.get(editor) !== registration) return false;
        try {
          if (bridge.current(editor, key) === true) return true;
        } catch {
          // Any uncertainty retires this identity for every outstanding selection.
        }
        known.delete(editor);
        return false;
      };
      if (!current()) return null;
      return {
        application: editor,
        scheme: editor,
        identity: registration.identity,
        current,
        async open(args) {
          if (used) return false;
          used = true;
          try {
            if (args.length !== 1 || !exactDestination(editor, args[0]) || !current()) return false;
            const accepted = await bridge.open(editor, key, args[0]);
            return accepted === true && !signal.aborted;
          } catch {
            return false;
          }
        },
      };
    } catch {
      if (!signal.aborted) known.delete(editor);
      return null;
    }
  };
}

declare const __OCW_EDITOR_BRIDGE__: unknown;
const artifact = z.strictObject({
  protocol: z.literal(1),
  platform: z.literal("darwin"),
  arch: z.enum(["arm64", "x64"]),
  editors: z
    .array(z.enum(["vscode", "cursor"]))
    .min(1)
    .max(2),
  bytes: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024),
  sha256: fingerprint,
});

/** Only the packaged desktop bundle can pin its signed companion. No service,
 * environment, command-line argument or renderer can supply these values. */
export function packagedEditorQualifier(): EditorQualifier | undefined {
  if (
    process.platform !== "darwin" ||
    typeof __OCW_EDITOR_BRIDGE__ === "undefined" ||
    !__OCW_EDITOR_BRIDGE__ ||
    !import.meta.url.endsWith("/ocw-runtime.mjs")
  )
    return;
  try {
    const metadata = artifact.parse(__OCW_EDITOR_BRIDGE__);
    if (metadata.arch !== process.arch || new Set(metadata.editors).size !== metadata.editors.length) return;
    const directory = dirname(fileURLToPath(import.meta.url));
    const path = join(directory, "ocw-editor.node");
    const parent = lstatSync(directory);
    const trusted = ({ uid, mode }: { uid: number; mode: number }) =>
      (uid === 0 || uid === process.getuid?.()) && !(mode & 0o022);
    if (!parent.isDirectory() || !trusted(parent) || realpathSync(path) !== path) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.size !== metadata.bytes || !trusted(file)) return;
      if (createHash("sha256").update(readFileSync(fd)).digest("hex") !== metadata.sha256) return;
      const unchanged = () => {
        const named = lstatSync(path);
        return (
          named.isFile() &&
          named.dev === file.dev &&
          named.ino === file.ino &&
          named.ctimeMs === file.ctimeMs &&
          named.size === file.size &&
          realpathSync(path) === path
        );
      };
      if (!unchanged()) return;
      const bridge = createRequire(import.meta.url)(path);
      if (
        !unchanged() ||
        bridge?.protocol !== 1 ||
        typeof bridge.inspect !== "function" ||
        typeof bridge.current !== "function" ||
        typeof bridge.open !== "function"
      )
        return;
      return nativeEditorQualifier(metadata.editors, bridge);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Native errors can contain absolute paths. The only public outcome is unavailable.
    return;
  }
}
