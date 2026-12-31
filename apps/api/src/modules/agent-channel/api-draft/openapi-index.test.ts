import { AgentChannelApiDraftResponse, API_DRAFT_LIMITS, type ApiConnectorDefinition } from "@ocw/contracts";
import { expect, it } from "vitest";
import { openApiCandidate, openApiIndex } from "./openapi-parse";

/** ADR-0208: a service with a thousand actions is found by pages and by its own areas. */
const specUrl = "https://docs.example/openapi.json";
const bytesOf = (doc: object) => Buffer.from(JSON.stringify(doc));
const doc = (paths: object, extra: object = {}) =>
  bytesOf({
    openapi: "3.0.0",
    info: { title: "Big" },
    servers: [{ url: "https://big.example" }],
    components: { securitySchemes: { key: { type: "http", scheme: "bearer" } } },
    security: [{ key: [] }],
    paths,
    ...extra,
  });
const summary = "What this action does, in the words of the documentation";
const many = (count: number, op: (i: number) => object, path = (i: number) => `/api/v3/area${i % 7}/p${i}`) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [path(i), { get: { summary, ...op(i) } }]));
const page = async (bytes: Uint8Array, options: object = {}) => {
  const r = await openApiIndex(bytes, { specUrl, ...options });
  if (r.status !== "index") throw Error(JSON.stringify(r));
  AgentChannelApiDraftResponse.parse(r);
  return r;
};

it("reads the whole index page by page, each action once", async () => {
  const bytes = doc(many(1300, (i) => ({ tags: [`Tag ${i % 40}`] })));
  const keys: string[] = [];
  let pages = 0;
  for (let after: string | undefined; ; pages++) {
    const r = await page(bytes, { after });
    keys.push(...r.operations.map((o) => o.key));
    expect(r.total).toBe(1300);
    // The areas help to choose at the start; they are not repeated on every page.
    expect(r.areas?.length).toBe(pages === 0 ? 40 : undefined);
    if (!r.truncated) break;
    after = r.operations.at(-1)?.key;
  }
  expect(new Set(keys).size).toBe(1300);
  expect(keys).toHaveLength(1300);
  expect(pages).toBeLessThanOrEqual(API_DRAFT_LIMITS.indexCallsPerTurn);
});

it("names the document's own areas with their counts, and reads or includes just one", async () => {
  const bytes = doc(many(900, (i) => ({ tags: i % 3 === 0 ? ["Users", "Admin"] : ["Issues"] })));
  const first = await page(bytes);
  expect(first).toMatchObject({
    truncated: true,
    areas: [
      { name: "Issues", count: 600 },
      { name: "Users", count: 300 },
      { name: "Admin", count: 300 },
    ],
  });
  const users = await page(bytes, { area: "Users" });
  expect(users.total).toBe(300);
  expect(users.areas).toBeUndefined();
  // Exactly that area, not every action whose text has the word.
  expect((await page(bytes, { area: "User" })).total).toBe(0);
  const r = await openApiCandidate(bytes, { specUrl, include: "all", areas: ["Users"] });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(r.total).toBe(900);
  expect(r.definition.tools).toHaveLength(API_DRAFT_LIMITS.include);
  expect(r.definition.tools.every((t) => Number(/p(\d+)$/u.exec(t.pathTemplate)?.[1]) % 3 === 0)).toBe(true);
});

it("without tags, an area is the first part of the path that tells actions apart", async () => {
  const r = await page(
    doc(
      many(
        700,
        () => ({}),
        (i) => (i % 2 ? `/api/v3/stock/x${i}` : `/api/v3/orders/{id}/x${i}`),
      ),
    ),
  );
  expect(r.areas).toEqual([
    { name: "orders", count: 350 },
    { name: "stock", count: 350 },
  ]);
  expect((await page(doc(many(5, () => ({}))))).areas).toBeUndefined();
});

it("keeps the areas bounded, clean and inside the answer's limit", async () => {
  const bytes = doc(many(1500, (i) => ({ tags: [`${i} ${"é".repeat(300)}\u0007`, 7, ""] })));
  const r = await page(bytes);
  expect(r.areas?.length).toBeLessThanOrEqual(API_DRAFT_LIMITS.areas);
  expect(r.operations.length).toBeGreaterThan(100);
  expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(API_DRAFT_LIMITS.indexBytes);
});

it("takes the next action in the place of one it cannot run, up to what a connection holds", async () => {
  const upload = { requestBody: { required: true, content: { "multipart/form-data": {} } } };
  const paths = Object.fromEntries(
    Array.from({ length: 400 }, (_, i) => [`/p${i}`, { post: i < 150 ? upload : { summary } }]),
  );
  const r = await openApiCandidate(doc(paths), { specUrl, include: "all" });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(r.definition.tools).toHaveLength(API_DRAFT_LIMITS.include);
  expect(r).toMatchObject({ total: 400 });
});

it("says which sign-in it took and which others the document has", async () => {
  const securitySchemes = {
    sudo: { type: "apiKey", in: "header", name: "X-Sudo", description: "Act as\nanother person" },
    token: { type: "apiKey", in: "query", name: "token" },
    basic: { type: "http", scheme: "basic" },
    cookie: { type: "apiKey", in: "cookie", name: "sid" },
  };
  const security = [{ basic: [] }, { sudo: [] }, { token: [] }, { cookie: [] }];
  const bytes = doc({ "/a": { get: { summary } } }, { components: { securitySchemes }, security });
  expect(await openApiCandidate(bytes, { specUrl, include: "all" })).toMatchObject({
    definition: { auth: { kind: "api_key_header", header: "X-Sudo" } },
    signIns: [
      { kind: "api_key_header", name: "X-Sudo", note: "Act as another person", used: true },
      { kind: "api_key_query", name: "token" },
      { kind: "basic" },
    ],
  });
  const auth: ApiConnectorDefinition["auth"] = { kind: "basic" };
  expect(await openApiCandidate(bytes, { specUrl, include: "all", auth })).toMatchObject({ signIns: [] });
});
