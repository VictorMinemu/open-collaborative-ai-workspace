import {
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  SessionArtifactItem,
  SessionArtifactLinkRequest,
  sessionArtifactContentType,
  type WorkspaceBridge,
  workspaceViewerKey,
} from "@ocw/contracts";
import { getRuntimeConfig } from "@/lib/config";
import { workspaceFetch } from "@/lib/workspace-transfer";

/** Main issues and redeems the private link. A save never streams the original
 * document back to the renderer, and a preview is a bounded text derivative.
 * A dismissed picker returns null. A completed save returns undefined. */
export async function readInstalledArtifact(
  workspace: WorkspaceBridge,
  sessionId: string,
  item: SessionArtifactItem,
  body: SessionArtifactLinkRequest,
  lifetime: AbortSignal,
): Promise<string | null | undefined> {
  const unavailable = () => new Error("Session file unavailable");
  const viewer = workspace.viewer && workspaceViewerKey(workspace.viewer);
  const file = SessionArtifactItem.safeParse(item).data;
  const request = SessionArtifactLinkRequest.safeParse(body).data;
  if (
    !file ||
    !request ||
    !Id.safeParse(sessionId).success ||
    sessionId !== sessionId.toLowerCase() ||
    request.version !== file.version ||
    sessionArtifactContentType(file.filename) !== file.contentType ||
    (request.action === "download" && !file.canDownload)
  )
    throw unavailable();
  const deadline = Date.parse(file.expiresAt);
  function check() {
    lifetime.throwIfAborted();
    const current = getRuntimeConfig();
    if (
      !viewer ||
      current.workspace !== workspace ||
      current.apiUrl !== INSTALLED_WORKSPACE_ORIGIN ||
      !workspace.viewer ||
      workspaceViewerKey(workspace.viewer) !== viewer ||
      deadline <= Date.now()
    )
      throw unavailable();
  }
  check();
  const download = request.action === "download";
  const response = await workspaceFetch(
    `/api/v1/work-sessions/${sessionId}/artifacts/${file.artifactId}/links`,
    { method: "POST", body: JSON.stringify(request), signal: lifetime },
    undefined,
    download ? { name: file.filename, expectedBytes: file.sizeBytes } : undefined,
  );
  const reader = response.body?.getReader();
  const bytes = new Uint8Array(4096);
  try {
    check();
    if (download && response.status === 205 && !reader) return null;
    if (download && response.status === 204 && !reader) return;
    if (
      download ||
      response.status !== 200 ||
      !reader ||
      response.headers.get("content-type") !== "text/plain" ||
      response.headers.get("cache-control") !== "no-store"
    )
      throw unavailable();
    let length = 0;
    for (;;) {
      const part = await reader.read();
      check();
      if (part.done) break;
      if (!part.value.length || length + part.value.length > bytes.length) throw unavailable();
      bytes.set(part.value, length);
      length += part.value.length;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    bytes.fill(0);
    await reader?.cancel().catch(() => {});
  }
}
