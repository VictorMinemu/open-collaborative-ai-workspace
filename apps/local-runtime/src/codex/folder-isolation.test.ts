import { expect, it } from "vitest";
import { folderAdapterFixture } from "../local-folders/adapter-fixture.js";
import { CodexRuntime } from "./codex-runtime.js";
import { codexModePolicy } from "./mode-policy.js";

it("passes a single confined root, clean home and pinned model proxy through the real app-server launch path", async () => {
  const { options, expire } = await folderAdapterFixture("codex");
  const seen: { env: Record<string, string | undefined>; args?: readonly string[] }[] = [];
  const runtime = new CodexRuntime({
    allowFullAccess: () => true,
    spawnAppServer: (launch) => {
      seen.push(launch);
      throw new Error("launch captured");
    },
  });
  await expect(runtime.start(options, () => {})).rejects.toThrow();
  const launch = seen[0]!;
  expect(launch.args).toContain("project_doc_max_bytes=0");
  expect(launch.args).toContain('model_provider="ocw_pool"');
  expect(launch.args).toContain('model_providers.ocw_pool.base_url="http://127.0.0.1:43111/v1"');
  expect(launch.args).toContain('web_search="disabled"');
  expect(launch.env.CODEX_HOME).toBe("/home/worker/.codex");
  expect(launch.env.HOME).toBe("/home/worker");
  expect(launch.env.CODEX_OCW_PROXY_TOKEN).toBe("ocw-internal");
  expect(launch.env.OPENAI_API_KEY).toBeUndefined();
  expect(codexModePolicy("acceptEdits", options.cwd, true).sandboxPolicy).toEqual({
    type: "workspaceWrite",
    writableRoots: [options.cwd],
    networkAccess: false,
    excludeSlashTmp: true,
    excludeTmpdirEnvVar: true,
  });
  expect(() => codexModePolicy("auto", options.cwd, true)).toThrow();
  for (const bad of [
    { account: null },
    { permissionMode: "fullAccess" as const },
    { resumeRuntimeSessionId: "prior" },
    { model: "other" },
  ]) {
    await expect(runtime.start({ ...options, ...bad }, () => {})).rejects.toThrow();
  }
  expire();
  await expect(runtime.start(options, () => {})).rejects.toThrow();
  expect(seen).toHaveLength(1);
  await expect(
    runtime.start({ ...options, folderIsolation: undefined, account: null }, () => {}),
  ).rejects.toThrow();
  expect(seen[1]?.args ?? []).not.toContain("project_doc_max_bytes=0");
});
