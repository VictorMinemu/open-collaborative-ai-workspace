// Emits the only executable installed in the disposable, networkless Linux
// fixture's adapter directory. The normal adapter still speaks app-server
// RPC, owns its process and maps events. This records no model credentials.
import { readFileSync } from "node:fs";

const recordings = new URL("../../../local-runtime/src/codex/__fixtures__/", import.meta.url);
const data = (name) => readFileSync(new URL("codex-0.172.0." + name, recordings), "utf8");
const rpc = data("supervised-write.rpc.jsonl")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l).msg);
const sample = (method) => rpc.find((m) => m.method === method);
const result = (method) => rpc.find((m) => m.id === sample(method).id && m.result).result;
const frames = {
  initialize: result("initialize"),
  thread: result("thread/start"),
  turn: result("turn/start"),
  models: JSON.parse(data("model-list.json")),
  started: sample("turn/started"),
  messageStart: rpc.find((m) => m.method === "item/started" && m.params.item.type === "agentMessage"),
  delta: sample("item/agentMessage/delta"),
  messageEnd: rpc.find((m) => m.method === "item/completed" && m.params.item.type === "agentMessage"),
  completed: sample("turn/completed"),
};
frames.completed.params.turn.items = [];
frames.delta.params.delta = "Synthetic changes ready.";
frames.messageStart.params.item.text = "";
frames.messageEnd.params.item.text = frames.delta.params.delta;
// The script has no variable filenames or command execution surface. Refuse
// every other cwd and require all synthetic originals before editing.
function fixture(recorded) {
  const fs = require("node:fs");
  const read = require("node:readline");
  const { spawn } = require("node:child_process");
  const { randomUUID } = require("node:crypto");
  if (process.argv[2] === "--version") {
    console.log("Recorded adapter fixture 0.172.0");
    return;
  }
  if (process.argv[2] === "login" && process.argv[3] === "status") {
    console.log("Not logged in");
    process.exitCode = 1;
    return;
  }
  if (process.argv[2] !== "app-server" || process.getuid() !== 65534 || process.env.HOME !== "/home/worker")
    process.exit(70);
  const output = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  const threadId = randomUUID();
  const adapted = (value, turnId = randomUUID()) =>
    JSON.parse(
      JSON.stringify(value)
        .replaceAll(recorded.thread.thread.id, threadId)
        .replaceAll(recorded.turn.turn.id, turnId)
        .replaceAll("/tmp/ocw-fixture-repo", "/work"),
    );
  const lines = read.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (l) => {
    const { id, method, params } = JSON.parse(l);
    if (id === undefined) return;
    const reply = (result) => output({ id, result });
    switch (method) {
      case "initialize":
        return reply(recorded.initialize);
      case "model/list":
        return reply(recorded.models);
      case "thread/start": {
        if (params.cwd !== "/work" || process.cwd() !== "/work") process.exit(71);
        const thread = adapted(recorded.thread);
        thread.model = params.model ?? recorded.thread.model;
        return reply(thread);
      }
      case "turn/start": {
        if (
          process.cwd() !== "/work" ||
          params.threadId !== threadId ||
          !params.input.some((i) => i.type === "text" && i.text.includes("Run the synthetic folder edit."))
        )
          process.exit(72);
        for (const [path, text] of [
          ["note.txt", "Saved synthetic text for the folder comparison.\n"],
          ["move.txt", "Keep these bytes when renaming.\n"],
          ["remove.txt", "This synthetic text may be removed.\n"],
        ]) {
          const s = fs.lstatSync(path);
          if (!s.isFile() || s.nlink !== 1 || fs.readFileSync(path, "utf8") !== text) process.exit(73);
        }
        const turnId = randomUUID();
        reply(adapted(recorded.turn, turnId));
        output(adapted(recorded.started, turnId));
        fs.writeFileSync("created.txt", "Created on the server.\n", { flag: "wx", mode: 0o600 });
        fs.writeFileSync("note.txt", "Reviewed server edit.\n", { flag: "r+" });
        fs.truncateSync("note.txt", Buffer.byteLength("Reviewed server edit.\n"));
        if (fs.existsSync("moved.txt")) process.exit(74);
        fs.renameSync("move.txt", "moved.txt");
        fs.unlinkSync("remove.txt");
        // A real independently running descendant must die with the namespace.
        const child = spawn(process.execPath, ["-e", "setInterval(()=>{},30000)"], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
        output(adapted(recorded.messageStart, turnId));
        output(adapted(recorded.delta, turnId));
        output(adapted(recorded.messageEnd, turnId));
        return output(adapted(recorded.completed, turnId));
      }
      case "turn/interrupt":
        return reply({});
      default:
        return output({ id, error: { code: -32601, message: "Unavailable fixture method" } });
    }
  });
}
process.stdout.write("#!/usr/bin/node\n(" + fixture.toString() + ")(" + JSON.stringify(frames) + ");\n");
