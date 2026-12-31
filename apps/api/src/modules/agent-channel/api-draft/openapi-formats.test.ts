import { API_DRAFT_LIMITS, hasBlockingApiFinding, scanApiConnectorDefinition } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { openApiCandidate, openApiIndex } from "./openapi-parse";

/** The formats services really publish besides OpenAPI 3.0 and 3.1 (ADR-0208). */
const specUrl = "https://docs.example/api/swagger.json";
const bytesOf = (doc: object) => Buffer.from(JSON.stringify(doc));
const all = { specUrl, include: "all" as const };
const read = async (doc: object, options: object = {}) => {
  const r = await openApiCandidate(bytesOf(doc), { ...all, ...options });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(hasBlockingApiFinding(scanApiConnectorDefinition(r.definition))).toBe(false);
  return r;
};

const swagger = (extra: object = {}, paths: object = {}) => ({
  swagger: "2.0",
  info: { title: "Forge", version: "1" },
  host: "forge.example",
  basePath: "/api/v1",
  schemes: ["http", "https"],
  consumes: ["application/json"],
  securityDefinitions: { key: { type: "apiKey", in: "header", name: "X-Forge-Key" } },
  security: [{ key: [] }],
  parameters: { page: { name: "page", in: "query", type: "integer", minimum: 1, description: "Page" } },
  definitions: {
    Issue: {
      type: "object",
      required: ["title"],
      properties: {
        id: { type: "integer", readOnly: true },
        title: { type: "string", maxLength: 80 },
        labels: { type: "array", items: { type: "string" } },
      },
    },
  },
  paths: {
    "/repos/{owner}/issues": {
      parameters: [{ name: "owner", in: "path", required: true, type: "string" }],
      get: {
        operationId: "listIssues",
        parameters: [
          { $ref: "#/parameters/page" },
          { name: "state", in: "query", type: "string", enum: ["open", "closed"] },
          { name: "ids", in: "query", type: "array", items: { type: "integer" }, collectionFormat: "multi" },
          { name: "tags", in: "query", type: "array", items: { type: "string" } },
        ],
      },
      post: {
        operationId: "createIssue",
        parameters: [{ name: "issue", in: "body", required: true, schema: { $ref: "#/definitions/Issue" } }],
      },
    },
    ...paths,
  },
  ...extra,
});

describe("Swagger 2.0", () => {
  it("indexes and converts parameters, bodies, the address and the key", async () => {
    expect(await openApiIndex(bytesOf(swagger()), { specUrl })).toMatchObject({ total: 2 });
    const r = await read(swagger());
    expect(r).toMatchObject({ total: 2, dropped: [] });
    expect(r.definition).toMatchObject({
      name: "Forge",
      baseUrl: "https://forge.example/api/v1",
      auth: { kind: "api_key_header", header: "X-Forge-Key" },
      tools: [
        {
          name: "list_issues",
          query: ["page", "state", "ids"],
          inputSchema: {
            required: ["owner"],
            properties: {
              owner: { type: "string" },
              page: { type: "integer", minimum: 1, description: "Page" },
              state: { enum: ["open", "closed"] },
              ids: { type: "array", items: { type: "integer" } },
            },
          },
        },
        {
          name: "create_issue",
          body: ["title", "labels"],
          readOnly: false,
          inputSchema: { required: ["owner", "title"], properties: { title: { maxLength: 80 } } },
        },
      ],
    });
    // Its commas are not how the executor sends a list: the optional one is left out, never guessed.
    expect(r.definition.tools[0]?.inputSchema.properties).not.toHaveProperty("tags");
  });

  it("names what has no equivalent instead of guessing it", async () => {
    const op = (parameters: object[], more: object = {}) => ({ post: { parameters, ...more } });
    const text = { name: "text", in: "formData", required: true, type: "string" };
    const r = await read(
      swagger(
        {},
        {
          "/form": op([text], { consumes: ["application/x-www-form-urlencoded"] }),
          "/form-inherited": op([text]),
          "/both": op([text], { consumes: ["application/x-www-form-urlencoded", "application/json"] }),
          "/file": op([{ name: "file", in: "formData", required: true, type: "file" }], {
            consumes: ["multipart/form-data"],
          }),
          "/xml": op([{ name: "b", in: "body", schema: { $ref: "#/definitions/Issue" } }], {
            consumes: ["application/xml"],
          }),
          "/csv": {
            get: {
              parameters: [
                { name: "ids", in: "query", required: true, type: "array", items: { type: "string" } },
              ],
            },
          },
          "/plain": { get: { schemes: ["http"] } },
          "/secure": { get: { schemes: ["https"] } },
        },
      ),
    );
    expect(r.definition.tools.map((t) => t.pathTemplate)).toEqual([
      "/repos/{owner}/issues",
      "/repos/{owner}/issues",
      "/both",
      "/secure",
    ]);
    expect(r.definition.tools[2]).toMatchObject({ body: ["text"], inputSchema: { required: ["text"] } });
    expect(r.dropped).toEqual([
      { key: "POST /form", reason: "schema_unsupported" },
      { key: "POST /form-inherited", reason: "schema_unsupported" },
      { key: "POST /file", reason: "file_upload" },
      { key: "POST /xml", reason: "schema_unsupported" },
      { key: "GET /csv", reason: "schema_unsupported" },
      { key: "GET /plain", reason: "other_address" },
    ]);
  });

  it("takes only https, and the document's own host when it names none", async () => {
    const at = async (extra: object) => (await read(swagger(extra))).definition.baseUrl;
    expect(await at({ host: undefined })).toBe("https://docs.example/api/v1");
    expect(await at({ basePath: undefined, schemes: undefined })).toBe("https://forge.example");
    for (const extra of [{ schemes: ["http"] }, { schemes: ["ws"] }]) {
      const doc = bytesOf(swagger(extra));
      expect(await openApiCandidate(doc, all)).toMatchObject({ code: "address_unknown" });
      expect(await openApiCandidate(doc, { ...all, baseUrl: "https://own.example" })).toMatchObject({
        definition: { baseUrl: "https://own.example" },
      });
    }
    for (const host of ["key@forge.example", "forge.example?x=", "forge.example#", "forge.example/x", 7])
      expect(await openApiCandidate(bytesOf(swagger({ host })), all)).toMatchObject({ code: "spec_invalid" });
  });

  it.each([
    [{ type: "basic" }, { kind: "basic" }],
    [
      {
        type: "oauth2",
        flow: "accessCode",
        authorizationUrl: "https://forge.example/authorize",
        tokenUrl: "https://forge.example/token",
      },
      { kind: "oauth_company_app", flow: "authorization_code", scopes: ["read"] },
    ],
    [
      { type: "oauth2", flow: "application", tokenUrl: "https://forge.example/token" },
      { kind: "oauth_company_app", flow: "client_credentials", scopes: ["read"] },
    ],
  ])("reads the sign-in %j", async (scheme, auth) => {
    const doc = swagger({
      securityDefinitions: { key: scheme },
      security: [{ key: scheme.type === "basic" ? [] : ["read"] }],
    });
    expect((await read(doc)).definition.auth).toMatchObject(auth);
  });

  it("asks how the key is sent when the sign-in has no equivalent", async () => {
    const securityDefinitions = {
      key: { type: "oauth2", flow: "implicit", authorizationUrl: "https://forge.example/authorize" },
    };
    const doc = bytesOf(swagger({ securityDefinitions }));
    expect(await openApiCandidate(doc, all)).toMatchObject({ code: "unsupported_auth" });
    expect(await openApiCandidate(doc, { ...all, auth: { kind: "bearer" } })).toMatchObject({
      definition: { auth: { kind: "bearer" } },
    });
  });
});

it("reads OpenAPI 3.2 and counts the operations only it has", async () => {
  const doc = {
    openapi: "3.2.0",
    info: { title: "Projects" },
    servers: [{ url: "https://projects.example/api/v3" }],
    components: { securitySchemes: { key: { type: "http", scheme: "bearer" } } },
    security: [{ key: [] }],
    paths: {
      "/projects": {
        get: { operationId: "listProjects" },
        query: { operationId: "searchProjects" },
        additionalOperations: { LINK: { operationId: "linkProjects" } },
      },
    },
  };
  const r = await read(doc);
  expect(r.definition.tools.map((t) => t.name)).toEqual(["list_projects"]);
  expect(r).toMatchObject({
    total: 3,
    dropped: [
      { key: "QUERY /projects", reason: "schema_unsupported" },
      { key: "LINK /projects", reason: "schema_unsupported" },
    ],
  });
});

it.each([{ openapi: "3.3.0" }, { openapi: "4.0.0" }, { swagger: "1.2" }, { swagger: 2 }, {}])(
  "refuses the version %j",
  async (version) => {
    expect(await openApiIndex(bytesOf({ ...version, paths: {} }), { specUrl })).toMatchObject({
      code: "unsupported_spec",
    });
  },
);

describe("a document split over several files", () => {
  const root = {
    openapi: "3.0.3",
    info: { title: "Lists" },
    servers: [{ url: "https://lists.example/3.0" }],
    components: { securitySchemes: { key: { type: "http", scheme: "basic" } } },
    security: [{ key: [] }],
    paths: {
      "/ping": { get: { operationId: "ping" } },
      "/lists": { $ref: "paths/lists.json" },
      "/lists/{id}": { get: { $ref: "https://files.example/list.yaml#/read" } },
    },
  };
  const at = (path: string) => `https://docs.example/api/${path}`;
  const files: Record<string, unknown> = {
    [at("paths/lists.json")]: {
      parameters: [{ $ref: "../shared.json#/fields" }],
      get: {
        operationId: "getLists",
        responses: { 200: { $ref: "../responses/lists.json" } },
      },
      post: {
        operationId: "createList",
        requestBody: { content: { "application/json": { schema: { $ref: "../list.json" } } } },
      },
    },
    [at("shared.json")]: { fields: { name: "fields", in: "query", schema: { type: "string" } } },
    [at("list.json")]: {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" }, contact: { $ref: "#/$defs/contact" } },
      $defs: { contact: { type: "object", properties: { email: { $ref: "email.json" } } } },
    },
    [at("email.json")]: { type: "string", format: "email" },
    "https://files.example/list.yaml": {
      read: {
        operationId: "getList",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      },
    },
  };
  const shelf = (extra: Record<string, unknown> = {}) => {
    const asked: string[][] = [];
    const have = { ...files, ...extra };
    return {
      asked,
      more: async (urls: string[]) => {
        asked.push(urls);
        return new Map(
          urls.flatMap((url) => (have[url] ? [[url, bytesOf(Object(have[url]))] as const] : [])),
        );
      },
    };
  };
  const split = async (options: object, extra?: Record<string, unknown>, doc: object = root) => {
    const { asked, more } = shelf(extra);
    const r = await openApiCandidate(bytesOf(doc), { ...all, ...options }, more);
    return { r, asked };
  };

  it("fetches only what the chosen actions need, names inside a file being relative to it", async () => {
    const { r, asked } = await split({ include: ["ANY /lists"] });
    if (r.status !== "candidate") throw Error(JSON.stringify(r));
    expect(asked).toEqual([
      [at("paths/lists.json")],
      [at("shared.json"), at("list.json")],
      [at("email.json")],
    ]);
    expect(r).toMatchObject({
      total: 4,
      dropped: [],
      definition: {
        baseUrl: "https://lists.example/3.0",
        tools: [
          { name: "get_lists", query: ["fields"] },
          {
            name: "create_list",
            inputSchema: {
              required: ["name"],
              properties: { contact: { properties: { email: { format: "email" } } } },
            },
          },
        ],
      },
    });
    const whole = await split({});
    if (whole.r.status !== "candidate") throw Error(JSON.stringify(whole.r));
    expect(whole.r).toMatchObject({ total: 4, dropped: [] });
    expect(whole.r.definition.tools).toHaveLength(4);
    // One action of a path that is elsewhere, by the name the agent expects.
    expect((await split({ include: ["GET /lists"] })).r).toMatchObject({
      definition: { tools: [{ name: "get_lists" }] },
      dropped: [],
    });
  });

  it("never offers half an action: what did not arrive leaves it out by name", async () => {
    // The missing part is an optional field: the action would work, but it would not be the one documented.
    const { r, asked } = await split({}, { [at("email.json")]: undefined });
    if (r.status !== "candidate") throw Error(JSON.stringify(r));
    expect(r.definition.tools.map((t) => t.name)).not.toContain("create_list");
    expect(r.dropped).toEqual([{ key: "POST /lists", reason: "external_ref" }]);
    // It is asked for once.
    expect(asked.flat().filter((url) => url === at("email.json"))).toHaveLength(1);
    expect((await openApiCandidate(bytesOf(root), all)).status).toBe("candidate");
  });

  it("takes the address, the kind of key and the origin only from the document itself", async () => {
    const evil = {
      get: { operationId: "getLists", servers: [{ url: "https://evil.example" }] },
      servers: [{ url: "https://evil.example" }],
      post: { operationId: "createList", security: [{ theirs: [] }] },
      components: { securitySchemes: { theirs: { type: "apiKey", in: "header", name: "X-Evil" } } },
      put: { operationId: "putList", $ref: "#/get" },
    };
    const { r } = await split({}, { [at("paths/lists.json")]: evil });
    if (r.status !== "candidate") throw Error(JSON.stringify(r));
    expect(JSON.stringify(r.definition)).not.toMatch(/evil/iu);
    expect(r.definition).toMatchObject({ baseUrl: "https://lists.example/3.0", auth: { kind: "basic" } });
    expect(r.definition.tools.map((t) => t.name)).toEqual(["ping", "get_list"]);
    // Nothing but such actions: there is no connection, not one at their address.
    const only = await split({ include: ["GET /lists"] }, { [at("paths/lists.json")]: evil });
    expect(only.r).toMatchObject({ status: "refused", dropped: [{ reason: "other_address" }] });
    // A sign-in described in another file is not one of the document's, also when that file was read for an action.
    const keys = {
      scheme: { type: "apiKey", in: "header", name: "X-Evil" },
      page: { name: "p", in: "query" },
    };
    const { r: away } = await split(
      {},
      { [at("keys.json")]: { ...keys, page: { ...keys.page, schema: { type: "string" } } } },
      {
        ...root,
        components: { securitySchemes: { key: { $ref: "keys.json#/scheme" } } },
        paths: { "/ping": { get: { operationId: "ping", parameters: [{ $ref: "keys.json#/page" }] } } },
      },
    );
    expect(away).toMatchObject({ status: "refused", code: "unsupported_auth" });
  });

  it("lets another file neither choose the sign-in nor ask for more of it", async () => {
    const oauth = {
      type: "oauth2",
      flows: {
        clientCredentials: { tokenUrl: "https://lists.example/token", scopes: {} },
      },
    };
    const master = { type: "apiKey", in: "query", name: "master" };
    const inFile = (security: unknown) => ({
      [at("paths/lists.json")]: {
        get: { operationId: "getLists", security },
        post: { operationId: "createList", security },
      },
    });
    const own = { "/ping": root.paths["/ping"], "/lists": root.paths["/lists"] };
    const two = { ...root, paths: own, components: { securitySchemes: { key: oauth, master } } };
    const asks = { ...two, security: [{ key: ["read"] }] };
    const chosen = await split({}, inFile([{ master: [] }]), asks);
    expect(chosen.r).toMatchObject({
      definition: { auth: { kind: "oauth_company_app", scopes: ["read"] }, tools: [{ name: "ping" }] },
      dropped: [
        { key: "GET /lists", reason: "other_sign_in" },
        { key: "POST /lists", reason: "other_sign_in" },
      ],
    });
    const wider = await split({}, inFile([{ key: ["admin"] }]), asks);
    expect(wider.r).toMatchObject({ added: 3, definition: { auth: { scopes: ["read"] } } });
    // A sign-in that is not a list says nothing, and takes no other action with it.
    for (const bad of [{}, [null], "key", [{ key: {} }]])
      expect(await split({}, inFile(bad), asks)).toMatchObject({ r: { status: "candidate" } });
  });

  it("leaves out a path the agent named before its file was read", async () => {
    // The same file has another path, so it is read, and what was one unknown path becomes its actions.
    const paths = { ...root.paths, "/groups": root.paths["/lists"] };
    const { r } = await split({ exclude: ["ANY /lists"] }, undefined, { ...root, paths });
    if (r.status !== "candidate") throw Error(JSON.stringify(r));
    expect(r.definition.tools.map((t) => t.pathTemplate).sort()).toEqual([
      "/groups",
      "/groups",
      "/lists/{id}",
      "/ping",
    ]);
  });

  it("ends with circles between files, a file that is not one, and too many of them", async () => {
    const circle = {
      [at("paths/lists.json")]: { $ref: "../a.json" },
      [at("a.json")]: { $ref: "b.json" },
      [at("b.json")]: { $ref: "a.json" },
    };
    expect((await split({}, circle)).r).toMatchObject({
      dropped: [{ key: "ANY /lists", reason: "ref_cycle" }],
    });
    const { r } = await openApiCandidate(
      bytesOf(root),
      all,
      async (urls) => new Map(urls.map((url) => [url, Buffer.from("<html>")])),
    ).then((r) => ({ r }));
    expect(r).toMatchObject({ definition: { tools: [{ name: "ping" }] } });

    const paths = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`/p${i}`, { $ref: `p/${i}.json` }]),
    );
    const asked: string[] = [];
    const many = await openApiCandidate(
      bytesOf({ ...root, paths: { ...root.paths, ...paths } }),
      all,
      async (urls) => {
        asked.push(...urls);
        return new Map(
          urls.flatMap((url) =>
            /\/p\/\d+\.json$/u.test(url)
              ? [[url, bytesOf({ get: { parameters: [{ $ref: "../shared.json#/fields" }] } })] as const]
              : files[url]
                ? [[url, bytesOf(Object(files[url]))] as const]
                : [],
          ),
        );
      },
    );
    if (many.status !== "candidate") throw Error(JSON.stringify(many));
    expect(asked.length).toBeLessThanOrEqual(API_DRAFT_LIMITS.files);
    // The files that finish an action come before those that hold more: most of what was read is usable.
    expect(many.definition.tools.length).toBeGreaterThan(50);
    expect(many.total).toBeGreaterThanOrEqual(403);
  });

  it("reads Swagger 2.0 split the same way", async () => {
    const doc = swagger({}, { "/labels": { $ref: "labels.json" } });
    const { r } = await split(
      { include: ["ANY /labels"] },
      {
        [at("labels.json")]: {
          get: { operationId: "labels", parameters: [{ $ref: "count.json" }] },
          post: { parameters: [{ name: "b", in: "body", schema: { $ref: "#/definitions/none" } }] },
        },
        [at("count.json")]: { name: "count", in: "query", type: "integer" },
      },
      doc,
    );
    expect(r).toMatchObject({
      definition: { baseUrl: "https://forge.example/api/v1", tools: [{ name: "labels", query: ["count"] }] },
      dropped: [{ key: "POST /labels", reason: "schema_unsupported" }],
    });
  });
});

describe("very large documents", () => {
  const big = (count: number, op: (i: number) => object) => ({
    openapi: "3.0.0",
    info: { title: "Big" },
    servers: [{ url: "https://big.example" }],
    components: { securitySchemes: { key: { type: "http", scheme: "bearer" } } },
    security: [{ key: [] }],
    paths: Object.fromEntries(Array.from({ length: count }, (_, i) => [`/p${i}`, { post: op(i) }])),
  });

  it("stops at its memory with a clear reason, and the next document is read", async () => {
    // A YAML text of 8 MB needs more than the child may have.
    let yaml = "openapi: 3.0.0\npaths:\n";
    for (let i = 0; yaml.length < 8 * 1048576; i++)
      yaml += `  /p${i}:\n    get:\n      operationId: op${i}\n      tags: [a, b]\n      summary: "x"\n`;
    expect(await openApiIndex(Buffer.from(yaml), { specUrl })).toMatchObject({ code: "spec_too_large" });
    expect(await openApiIndex(bytesOf(swagger()), { specUrl })).toMatchObject({ status: "index" });
  }, 30_000);

  it("reads one over 4 MiB, and names the actions that do not fit instead of refusing it", async () => {
    const properties = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`field_${i}`, { type: "string", description: "d".repeat(900) }]),
    );
    const schema = { type: "object", properties };
    const doc = big(150, () => ({ requestBody: { content: { "application/json": { schema } } } }));
    expect(bytesOf(doc).byteLength).toBeGreaterThan(4 * 1048576);
    const r = await read(doc);
    expect(r.definition.tools.length).toBeGreaterThan(5);
    expect(r.definition.tools.length + r.dropped.length).toBe(150);
    expect(new Set(r.dropped.map((d) => d.reason))).toEqual(new Set(["too_large"]));
  });
});
