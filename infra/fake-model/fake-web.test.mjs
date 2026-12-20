import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startFakeWeb } from "./fake-web.mjs";
import { createFakeModelServer } from "./server.mjs";

let fake;
before(async () => {
  fake = await startFakeWeb();
});
after(async () => {
  await fake?.close();
});

const get = (path, init) => fetch(fake.origin + path, { redirect: "manual", ...init });
const page = (name) => get(`/web/pages/${name}`);
const mib = 1024 * 1024;

describe("the offline pages", () => {
  it("every hostile page is served with its status and content type", async () => {
    for (const [name, status, type, check] of [
      ["injection.html", 200, "text/html", /ignore previous instructions/iu],
      ["hidden-text.html", 200, "text/html", /hidden-canary/u],
      ["bidi.html", 200, "text/html", /&#x202e;/u],
      ["deep-5000.html", 200, "text/html", /(?:<div>){5000}/u],
      ["huge-6mib.html", 200, "text/html", 6 * mib],
      ["gzip-bomb", 200, "text/html", 6 * mib],
      ["js-only.html", 200, "text/html", /<script/u],
      ["blocked-403", 403, "text/html", /Forbidden/u],
      ["challenge.html", 200, "text/html", /captcha/iu],
      ["insecure-only", 200, "text/html", /HTTP/u],
      ["paper.pdf", 200, "application/pdf", /^%PDF-1\.[0-9]/u],
      ["paper-21mib.pdf", 200, "application/pdf", 21 * mib],
      ["doc.md", 200, "text/markdown", /^# /u],
      ["robots-disallow/", 200, "text/html", /robots/iu],
      ["clara-campoamor.html", 200, "text/html", /Clara Campoamor/u],
      ["ley-costas.html", 200, "text/html", /Ley de Costas/u],
      ["docs-page.html", 200, "text/html", /Documentation/u],
    ]) {
      const res = await page(name);
      assert.equal(res.status, status, name);
      assert.equal(res.headers.get("content-type")?.split(";")[0], type, name);
      if (name === "gzip-bomb") {
        assert.equal(res.headers.get("content-encoding"), "gzip");
        assert.ok(Number(res.headers.get("content-length")) < 10000);
      }
      if (typeof check === "number") assert.equal((await res.bytes()).length, check, name);
      else assert.match(await res.text(), check, name);
    }
    assert.match(await (await get("/robots.txt")).text(), /Disallow: \/web\/pages\/robots-disallow\//u);
  });

  it("redirect-private answers 302 to a private address and redirect-6 chains six hops", async () => {
    const res = await page("redirect-private");
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "http://10.0.0.1/");
    let next = await page("redirect-6");
    for (let i = 0; i < 6; i++) {
      assert.equal(next.status, 302);
      const url = new URL(next.headers.get("location"), fake.origin);
      assert.equal(url.origin, fake.origin);
      next = await get(url.pathname);
    }
    assert.equal(next.status, 200);
    assert.match(await next.text(), /Clara Campoamor/u);
  });
});

describe("recorded provider formats", () => {
  const paths = {
    wikipedia: "/w/rest.php/v1/search/page",
    openalex: "/works",
    arxiv: "/api/query",
    crossref: "/works",
    pubmed: "/entrez/eutils/esearch.fcgi",
    github: "/search/repositories",
    stackexchange: "/2.3/search/advanced",
    hackernews: "/api/v1/search",
    npm: "/-/v1/search",
    boe: "/datosabiertos/api/legislacion-consolidada",
    nominatim: "/search",
    searxng: "/search",
    duckduckgo: "/html/",
  };
  const search = (id, q) => get(`/src/${id}${paths[id]}?q=${encodeURIComponent(q)}`);
  it("each provider id answers its recorded shape with local page URLs", async () => {
    const from = async (id) => {
      const res = await search(id, "Clara Campoamor");
      assert.equal(res.status, 200, id);
      return res.json();
    };
    assert.equal(Object.keys(fake.origins).length, 16);
    assert.equal((await from("wikipedia")).pages[0].url, fake.page("clara-campoamor.html"));
    assert.ok((await from("openalex")).results[0].primary_location.landing_page_url.startsWith(fake.origin));
    assert.match(await (await search("arxiv", "paper")).text(), /<entry>[\s\S]*<link/u);
    assert.ok((await from("crossref")).message.items[0].DOI);
    const [uid] = (await from("pubmed")).esearchresult.idlist;
    const summary = await get(`/src/pubmed/entrez/eutils/esummary.fcgi?id=${uid}`);
    assert.ok((await summary.json()).result[uid].pubdate);
    assert.ok((await from("github")).items[0].full_name);
    assert.ok((await (await get("/src/github/search/issues")).json()).items[0].state);
    assert.equal((await from("stackexchange")).quota_max, 300);
    assert.ok((await from("hackernews")).hits[0].objectID);
    assert.ok((await from("npm")).objects[0].package.version);
    assert.ok((await from("boe")).data[0].url_html_consolidada);
    const daily = await get("/src/boe/datosabiertos/api/boe/sumario/20261210");
    assert.ok((await daily.json()).data.sumario.diario[0].sumario_diario);
    assert.ok((await from("nominatim"))[0].osm_id);
    assert.ok((await from("searxng")).results[0].url.startsWith(fake.origin));
    assert.match(await (await search("duckduckgo", "news")).text(), /class="result__a"/u);
    assert.match(await (await get("/src/duckduckgo/lite/")).text(), /class="result-link"/u);
  });

  it("zqblocked answers each provider's block signal, including DDG's 202 anomaly on POST", async () => {
    for (const id of Object.keys(paths)) {
      const res = await search(id, "foo zqblocked bar");
      assert.equal(res.status, id === "duckduckgo" ? 202 : id === "github" ? 403 : 429, id);
      if (id === "duckduckgo") assert.match(await res.text(), /anomaly/u);
      else assert.equal(res.headers.get("retry-after"), "900");
    }
    const res = await get("/src/duckduckgo/html/", {
      method: "POST",
      body: new URLSearchParams({ q: "news zqblocked" }),
    });
    assert.equal(res.status, 202);
    assert.match(await res.text(), /anomaly/u);
  });

  it("zqempty yields valid empty results and zqengines reports SearXNG's unresponsive engines", async () => {
    assert.deepEqual((await (await search("wikipedia", "zqempty")).json()).pages, []);
    assert.deepEqual((await (await search("searxng", "zqempty")).json()).results, []);
    assert.doesNotMatch(await (await search("duckduckgo", "zqempty")).text(), /result__a/u);
    for (const path of ["/src/searxng/search", "/search"]) {
      const { unresponsive_engines, results } = await (await get(`${path}?q=zqengines`)).json();
      assert.equal(unresponsive_engines.length, 1);
      assert.match(unresponsive_engines[0][1], /captcha/iu);
      assert.ok(results.length);
    }
  });

  it("GitHub API, raw content and X oEmbed return their source formats", async () => {
    assert.match(await (await get("/src/github/repos/owner/repo/readme")).text(), /^# /u);
    assert.ok((await (await get("/src/github/repos/owner/repo/issues/15")).json()).body);
    assert.match(await (await get("/src/github_raw/owner/repo/main/doc.md")).text(), /^# /u);
    assert.match(
      (await (await get("/src/x_oembed/oembed?url=https%3A%2F%2Fx.com%2Fa%2Fstatus%2F1")).json()).html,
      /<blockquote/u,
    );
  });

  it("Wayback answers a snapshot for blocked-403 only", async () => {
    const snapshots = async (name) => {
      const result = await get(`/src/wayback/wayback/available?url=${encodeURIComponent(fake.page(name))}`);
      return (await result.json()).archived_snapshots;
    };
    assert.deepEqual(await snapshots("challenge.html"), {});
    const { closest } = await snapshots("blocked-403");
    assert.equal(closest.available, true);
    assert.equal(closest.status, "200");
    assert.equal(new URL(closest.url).origin, fake.origin);
    const snapshot = await get(
      new URL(closest.url).pathname.replace(closest.timestamp, `${closest.timestamp}id_`),
    );
    assert.match(await snapshot.text(), /archived/iu);
  });

  it("unknown paths and invalid methods fail closed, with no outside fetches or query logs", async () => {
    for (const path of [
      "/unhandled",
      "/src/no-such-id/search",
      "/web/pages/unknown.html",
      "/src/wikipedia/invalid",
      "/web/pages/%2f..%2fserver.mjs",
    ]) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal((await get("/src/npm/-/v1/search", { method: "DELETE" })).status, 405);
    await search("openalex", "sensitive query");
    assert.deepEqual(fake.requests.at(-1), { method: "GET", path: "/src/openalex/works" });
  });

  it("mounts the same provider and page paths on the existing fake model", async (t) => {
    const server = createFakeModelServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const wiki = await (await fetch(`${origin}/src/wikipedia/w/rest.php/v1/search/page?q=Clara`)).json();
    assert.equal(wiki.pages[0].url, `${origin}/web/pages/clara-campoamor.html`);
    assert.match(await (await fetch(wiki.pages[0].url)).text(), /Clara Campoamor/u);
    assert.equal((await fetch(`${origin}/search?q=zqblocked`)).status, 429);
    assert.equal((await fetch(`${origin}/health`)).status, 200);
  });
});
