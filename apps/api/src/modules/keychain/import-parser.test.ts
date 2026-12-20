import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysCanaries } from "../../testing-keys";
import { previewImport, withSelectedLogins } from "./import-parser";

const file = (doc: unknown) => Buffer.from(JSON.stringify(doc));
const user = randomUUID();
const document = (...items: unknown[]) => file({ encrypted: false, folders: [], items });

it("shows only ordinals, an eligible origin and fixed reasons while binding selected material to its row", async () => {
  const c = keysCanaries();
  const login = {
    username: c.values.username,
    password: c.values.password,
    uris: [{ match: null, uri: "https://PORTAL.example:443" }],
  };
  const supported = { type: 1, name: c.values.input, notes: c.values.hidden, login };
  const input = document(
    supported,
    supported,
    { ...supported, login: { ...login, uris: [...login.uris, { uri: "https://second.example" }] } },
    { ...supported, login: { ...login, totp: c.values.configuration } },
    { ...supported, fields: [{ name: c.values.input }] },
    { type: 4, name: c.values.input },
  );
  const rows = await previewImport(user, input);
  c.assertClean(rows);
  expect(rows).toEqual([
    { ordinal: 1, origin: "https://portal.example" },
    { ordinal: 2, origin: "https://portal.example" },
    { ordinal: 3, reason: "origin" },
    { ordinal: 4, reason: "factor" },
    { ordinal: 5, reason: "unsupported" },
    { ordinal: 6, reason: "unsupported" },
  ]);
  const count = await withSelectedLogins(user, input, [2], async (entries) => {
    expect(entries).toHaveLength(1);
    expect(entries[0]?.ordinal).toBe(2);
    expect(entries[0]?.username === login.username && entries[0]?.password === login.password).toBe(true);
    c.assertClean(Object.keys(entries[0] ?? {}));
    return entries.length;
  });
  expect(count).toBe(1);
  for (const bad of [[], [3], [1, 1], [7], [0]])
    await expect(withSelectedLogins(user, input, bad, async () => 0)).rejects.toThrow();
});
it("rejects encrypted, organizational, unknown and ambiguous documents before any public rows", async () => {
  const ok = { encrypted: false, items: [] };
  const header = '{"encrypted":false,"items":[]}';
  for (const input of [
    file({ ...ok, encrypted: true }),
    file({ ...ok, version: 2 }),
    file({ ...ok, organizationId: randomUUID() }),
    document({ type: 1, organizationId: randomUUID() }),
    file({ ...ok, collections: [] }),
    file({ items: [] }),
    Buffer.from('{"encrypted":false,"items":[],"\\u0069tems":[]}'),
    Buffer.from('{"encrypted":false,"items":[{"name":"a","name":"b"}]}'),
    Buffer.from(`${header}[]`),
    Buffer.from(header.slice(0, -1)),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('{"encrypted":false,"items":[{"notes":"\\ud800"}]}'),
  ]) {
    await expect(previewImport(user, input)).rejects.toThrow("Unable to read this export.");
  }
});
it("rejects ambiguous destinations and inputs without adopting a fallback identity", async () => {
  const valid = { uris: [{ uri: "https://portal.example" }], username: "test", password: "synthetic" };
  const rows = await previewImport(
    user,
    document(
      ...[
        { ...valid, username: " test " },
        { ...valid, password: "" },
        { ...valid, username: null },
        { ...valid, uris: [{ uri: "https://a.test/sensitive" }] },
        { ...valid, uris: [{ uri: "https://user@a.test" }] },
        { ...valid, uris: [{ uri: "https://bu\u0308cher.example:8443/" }] },
      ].map((login) => ({ type: 1, login })),
    ),
  );
  expect(rows.filter((r) => "origin" in r)).toEqual([
    { ordinal: 6, origin: "https://xn--bcher-kva.example:8443" },
  ]);
});
