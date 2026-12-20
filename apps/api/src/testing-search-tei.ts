import { createServer } from "node:http";

/** An offline TEI with inspectable requests, stable synonym pairs and a controllable response for race tests. */
export async function startTestInference() {
  const requests: { path: string; body: { inputs?: string[]; query?: string; texts?: string[] } }[] = [];
  const fixtureModelId = "fixture/multilingual";
  const state = {
    model: fixtureModelId,
    status: 200,
    response: undefined as unknown,
    beforeReply: undefined as ((path: string) => Promise<void>) | undefined,
  };
  const server = createServer(async (req, res) => {
    const path = req.url ?? "";
    let raw = "";
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ path, body });
    await state.beforeReply?.(path);
    res.writeHead(state.status, { "Content-Type": "application/json", Location: "/redirect" });
    if (state.response !== undefined) return res.end(JSON.stringify(state.response));
    if (path.endsWith("/info")) return res.end(JSON.stringify({ model_id: state.model }));
    if (path.endsWith("/rerank")) {
      return res.end(JSON.stringify(body.texts.map((_: string, index: number) => ({ index, score: index }))));
    }
    return res.end(
      JSON.stringify(
        body.inputs.map((s: string) => {
          const vector = Array<number>(384).fill(0);
          vector[/delivery|entrega/iu.test(s) ? 0 : 1] = 1;
          return vector;
        }),
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("test server did not start");
  return {
    url: `http://127.0.0.1:${addr.port}/tei`,
    requests,
    state,
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
