import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { API_URL } from "../tests/env";
import { BASE_URL } from "./actors";

/**
 * A person's sidebar state (ADR-0159). The Work Zone sidebar starts closed, so a spec about its rows opens the
 * projects first, as the person it signed in would: `onlyMissing` never undoes a section the spec folded itself.
 */

type Scope = Page | APIRequestContext;
const requestOf = (scope: Scope): APIRequestContext => ("request" in scope ? scope.request : scope);
const url = (path: string) => `${API_URL}/api/v1${path}`;

export async function setSections(
  scope: Scope,
  open: Record<string, boolean>,
  onlyMissing = false,
): Promise<void> {
  const res = await requestOf(scope).patch(url("/me/sidebar/sections"), {
    data: { open, onlyMissing },
    headers: { origin: BASE_URL },
  });
  expect(res.ok(), `save sidebar sections: ${res.status()}`).toBe(true);
}

/** Opens the departments, Personal, the projects and the repositories the person has not folded or opened yet. */
export const unfoldWorkZone = (scope: Scope): Promise<void> => openAll(scope, true);

/** A known start, whatever an earlier test of the same person left: every project open, Settled closed. */
export const resetWorkZone = (scope: Scope): Promise<void> => openAll(scope, false);

async function openAll(scope: Scope, onlyMissing: boolean): Promise<void> {
  const api = requestOf(scope);
  const read = async <T>(path: string): Promise<T | null> => {
    const res = await api.get(url(path));
    // A person without the Work Zone has nothing to open.
    return res.ok() ? ((await res.json()) as T) : null;
  };
  const [index, listed] = await Promise.all([
    read<{
      teamProjects: Array<{ id: string; top: { id: string } }>;
      personalRepos: Array<{ projectId: string }>;
    }>("/work-projects"),
    read<{ sessions: Array<{ projectId: string; teamProject?: { id: string } | null }> }>("/work-sessions"),
  ]);
  if (!index) return;
  const keys = new Set(["wz:personal"]);
  for (const p of index.teamProjects) keys.add(`wz:unit:${p.top.id}`).add(`wz:project:${p.id}`);
  for (const r of index.personalRepos) keys.add(`wz:repo:${r.projectId}`);
  for (const s of listed?.sessions ?? [])
    keys.add(s.teamProject ? `wz:project:${s.teamProject.id}` : `wz:repo:${s.projectId}`);
  const open = Object.fromEntries([...keys].map((k) => [k, true]));
  await setSections(
    api,
    onlyMissing ? open : { ...open, "wz:needs": true, "wz:settled": false },
    onlyMissing,
  );
}
