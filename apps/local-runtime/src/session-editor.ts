import { createHash } from "node:crypto";
import {
  LOCAL_CONTROL_PENDING,
  LOCAL_CONTROL_PROOF_MS,
  LOCAL_CONTROL_RECENT_IDS,
  LocalSessionEditor,
  type LocalSessionEditorResult,
} from "@ocw/contracts";
import {
  type SessionEditorClaimFrame,
  SessionEditorReceiptFrame,
  type SessionFileSelection,
} from "@ocw/protocol";
import { resolveSessionPath } from "./session-files.js";
import type { SessionInventory } from "./session-inventory.js";

type Editor = LocalSessionEditor["editor"];
const refused = { status: "unavailable" } as const;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Only a platform-qualified supervisor may supply this pinned native registration.
 * The identity represents one verified application registration, never a display label.
 * open must dispatch to that exact registration or fail, without consulting a fallback. */
export interface EditorRegistration {
  readonly application: Editor;
  readonly scheme: Editor;
  readonly identity: symbol;
  current(): boolean;
  open(args: readonly [uri: string]): Promise<boolean>;
}
export type EditorQualifier = (editor: Editor, signal: AbortSignal) => Promise<EditorRegistration | null>;

export interface EditorContext {
  root: string;
  inventory: SessionInventory;
  serverUrl: string;
  recovery: Pick<LocalSessionEditor, "deviceId" | "organizationId" | "generation" | "ownerUserId">;
  instanceId: string;
  current(): boolean;
  signal: AbortSignal;
  connection: AbortSignal;
  send(frame: SessionEditorClaimFrame): boolean;
}

/** A fixed file URI for a canonical, device-local path. Keep only a Windows drive
 * delimiter literal. Encode every segment, including reserved URI characters. */
export function editorFileUri(editor: Editor, target: string, platform: NodeJS.Platform = process.platform) {
  if ((editor !== "vscode" && editor !== "cursor") || /[\p{Cc}\p{Cf}\p{Zp}\p{Zl}]/u.test(target))
    throw new Error("Editor unavailable");
  const windows = platform === "win32";
  if (windows ? !/^[A-Za-z]:[\\/]/.test(target) : !target.startsWith("/") || target.includes("\\"))
    throw new Error("Editor unavailable");
  const parts = windows ? target.slice(3).split(/[\\/]/) : target.slice(1).split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || (windows && /[:*?"<>|]/u.test(part))))
    throw new Error("Editor unavailable");
  const encoded = parts
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  const prefix = windows ? `${target.slice(0, 2)}/` : "";
  return `${editor}://file/${prefix}${encoded}`;
}

function claimFor(input: LocalSessionEditor, file: SessionFileSelection): SessionEditorClaimFrame {
  const { challengeId, operationId, sessionId, checkoutGeneration, editor, kind, viewerDigest } = input;
  const selectionDigest = digest(
    JSON.stringify([
      "ocw.session.editor.file.v1",
      operationId,
      sessionId,
      checkoutGeneration,
      file.path,
      file.identity,
      file.expiresAt,
    ]),
  );
  return {
    type: "session.editor.claim",
    challengeId,
    operationId,
    sessionId,
    checkoutGeneration,
    editor,
    kind,
    viewerDigest,
    selectionDigest,
  };
}
function qualified(
  registration: EditorRegistration | null,
  editor: Editor,
): registration is EditorRegistration {
  return (
    !!registration &&
    registration.application === editor &&
    registration.scheme === editor &&
    typeof registration.identity === "symbol" &&
    registration.current() === true
  );
}

/** A verifier or filesystem call can outlive the management socket. Release the
 * caller immediately and never resume dispatch from that late completion. */
async function whileActive<T>(signal: AbortSignal, operation: Promise<T>): Promise<T> {
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => cancelled.reject(refused);
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([operation, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type Waiting = { connection: AbortSignal; finish: (receipt?: SessionEditorReceiptFrame) => void };

/** One independently initiated management operation. A device frame alone never
 * creates pending work, changes its destination or starts an editor. */
export class SessionEditor {
  private readonly waiting = new Map<string, Waiting>();
  private readonly recent = new Map<string, number>();
  private readonly busy = new Set<string>();

  constructor(private readonly qualify?: EditorQualifier) {}

  receipt(frame: SessionEditorReceiptFrame, connection: AbortSignal | undefined) {
    const parsed = SessionEditorReceiptFrame.safeParse(frame);
    if (!parsed.success || !connection || connection.aborted) return;
    const pending = this.waiting.get(parsed.data.challengeId);
    if (pending?.connection === connection) pending.finish(parsed.data);
  }

  private confirm(claim: SessionEditorClaimFrame, ctx: EditorContext, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const cancel = () => finish();
      const finish = (answer?: SessionEditorReceiptFrame) => {
        if (this.waiting.get(claim.challengeId)?.finish !== finish) return;
        this.waiting.delete(claim.challengeId);
        signal.removeEventListener("abort", cancel);
        resolve(
          !!answer?.accepted &&
            !signal.aborted &&
            answer.challengeId === claim.challengeId &&
            answer.operationId === claim.operationId &&
            answer.sessionId === claim.sessionId &&
            answer.checkoutGeneration === claim.checkoutGeneration &&
            answer.kind === claim.kind &&
            answer.editor === claim.editor &&
            answer.viewerDigest === claim.viewerDigest &&
            answer.selectionDigest === claim.selectionDigest,
        );
      };
      this.waiting.set(claim.challengeId, { connection: ctx.connection, finish });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        if (!ctx.send(claim)) cancel();
      } catch {
        cancel();
      }
    });
  }

  async request(value: LocalSessionEditor, ctx: EditorContext): Promise<LocalSessionEditorResult> {
    const parsed = LocalSessionEditor.safeParse(value);
    if (!parsed.success || !this.qualify) return refused;
    const input = parsed.data;
    const { challengeId, operationId, sessionId, editor, expiresAt, selectionExpiresAt } = input;
    const now = Date.now();
    for (const [id, until] of this.recent) if (until <= now) this.recent.delete(id);
    if (
      expiresAt <= now ||
      expiresAt > now + 30_000 ||
      expiresAt > Date.parse(selectionExpiresAt) ||
      this.busy.size >= LOCAL_CONTROL_PENDING ||
      this.busy.has(sessionId) ||
      this.recent.size + 2 > LOCAL_CONTROL_RECENT_IDS ||
      this.recent.has(operationId) ||
      this.recent.has(challengeId)
    )
      return refused;
    const deadline = Math.min(expiresAt, now + LOCAL_CONTROL_PROOF_MS);
    const signal = AbortSignal.any([ctx.signal, ctx.connection, AbortSignal.timeout(deadline - now)]);
    const current = () =>
      !signal.aborted &&
      Date.now() < deadline &&
      ctx.instanceId === input.instanceId &&
      ctx.recovery.organizationId === input.organizationId &&
      ctx.recovery.deviceId === input.deviceId &&
      ctx.recovery.ownerUserId === input.ownerUserId &&
      ctx.recovery.generation === input.generation &&
      digest(new URL(ctx.serverUrl).origin) === input.workspaceHash &&
      ctx.inventory.generation === input.checkoutGeneration &&
      ctx.current();
    this.busy.add(sessionId);
    this.recent.set(challengeId, expiresAt);
    this.recent.set(operationId, expiresAt);
    try {
      if (!current()) return refused;
      const offered = await whileActive(signal, this.qualify(editor, signal));
      if (!qualified(offered, editor) || !current()) return refused;
      const identity = offered.identity;
      const observed = await whileActive(
        signal,
        ctx.inventory.editorSelection(input.path, selectionExpiresAt, signal, current),
      );
      if (!observed || !current()) return refused;
      const claim = claimFor(input, observed);
      if (!(await this.confirm(claim, ctx, signal)) || !current()) return refused;
      const handler = await whileActive(signal, this.qualify(editor, signal));
      if (!qualified(handler, editor) || handler.identity !== identity || !current()) return refused;
      const resolved = await whileActive(
        signal,
        resolveSessionPath(ctx.root, input.path, { create: false, windows: true }),
      );
      if (resolved.root !== ctx.root || resolved.relReal !== input.path || !current()) return refused;
      const exact = await whileActive(
        signal,
        ctx.inventory.lookup({ kind: "validate", selection: observed }, signal, current),
      );
      if (
        !exact.ok ||
        exact.files.length !== 1 ||
        !qualified(handler, editor) ||
        handler.identity !== identity ||
        !current()
      )
        return refused;
      if (input.kind === "editorAvailability") return { status: "available" };
      // No asynchronous step between the final checks and the pinned native dispatch.
      const opened = await whileActive(signal, handler.open([editorFileUri(editor, resolved.target)]));
      return opened === true && current() ? { status: "opened" } : refused;
    } catch {
      return refused;
    } finally {
      this.waiting.get(challengeId)?.finish();
      this.busy.delete(sessionId);
    }
  }
}
