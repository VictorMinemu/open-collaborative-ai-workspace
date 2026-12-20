import {
  EFFORT_LABELS,
  PERMISSION_MODE_LABELS,
  type SessionCommandResult,
  type SessionSettingsPatch,
  settingsFromSlash,
  slashDisposition,
  type WorkPrompt,
  type WorkSession,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { buildRuntimeControls, type ControlsContext } from "./controls";
import type { SessionRow } from "./service";

/**
 * Slash commands typed in a Work Zone prompt (Phase 03.2, D-13, P-10, ADR-0012 §4). One server decision for every
 * leading `/command`: settings commands go through the same policy-checked, audited path as `PATCH /settings`
 * (`applySettingsChange`), the runtime's passthrough allowlist runs as a normal prompt, and everything else is
 * refused with a visible notice. Nothing here talks to the runtime directly; the adapters refuse again as a backstop.
 */

type SessionPermission = "work_session.prompt" | "work_session.configure";

/** The route helpers a command reuses, so there is exactly one settings path and one prompt path. */
export interface SessionCommandDeps {
  core: Core;
  /** Lock + load a session visible in the caller's org (RLS), or 404. */
  locked(tx: Tx, id: string): Promise<SessionRow>;
  /** Lock + load a session and assert `permission` on it through the resolver. */
  lockedFor(req: FastifyRequest, tx: Tx, id: string, permission: SessionPermission): Promise<SessionRow>;
  applySettingsChange(
    req: FastifyRequest,
    tx: Tx,
    s: SessionRow,
    patch: SessionSettingsPatch,
    source: "user" | "slash_command",
  ): Promise<{ session: WorkSession; ctx: ControlsContext; changed: boolean }>;
  submitPrompt(req: FastifyRequest, tx: Tx, s: SessionRow, body: string): Promise<WorkPrompt>;
}

const RUNTIME_LABEL = { "claude-code": "Claude Code", codex: "Codex" } as const;

const NEXT_TURN = "applies to the next turn";

/** The command name as stored and returned (bounded, `SessionCommandResult.command`). */
const nameOf = (name: string) => name.slice(0, 64);

/**
 * One-line notice of an applied settings command. `modelName` turns a model id into the name the runtime catalog
 * shows. 07.22 D-11: effort reads "How hard to think", the words of the web Model picker.
 */
export function settingsNotice(
  patch: SessionSettingsPatch,
  changed: boolean,
  modelName: (id: string) => string,
): string {
  const suffix = changed ? ` — ${NEXT_TURN}` : " (unchanged)";
  if (patch.model !== undefined) {
    return `Model set to ${patch.model === null ? "Default" : modelName(patch.model)}${suffix}`;
  }
  if (patch.effort !== undefined) {
    const label = patch.effort === null ? "Default" : (EFFORT_LABELS[patch.effort] ?? patch.effort);
    return `How hard to think: ${label}${suffix}`;
  }
  if (patch.fastMode !== undefined) return `Fast mode ${patch.fastMode ? "on" : "off"}${suffix}`;
  if (patch.permissionMode !== undefined) {
    // 07.22 D-11: the same plain word the web shows for the mode (one map in @ocw/contracts).
    return `Permission mode set to ${PERMISSION_MODE_LABELS[patch.permissionMode]}${suffix}`;
  }
  return `Settings updated${suffix}`;
}

/** Run a `/command` typed by the caller in session `sessionId` (`POST /work-sessions/:id/commands`). */
export async function runSessionCommand(
  req: FastifyRequest,
  tx: Tx,
  deps: SessionCommandDeps,
  sessionId: string,
  text: string,
): Promise<SessionCommandResult> {
  const session = await deps.locked(tx, sessionId);
  const disposition = slashDisposition(text, session.runtime);
  if (!disposition) throw new HttpError(400, "bad_command", "Commands start with /");
  const command = nameOf(disposition.name);

  if (disposition.kind === "settings") {
    const s = await deps.lockedFor(req, tx, sessionId, "work_session.configure");
    const parsed = settingsFromSlash(disposition.name, disposition.args);
    if (!parsed.ok) throw new HttpError(400, "bad_command", parsed.error);
    const applied = await deps.applySettingsChange(req, tx, s, parsed.patch, "slash_command");
    return {
      kind: "settings",
      command,
      notice: settingsNotice(
        parsed.patch,
        applied.changed,
        (id) =>
          buildRuntimeControls(s.runtime, applied.ctx, id).models.find((m) => m.id === id)?.displayName ?? id,
      ),
      session: applied.session,
    };
  }

  const s = await deps.lockedFor(req, tx, sessionId, "work_session.prompt");
  if (disposition.kind === "passthrough") {
    // Use the same locked arbiter decision as POST /prompts, including QUEUE when waiting.
    const prompt = await deps.submitPrompt(req, tx, s, text);
    return { kind: "prompt", command, notice: `/${command} sent to ${RUNTIME_LABEL[s.runtime]}`, prompt };
  }

  // T-03.2-07-04/05: audited by command name only, never its free-text arguments.
  await deps.core.audit.record(tx, {
    action: "work_session.slash_refused",
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    clientKind: authOf(req).clientKind,
    result: "denied",
    metadata: { command },
  });
  return {
    kind: "refused",
    command,
    notice: `/${command} is not available from the workspace. Use the session controls.`,
  };
}
