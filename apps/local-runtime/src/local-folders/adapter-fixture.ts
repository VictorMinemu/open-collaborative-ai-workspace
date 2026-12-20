import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeId } from "@ocw/contracts";
import type { StartSessionOptions } from "../runtime.js";

/** Captures the arguments at the launch seam. Namespace qualification has
 * its own real Linux executable test and never accepts this fixture. */
export async function folderAdapterFixture(runtime: RuntimeId) {
  const cwd = await mkdtemp(join(tmpdir(), "ocw-adapter-"));
  const sessionId = randomUUID();
  const model = runtime === "codex" ? "model-1" : "claude-1";
  let active = true;
  const baseUrl = "http://127.0.0.1:43111" + (runtime === "codex" ? "/v1" : "");
  await mkdir(join(cwd, ".codex"));
  await mkdir(join(cwd, ".claude"));
  await writeFile(
    join(cwd, ".codex", "config.toml"),
    'model_provider = "other"\n[mcp_servers.unreviewed]\ncommand = "ignored"',
  );
  await writeFile(
    join(cwd, ".claude", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "ignored" }] }] } }),
  );
  for (const path of ["AGENTS.md", "CLAUDE.md", ".mcp.json", "auth.json"])
    await writeFile(join(cwd, path), "Ignored synthetic instructions.");
  const check = () => {
    if (!active) throw new Error("inactive");
  };
  const options: StartSessionOptions = {
    cwd,
    sessionId,
    permissionMode: "default",
    model,
    folderIsolation: { check, runtime, sessionId, model, cwd, baseUrl },
    account: {
      kind: "proxy",
      provider: runtime === "codex" ? "chatgpt" : "claude",
      ref: randomUUID(),
      label: "Pool",
      baseUrl,
      token: "ocw-internal",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
  };
  return {
    options,
    expire: () => {
      active = false;
    },
  };
}
