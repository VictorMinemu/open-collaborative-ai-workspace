import type { IncomingMessage, ServerResponse } from "node:http";

/** Types for the TypeScript tests that run the fake Git forge in-process (implementation: fake-forge.mjs, 07.27-08). */

/** The fixed 40-hex commit every HEAD redirect names (`Location: /{o}/{r}/archive/<commit>.zip`). */
export const FAKE_FORGE_COMMIT: string;

/** The archive kinds: two fixture skill repositories and the three hostile archives (D-29). */
export type FakeForgeArchiveKind = "skills" | "root" | "bomb" | "traversal" | "symlink";

/**
 * `owner/repo` → the archive it serves: `acme/skills` (`skills/forge-alpha` with `reference/notes.md`, and
 * `skills/forge-beta`), `acme/one` (a root `SKILL.md` named `forge-root`), `hostile/bomb`, `hostile/traversal`,
 * `hostile/symlink`.
 */
export const FAKE_FORGE_REPOS: Readonly<Record<string, FakeForgeArchiveKind>>;

export interface FakeForgeOptions {
  /** The commit the HEAD redirect names (default `FAKE_FORGE_COMMIT`). */
  commit?: string;
}

export interface FakeForgeRequest {
  method: string;
  /** The path only (no query, never headers). */
  path: string;
}

export interface FakeForgeState {
  /** The requests it answered, oldest first (the last 200). */
  requests: FakeForgeRequest[];
}

/**
 * Returns true when it answered one of its own paths (`GET|HEAD /{o}/{r}/archive/{ref}.zip`,
 * `GET /{o}/{r}/-/archive/{ref}/{r}-{ref}.zip`, `GET /hostile/{bomb|traversal|symlink}`), else false.
 */
export interface FakeForgeHandler {
  (req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  state(): FakeForgeState;
  /** Empties the recorded requests. */
  reset(): void;
}

export function createFakeForge(opts?: FakeForgeOptions): FakeForgeHandler;
