import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import {
  PINNED_RUNTIME_VERSIONS,
  POOL_PROVIDER_OF_RUNTIME,
  type RuntimeId,
  type SessionEvent,
} from "@ocw/contracts";
import { ClaudeCodeRuntime } from "../claude/claude-runtime.js";
import { parseClaudeVersion } from "../claude/detect.js";
import { CodexRuntime } from "../codex/codex-runtime.js";
import { parseCodexVersion } from "../codex/detect.js";
import { ControlSocketServer, controlSocketPath } from "../control-socket.js";
import { silentLogger } from "../logger.js";
import type { AgentRuntime, RuntimeAccount } from "../runtime.js";
import { SessionToolRelay } from "../session-tools/relay.js";
import { WORKER_AUTH, workerEnv } from "./adapter-guard.js";
import { namespaceBridge } from "./namespace-bridge.js";
import { FolderFault } from "./native.js";
import {
  sendWorkerFrame,
  type WorkerOp,
  WorkerRequest,
  WorkerResponse,
  workerFrames,
} from "./worker-wire.js";

function requireWorker(ok: unknown): asserts ok {
  if (!ok) throw new FolderFault("denied");
}

const executable = "/usr/bin/adapter";
const home = "/home/worker/ocw";
const work = "/work";

async function verifyRuntime(id: RuntimeId) {
  const { stdout } = await promisify(execFile)(executable, ["--version"], {
    env: workerEnv(),
    maxBuffer: 1024,
    timeout: 5000,
  });
  const version = id === "codex" ? parseCodexVersion(stdout) : parseClaudeVersion(stdout);
  requireWorker(version === PINNED_RUNTIME_VERSIONS[id].cli);
  return version;
}
const delivery = (skills: Extract<WorkerOp, { op: "skills" }>["skills"]) =>
  skills ? { names: skills.names, dir: "/skills/" + skills.key } : null;

/** A worker exposes only its active session's skill directory. Recheck
 * the supervisor lifetime after an asynchronous read, before replying. */
export function folderWorkerControl(
  root: string,
  skills: Pick<SessionToolRelay, "shimList" | "shimCall">,
  current: () => string | undefined,
) {
  return ControlSocketServer.folderWorker(controlSocketPath(root), async (req, signal) => {
    const live = () => requireWorker(!signal.aborted && current() === req.session);
    live();
    const answer =
      req.cmd === "sessionToolList"
        ? (await skills.shimList(req, signal)).filter((entry) => entry.name === "skill_read")
        : await skills.shimCall(req, signal);
    live();
    return answer;
  });
}

/** This entrypoint is never used for ordinary sessions. It is launched
 * after joining the delegated group, closing inherited handles and replacing
 * the filesystem and network views. Stdin is its only supervisor. */
export async function runFolderAdapter() {
  const bridge = await namespaceBridge();
  await mkdir(home, { mode: 0o700 });
  const skills = new SessionToolRelay({
    send: () => false,
    rootsFor: () => [work],
    ocwHome: home,
    log: silentLogger,
  });
  let activeSkills: string | undefined;
  let runtime: AgentRuntime | undefined;
  let session: string | undefined;
  let baseUrl = "";
  let until = 0;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => process.exit(75);
  const check = () => requireWorker(!process.stdin.destroyed && performance.now() < until);
  const control = folderWorkerControl(home, skills, () => {
    check();
    return activeSkills;
  });
  function grant(ttl: number, renew: boolean) {
    if (until) check();
    const end = performance.now() + ttl;
    until = renew || !until ? end : Math.min(until, end);
    clearTimeout(timer);
    timer = setTimeout(stop, Math.max(0, until - performance.now()));
  }
  const emit = (event: SessionEvent) => {
    if (session && event.type === "prompt.started") skills.onTurnStarted(session, event.promptId);
    if (session && event.type === "prompt.completed") skills.onTurnEnded(session, event.promptId);
    const frame = WorkerResponse.safeParse({ type: "event", event });
    if (!frame.success) stop();
    void sendWorkerFrame(process.stdout, frame.data).catch(stop);
  };
  function account(lifetime: number): RuntimeAccount {
    requireWorker(runtime && session);
    return {
      kind: "proxy",
      ref: session,
      label: "Workspace pool",
      provider: POOL_PROVIDER_OF_RUNTIME[runtime.id],
      baseUrl,
      token: WORKER_AUTH,
      expiresAt: new Date(Date.now() + lifetime).toISOString(),
    };
  }
  async function act(a: WorkerOp) {
    check();
    if (a.op === "open") {
      requireWorker(!runtime);
      const version = await verifyRuntime(a.runtime);
      baseUrl = bridge.url + (a.runtime === "codex" ? "/v1" : "");
      runtime =
        a.runtime === "codex"
          ? new CodexRuntime({
              codexPath: executable,
              folderCatalog: { version, baseUrl, check },
              allowFullAccess: () => false,
              browserShim: { command: process.execPath, entry: ["/runner/main.mjs"], home },
            })
          : new ClaudeCodeRuntime({
              claudePath: executable,
              allowFullAccess: () => false,
              catalogCwd: "/home/worker",
            });
      return { version };
    }
    requireWorker(runtime);
    if (a.op === "catalog") {
      requireWorker(!session && runtime.catalog && runtime.setCatalogCredential);
      runtime.setCatalogCredential(
        { baseUrl, token: WORKER_AUTH, expiresAt: new Date(Date.now() + a.lifetime).toISOString() },
        true,
      );
      const catalog = await runtime.catalog();
      requireWorker(catalog && catalog.runtime === runtime.id);
      return {
        catalog: {
          ...catalog,
          permissionModes: catalog.permissionModes.filter((m) => m !== "auto" && m !== "fullAccess"),
        },
      };
    }
    if (a.op === "qualify") {
      requireWorker(!session);
      session = randomUUID();
      let failed = false;
      await runtime.start(
        {
          sessionId: session,
          cwd: work,
          permissionMode: "default",
          account: account(60000),
          folderIsolation: {
            runtime: runtime.id,
            sessionId: session,
            model: null,
            cwd: work,
            baseUrl,
            check,
          },
        },
        (e) => {
          if (e.type === "session.error" || (e.type === "session.state" && e.status === "failed"))
            failed = true;
        },
      );
      requireWorker(!failed);
      await runtime.stop(session);
      return {};
    }
    if (a.op === "start") {
      requireWorker(!session);
      const { id, skills: bundle, lifetime, ...options } = a.options;
      session = id;
      const selected = bundle ? delivery(bundle) : null;
      activeSkills = runtime.id === "codex" ? id : undefined;
      const folderIsolation = {
        runtime: runtime.id,
        sessionId: id,
        model: options.model,
        cwd: work,
        baseUrl,
        check,
      };
      try {
        await runtime.start(
          {
            ...options,
            sessionId: id,
            cwd: work,
            folderIsolation,
            account: account(lifetime),
            ...(selected ? { skills: selected } : {}),
            ...(runtime.id === "codex" ? { sessionTools: skills.forSession(id) } : {}),
          },
          emit,
        );
      } catch (error) {
        activeSkills = undefined;
        await skills.endSession(id);
        throw error;
      }
      return {};
    }
    requireWorker(session);
    switch (a.op) {
      case "renew":
        break;
      case "account":
        requireWorker(runtime.useAccount);
        await runtime.useAccount(session, account(a.lifetime));
        break;
      case "skills":
        requireWorker(runtime.setSkills);
        await runtime.setSkills(session, delivery(a.skills));
        break;
      case "prompt":
      case "steer": {
        const submit = a.op === "steer" ? runtime.steer : runtime.prompt;
        requireWorker(submit);
        skills.onPrompt(session, a.prompt.promptId, undefined, { steer: a.op === "steer" });
        await submit.call(runtime, session, a.prompt);
        break;
      }
      case "configure":
        requireWorker(runtime.configure);
        await runtime.configure(session, a.settings);
        break;
      case "interrupt":
        await runtime.interrupt(session);
        break;
      case "approval": {
        const { approvalId, decision, comment } = a.answer;
        requireWorker(
          decision !== "session" && runtime.resolveApproval(session, approvalId, decision, comment),
        );
        break;
      }
      case "stop":
        activeSkills = undefined;
        try {
          await runtime.stop(session);
        } finally {
          await skills.endSession(session);
        }
        break;
    }
    return {};
  }
  process.stdin.once("end", stop);
  process.stdin.once("error", stop);
  process.stdout.once("error", stop);
  try {
    await control.listen();
    for await (const value of workerFrames(process.stdin)) {
      const { requestId, ttl, action } = WorkerRequest.parse(value);
      grant(ttl, action.op === "renew");
      const answer = (async () => {
        const data = await act(action);
        check();
        await sendWorkerFrame(
          process.stdout,
          WorkerResponse.parse({ type: "result", requestId, ok: true, ...data }),
        );
      })().catch(async () => {
        await sendWorkerFrame(process.stdout, { type: "result", requestId, ok: false });
      });
      // Settings can wait for a turn boundary. Interrupt, approval and TTL
      // refresh must remain available while that promise is outstanding.
      if (action.op === "skills" || action.op === "configure") void answer.catch(stop);
      else await answer;
    }
  } finally {
    activeSkills = undefined;
    clearTimeout(timer);
    bridge.close();
    await control.close();
    await skills.stop();
    stop();
  }
}
