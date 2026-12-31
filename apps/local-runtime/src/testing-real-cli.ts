import { type ChildProcess, spawn } from "node:child_process";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { CheckoutBinding } from "./checkout";
import { ClaudeCodeRuntime, type QueryFn } from "./claude/claude-runtime";
import type { CliNotes } from "./cli-notes";
import { STOP_TIMES } from "./cli-run";
import { type AppServerProcess, CodexRuntime } from "./codex/codex-runtime";
import { realClaudeCli } from "./testing-claude-cli";
import { CLI_MARK } from "./turn-processes";

/**
 * The adapters over the real CLIs and a fake model, in this process or in one that a test kills. Claude Code comes with
 * the pinned SDK. Codex is not a dependency: its binary is `OCW_TEST_CODEX_BIN`.
 */
export type Kind = "claude" | "codex";
export const codexBin = process.env.OCW_TEST_CODEX_BIN;
export const TIMES = { ...STOP_TIMES, confirm: 3_000, term: 1_500, kill: 1_500 };

const codexArgs = (url: string) =>
  [
    'model_provider="ocw_fake"',
    'model_providers.ocw_fake.name="OCW fake"',
    `model_providers.ocw_fake.base_url="${url}/v1"`,
    'model_providers.ocw_fake.wire_api="responses"',
    'model_providers.ocw_fake.env_key="OCW_FAKE_MODEL_KEY"',
    'model="fake-model"',
    "features.plugins=false",
    "features.remote_plugin=false",
    "features.apps=false",
  ].flatMap((x) => ["-c", x]);

export interface RealCli {
  /** What `offlineRecorderEnv` made: it refuses a model that is not on this computer, and any real credential. */
  env: Record<string, string | undefined>;
  url: string;
  notes?: CliNotes;
  checkout?: () => CheckoutBinding | undefined;
  started?: (cli: ChildProcess) => void;
}

export function realRuntime(kind: Kind, on: RealCli): ClaudeCodeRuntime | CodexRuntime {
  const common = { stopTimes: TIMES, ...(on.notes ? { notes: on.notes } : {}) };
  if (kind === "codex")
    return new CodexRuntime({
      codexPath: codexBin!,
      ...common,
      spawnAppServer: ({ cwd, args, env }) => {
        const all = [...(args ?? ["app-server"]), ...codexArgs(on.url)];
        const own = { cwd, env: { ...on.env, [CLI_MARK]: env[CLI_MARK] } };
        const checkout = on.checkout?.();
        const child = checkout
          ? checkout.spawn({ command: codexBin!, args: all, ...own })
          : spawn(codexBin!, all, { ...own, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        on.started?.(child);
        return child as unknown as AppServerProcess;
      },
    });
  const queryFn = ((p: Parameters<QueryFn>[0]) => {
    const { spawnClaudeCodeProcess: start, env } = p.options;
    return query({
      ...p,
      options: {
        ...p.options,
        env: { ...on.env, [CLI_MARK]: env?.[CLI_MARK] },
        model: "fake-model",
        spawnClaudeCodeProcess: (request) => {
          const child = start!(request);
          on.started?.(child as unknown as ChildProcess);
          return child;
        },
      },
    });
  }) as unknown as QueryFn;
  return new ClaudeCodeRuntime({ claudePath: realClaudeCli(), queryFn, steerMoveMs: 300, ...common });
}
