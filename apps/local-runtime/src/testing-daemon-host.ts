// The whole daemon with the real Claude Code, in a process that a test can kill. It pairs the first time and keeps its
// device key in a file of the test's own folder, so that the next process is the same computer.
import { createPrivateKey, type KeyObject, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { PINNED_RUNTIME_VERSIONS } from "@ocw/contracts";
import { ClaudeCodeRuntime, type QueryFn } from "./claude/claude-runtime.js";
import { Daemon } from "./daemon.js";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyState,
} from "./device-key-store.js";
import { silentLogger } from "./logger.js";
import { type PairingReview, pairByDeviceCode } from "./pair.js";
import { realClaudeCli } from "./testing-claude-cli.js";
import { CLI_MARK } from "./turn-processes.js";

const { home, serverUrl, trees } = JSON.parse(String(process.argv[2])) as {
  home: string;
  serverUrl: string;
  trees: string[];
};
const say = (what: object) => process.stdout.write(`${JSON.stringify(what)}\n`);

const file = join(home, "computer.json");
const computer = (
  existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { reference: randomUUID(), keys: {}, record: null, deviceId: null }
) as {
  reference: string;
  keys: Record<string, string>;
  record: ServiceKeyState | null;
  deviceId: string | null;
};
const save = () => writeFileSync(file, JSON.stringify(computer), { mode: 0o600 });
const context = {
  origin: serverUrl,
  clientId: "ocw-runtime",
  reference: computer.reference,
  manager: "none" as const,
  account: "fixture",
  uid: 1234,
};
const provider: ProtectedDeviceProvider = {
  ...protectedSignerSlots((_scope, id) => ({
    async save(key: KeyObject) {
      computer.keys[id] = String(key.export({ type: "pkcs8", format: "pem" }));
      save();
    },
    async load() {
      return createPrivateKey(String(computer.keys[id]));
    },
  })),
  authorize: (_scope, id) => id in computer.keys,
  attest: async () => ({
    manager: context.manager,
    account: context.account,
    uid: context.uid,
    kind: "restricted-signer",
    isolation: "restricted-helper",
  }),
  read: async () => structuredClone(computer.record),
  async replace(_scope, revision, next) {
    if ((computer.record?.revision ?? null) !== revision) return false;
    computer.record = structuredClone(next);
    save();
    return true;
  },
};
const authority = { context, provider };
const profile = join(home, "profile");

const enrollment = {
  home: profile,
  serverUrl,
  authority,
  name: "Lab",
  onReview: ({ userCode }: PairingReview) => say({ userCode }),
  out() {},
  warn() {},
};
computer.deviceId ??= (await pairByDeviceCode(enrollment)).deviceId;
save();

/** Every process of a session's CLI and its folder, as it is started. */
const queryFn = ((p: Parameters<QueryFn>[0]) => {
  const start = p.options.spawnClaudeCodeProcess;
  const spawnClaudeCodeProcess: typeof start = (request) => {
    const child = start!(request);
    if (request.env[CLI_MARK]) say({ cli: (child as unknown as { pid: number }).pid, cwd: request.cwd });
    return child;
  };
  return query({ ...p, options: { ...p.options, ...(start ? { spawnClaudeCodeProcess } : {}) } });
}) as unknown as QueryFn;

const daemon = await Daemon.create({
  home: profile,
  env: { CODEX_HOME: join(home, "codex") },
  authority,
  config: { serverUrl, deviceId: computer.deviceId, deviceKeyRef: computer.reference },
  controlSocket: false,
  runtimes: (allowFullAccess, { notes }) => [
    new ClaudeCodeRuntime({
      claudePath: realClaudeCli(),
      queryFn,
      notes,
      allowFullAccess,
      detect: async () => ({
        id: "claude-code",
        installed: true,
        version: PINNED_RUNTIME_VERSIONS["claude-code"].cli,
        loggedIn: false,
      }),
    }),
  ],
  logger: silentLogger,
  link: { backoffMinMs: 50, backoffMaxMs: 100 },
});
for (const tree of trees) await daemon.registry.add(tree);
await daemon.start();
// "drop": the network goes under a daemon that knows nothing of it.
const { link } = daemon as unknown as { link: { ws: { terminate(): void } | null } };
process.stdin.on("data", (said) => {
  if (String(said).trim() === "drop") link.ws?.terminate();
});
process.stdin.on("end", () => void daemon.stop().then(() => process.exit(0)));
