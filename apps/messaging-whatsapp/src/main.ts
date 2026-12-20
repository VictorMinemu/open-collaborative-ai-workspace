import { Duplex } from "node:stream";
import { installedCandidate } from "./release";
import { runWorker } from "./worker";

// No terminal, HTTP listener, filesystem auth, diagnostics or ambient configuration.
const shutdown = new AbortController();
function stop() {
  shutdown.abort();
  setTimeout(() => process.exit(1), 4000).unref();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
const io = Duplex.from({ readable: process.stdin, writable: process.stdout });
void runWorker(io, installedCandidate, shutdown.signal).then(
  (reason) => process.exit(reason === "stopped" ? 0 : 1),
  () => process.exit(1),
);
