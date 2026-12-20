import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cellTopic, type PrivateTurns } from "@ocw/contracts";
import WebSocket from "ws";
import { SANDBOX_CELL_TOKEN, type SandboxStack } from "./testing-sandbox";

/** Real local cell handshake. Consumers use the approved event and connection ids. */
export async function withPrivateCell<T>(
  s: Pick<SandboxStack, "stack" | "orgA">,
  run: (offer: PrivateTurns, socket: WebSocket) => Promise<T>,
) {
  const socket = new WebSocket(`${s.stack.baseUrl.replace("http", "ws")}/agent-channel/v1/ws`, {
    headers: { authorization: `Bearer ${SANDBOX_CELL_TOKEN}` },
  });
  const offer = { version: 1, helpers: true, reviews: true, connectionId: randomUUID() } as const;
  try {
    const ready = Promise.withResolvers<void>();
    socket.on("message", (frame) => {
      if (String(frame).includes('"subscribed"')) ready.resolve();
    });
    await once(socket, "open");
    socket.send(JSON.stringify({ op: "sub", topic: cellTopic(s.orgA), afterSeq: 0, privateTurns: offer }));
    await ready.promise;
    return await run(offer, socket);
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) {
      const closed = once(socket, "close");
      socket.terminate();
      await closed;
    }
  }
}
