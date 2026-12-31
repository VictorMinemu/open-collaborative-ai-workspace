import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { TerminalManager } from "./terminal/manager";
import { cleanups, holding, stay, until } from "./testing-real-model";

/** A person's terminal in this folder, opened by this daemon (ADR-0203), with a program at work in it. */
export async function terminalAt(folder: string): Promise<number[]> {
  const entry = ["../node_modules/tsx/dist/cli.mjs", "./cli.ts"].map((path) =>
    fileURLToPath(new URL(path, import.meta.url)),
  );
  const manager = new TerminalManager({
    entry,
    env: { PATH: process.env.PATH, HOME: folder, SHELL: "/bin/sh" },
    optIn: () => true,
    folder: async () => folder,
    send: () => {},
    sendBinary: () => {},
    onAvailability: () => {},
    log: { warn: () => {} },
  });
  cleanups.push(() => manager.stop());
  const [terminalId, attachmentId] = [randomUUID(), randomUUID()];
  const size = { cols: 80, rows: 24 };
  const word = `ocw-${randomUUID()}`;
  const say = (op: Parameters<TerminalManager["onServerFrame"]>[0]["do"]) =>
    manager.onServerFrame({ type: "terminal", do: op });
  say({ op: "policy", allowed: true });
  say({ op: "open", terminalId, projectLocalId: "p", sessionId: null, ...size });
  say({ op: "attach", terminalId, attachmentId, ...size });
  say({ op: "input", terminalId, attachmentId, data: `sh -c '${stay(word)}'\r` });
  let found: number[] = [];
  await until("the terminal's program", () => {
    found = holding(word);
    return found.length > 0;
  });
  return found;
}
