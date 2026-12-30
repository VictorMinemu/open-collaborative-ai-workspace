// `ocw-runtime terminal-agent`: the child process that holds the terminals (ADR-0203). It speaks only over its own pipes:
// JSON lines in, length-prefixed messages out. When the pipe from the daemon closes, however that happened, every
// terminal ends with everything in it, and so does this process.

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { loginShell, shellEnv } from "./env.js";
import { type HostCommand, TerminalHost } from "./host.js";
import { loadPty } from "./pty.js";

/** `[u32 length][u8 kind][payload]`. */
export const AGENT_JSON = 0;
export const AGENT_OUTPUT = 1;

export function agentMessage(kind: number, payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out[4] = kind;
  out.set(payload, 5);
  return out;
}

export async function runTerminalAgent(
  input: Readable,
  output: Writable,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  const json = (message: Record<string, unknown>) =>
    output.write(agentMessage(AGENT_JSON, Buffer.from(JSON.stringify(message))));
  output.on("error", () => {});
  const host = new TerminalHost({
    spawn: await loadPty(),
    shell: () => loginShell(process.env),
    env: (shell) => shellEnv(process.env, shell),
    sinks: {
      output: (bytes) => void output.write(agentMessage(AGENT_OUTPUT, bytes)),
      report: (terminalId, report) => json({ event: "report", terminalId, report }),
      process: (terminalId, shell) => json({ event: "process", terminalId, shell }),
    },
  });
  let leaving = false;
  const leave = () => {
    if (leaving) return;
    leaving = true;
    void host.closeAll().finally(() => exit(0));
  };
  // Only the daemon ends this process. A signal meant for the terminal's group must not leave its shells behind.
  for (const name of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(name, leave);
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", (line) => {
    if (leaving) return;
    let cmd: HostCommand;
    try {
      cmd = JSON.parse(line) as HostCommand;
    } catch {
      return;
    }
    host.run(cmd);
  });
  lines.on("close", leave);
  json({ event: "ready" });
}
