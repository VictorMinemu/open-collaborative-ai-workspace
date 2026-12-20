import type { Duplex } from "node:stream";
import { MAX_PACKET } from "@ocw/contracts/messaging-wire";
import { Demuxer } from "./docker";

// The broker never decodes a credential, QR or message. No diagnostic leaves the worker.
// Losing either pipe tears down the live lease immediately.
export function relayChild(controller: Duplex, attach: Duplex, multiplex = true) {
  const docker = new Demuxer();
  let ended = false;
  function close() {
    if (ended) return;
    ended = true;
    controller.destroy();
    attach.destroy();
  }
  function relay(to: Duplex, from: Duplex, b: Buffer) {
    if (to.destroyed || to.writableLength + b.length > MAX_PACKET * 2) {
      close();
      return;
    }
    if (!to.write(b)) {
      from.pause();
      const timeout = setTimeout(close, 5000).unref();
      to.once("drain", () => {
        clearTimeout(timeout);
        if (!ended) from.resume();
      });
    }
  }
  controller.on("data", (chunk: Buffer) => relay(attach, controller, chunk));
  attach.on("data", (chunk: Buffer) => {
    if (!multiplex) {
      relay(controller, attach, chunk);
      return;
    }
    try {
      for (const frame of docker.push(chunk)) if (frame.stream === 1) relay(controller, attach, frame.data);
      if (docker.buffered > MAX_PACKET) close();
    } catch {
      close();
    }
  });
  for (const side of [controller, attach]) {
    side.on("error", close).once("end", close).once("close", close);
    side.resume();
  }
  return close;
}
