import { afterEach, beforeEach, expect, it } from "vitest";
import { startTestInference } from "../testing-search-tei";
import { createEmbeddingsClient } from "./embeddings";

let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeEach(async () => {
  tei = await startTestInference();
});
afterEach(() => tei.close());
const client = () => createEmbeddingsClient({ OCW_EMBEDDINGS_URL: tei.url });

it("embedTexts posts { inputs } with query: or passage: and pads 384 dimensions to 1024", async () => {
  const c = client();
  const vectors = await c?.embedTexts(["delivery", "otro"], "query");
  expect(vectors?.[0]).toEqual([1, ...Array(1023).fill(0)]);
  expect(vectors?.[1]?.[1]).toBe(1);
  await c?.embedTexts(["entrega"], "passage");
  expect(tei.requests).toEqual([
    { path: "/tei/embed", body: { inputs: ["query: delivery", "query: otro"] } },
    { path: "/tei/embed", body: { inputs: ["passage: entrega"] } },
  ]);
});
it("sends unprefixed text to the optional BGE-M3 model", async () => {
  const c = createEmbeddingsClient({ OCW_EMBEDDINGS_URL: tei.url, OCW_EMBEDDINGS_MODEL: "BAAI/bge-m3" });
  await c?.embedTexts(["dirección"], "query");
  await c?.embedTexts(["Dirección del proveedor"], "passage");
  expect(tei.requests.map((request) => request.body)).toEqual([
    { inputs: ["dirección"] },
    { inputs: ["Dirección del proveedor"] },
  ]);
});
it("uses the external server's actual model identity when it differs from the Compose default", async () => {
  tei.state.model = "BAAI/bge-m3";
  const c = client();
  expect(await c?.modelInfo()).toBe(tei.state.model);
  await c?.embedTexts(["delivery"], "query");
  expect(tei.requests.at(-1)?.body).toEqual({ inputs: ["delivery"] });
});
it("modelInfo reads model_id, pins the revision when present and refuses host paths", async () => {
  expect(await client()?.modelInfo()).toBe(tei.state.model);
  tei.state.response = { model_id: "org/model", model_sha: "a".repeat(40) };
  expect(await client()?.modelInfo()).toBe("org/model@aaaaaaaaaaaa");
  tei.state.model = "/data/private";
  tei.state.response = undefined;
  expect(await client()?.modelInfo()).toBeNull();
});
it("createEmbeddingsClient returns null without OCW_EMBEDDINGS_URL", () => {
  expect(createEmbeddingsClient({ OCW_EMBEDDINGS_URL: null })).toBeNull();
});
it("a timeout, redirect or 5xx reports unreachable without following or throwing", async () => {
  tei.state.status = 302;
  expect(await client()?.modelInfo()).toBeNull();
  expect(tei.requests).toHaveLength(1);
  tei.state.status = 503;
  expect(await client()?.embedTexts(["delivery"], "query")).toBeNull();
  tei.state.status = 200;
  tei.state.beforeReply = async () => new Promise(() => {});
  expect(await client()?.modelInfo()).toBeNull();
});
it("rejects missing, nonnumeric, oversized, inconsistent and empty vectors", async () => {
  for (const invalid of [[], [[null]], [[1, 2], [1]], [Array(1025).fill(1)], [[]], [[1e20]], [[0]]]) {
    tei.state.response = invalid;
    expect(await client()?.embedTexts(invalid.length === 2 ? ["a", "b"] : ["a"], "passage")).toBeNull();
  }
});
it("rejects vectors that become zero at half precision", async () => {
  tei.state.response = [[1e-20, -1e-30]];
  expect(await client()?.embedTexts(["query"], "query")).toBeNull();
  tei.state.response = [[0.5, 1e-100]];
  expect((await client()?.embedTexts(["query"], "query"))?.[0]?.slice(0, 2)).toEqual([0.5, 0]);
});
