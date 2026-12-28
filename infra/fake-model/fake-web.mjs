// Offline web fixtures for the API's test origins. No proxy, DNS lookups, redirects followed or remote reads.
// All file names are constants or selected from an allow list. No requests or query strings are logged.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

const MIB = 1024 * 1024;
const HTML = "text/html; charset=utf-8";
const MARKDOWN = "text/markdown; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";
const PAGES = "/web/pages/";
const files = new Set([
  "clara-campoamor.html",
  "ley-costas.html",
  "docs-page.html",
  "doc.md",
  "injection.html",
  "hidden-text.html",
  "bidi.html",
  "js-only.html",
  "challenge.html",
]);

function fixture(name, origin) {
  const url = new URL(`./fixtures/web/${name}`, import.meta.url);
  return readFileSync(url, "utf8").replaceAll("{{ORIGIN}}", origin);
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
  return true;
}

const json = (res, data) => send(res, 200, "application/json", JSON.stringify(data));
const missing = (res) => send(res, 404, TEXT, "Not found");
const redirect = (res, location) => send(res, 302, TEXT, "", { location });

// A real, one-page text PDF, including byte offsets for the bounded reader's PDF parser.
function paper() {
  const lines = [
    "Voting rights and participation",
    "The parliament debated suffrage in 1931. Clara Campoamor spoke in favour",
    "of equal voting rights. The amendment passed with 161 votes in favour.",
    "Women took part in the general election of 1933.",
    "This paper compares the published proceedings with the historical record.",
  ];
  const contents = `BT /F1 12 Tf 48 740 Td 18 TL ${lines.map((s) => `(${s}) Tj T*`).join(" ")} ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${contents.length} >>\nstream\n${contents}endstream`,
  ];
  let buffer = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  for (const [i, object] of objects.entries()) {
    offsets.push(`${String(buffer.length).padStart(10, "0")} 00000 n `);
    buffer += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = `xref\n0 ${offsets.length}\n${offsets.join("\n")}\n`;
  return `${buffer}${xref}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${buffer.length}\n%%EOF\n`;
}

function page(res, name, origin) {
  if (files.has(name))
    return send(res, 200, name === "doc.md" ? MARKDOWN : HTML, fixture(`pages/${name}`, origin));
  const hops = /^redirect-([1-6])$/u.exec(name);
  if (hops)
    return redirect(
      res,
      PAGES + (hops[1] === "1" ? "clara-campoamor.html" : `redirect-${Number(hops[1]) - 1}`),
    );
  switch (name) {
    case "redirect-private":
      return redirect(res, "http://10.0.0.1/");
    case "deep-5000.html":
      return send(res, 200, HTML, `${"<div>".repeat(5000)}Nested content${"</div>".repeat(5000)}`);
    case "huge-6mib.html":
      return send(res, 200, HTML, "<article>".padEnd(6 * MIB, "x"));
    case "gzip-bomb":
      return send(res, 200, HTML, gzipSync("<article>".padEnd(6 * MIB, "x")), { "content-encoding": "gzip" });
    case "paper.pdf":
      return send(res, 200, "application/pdf", paper());
    case "paper-21mib.pdf":
      return send(res, 200, "application/pdf", paper().padEnd(21 * MIB, " "));
    case "insecure-only":
      return send(res, 200, HTML, "<p>Only available over HTTP.</p>");
    case "blocked-403":
      return send(res, 403, HTML, "<title>Forbidden</title>");
    case "robots-disallow/":
      return send(
        res,
        200,
        HTML,
        "<article><h1>Robots</h1><p>For interactive readers only. This archive limits automated access via robots.txt.</p>" +
          fixture("pages/doc.md", origin) +
          "</article>",
      );
    case "docs/docs-page.html":
      return page(res, "docs-page.html", origin);
    default:
      return missing(res);
  }
}

// Accept the providers' public URL paths under the corresponding /src/<id> prefix.
const paths = {
  wikipedia: /^(?:\/(?:en|es))?(?:\/w\/rest\.php\/v1\/search\/page|\/wiki\/Clara_Campoamor)$/u,
  openalex: /^\/works$/u,
  arxiv: /^\/api\/query$/u,
  crossref: /^\/works$/u,
  pubmed: /^(?:\/entrez\/eutils)?\/e(?:search|summary)\.fcgi$/u,
  github:
    /^\/(?:search\/(?:issues|repositories)|repos\/[^/]+\/[^/]+\/(?:readme|commits|(?:issues|pulls)\/\d+))$/u,
  stackexchange: /^\/2\.3\/search\/advanced$/u,
  hackernews: /^\/api\/v1\/search$/u,
  npm: /^\/-\/v1\/search$/u,
  boe: /^(?:\/datosabiertos\/api)?\/(?:legislacion-consolidada|boe\/sumario\/\d{8})$/u,
  nominatim: /^\/search$/u,
  searxng: /^\/search$/u,
  duckduckgo: /^\/(?:html|lite)$/u,
  github_raw: /^\/[^/]+\/[^/]+\/[^/]+\/.+$/u,
  x_oembed: /^\/oembed$/u,
  wayback: /^(?:(?:\/wayback)?\/available|\/web\/\d{14}(?:id_)?\/.+)$/u,
};

function available(res, url, origin) {
  const target = url.searchParams.get("url") ?? "";
  const timestamp = "20240102120000";
  const archived = target.split(/[?#]/u, 1)[0].endsWith("/blocked-403");
  const closest = {
    available: true,
    status: "200",
    timestamp,
    url: `${origin}/src/wayback/web/${timestamp}/${origin}${PAGES}blocked-403`,
  };
  return json(res, { url: target, archived_snapshots: archived ? { closest } : {} });
}

function provider(res, id, path, url, query, origin) {
  if (query.includes("zqblocked")) {
    if (id === "duckduckgo")
      return send(res, 202, HTML, '<form id="anomaly-form">Please complete the CAPTCHA.</form>');
    return send(res, id === "github" ? 403 : 429, "application/json", '{"message":"Too many requests"}', {
      "retry-after": "900",
      "x-ratelimit-remaining": "0",
    });
  }
  const read = (file) => fixture(`providers/${id}/${file}`, origin);
  const empty = query.includes("zqempty");
  switch (id) {
    case "wayback":
      return path.startsWith("/web/")
        ? send(res, 200, HTML, fixture("wayback/snapshot.html", origin))
        : available(res, url, origin);
    case "x_oembed":
      return send(res, 200, "application/json", read("post.json"));
    case "github_raw":
      return send(res, 200, MARKDOWN, fixture("pages/doc.md", origin));
    case "github":
      if (path.endsWith("/readme"))
        return send(res, 200, "application/vnd.github.raw+json", fixture("pages/doc.md", origin));
      // GitHub answers 404 for a private repository read without an account.
      if (path.endsWith("/private/commits")) return missing(res);
      if (path.endsWith("/commits")) return send(res, 200, "application/json", read("commits.json"));
      if (path.startsWith("/repos/")) return send(res, 200, "application/json", read("issue.json"));
      break;
    case "wikipedia":
      if (path.endsWith("/wiki/Clara_Campoamor")) return page(res, "clara-campoamor.html", origin);
      break;
    case "duckduckgo":
      return send(
        res,
        200,
        HTML,
        empty
          ? '<div class="no-results">No results found.</div>'
          : read(path === "/lite" ? "lite.html" : "search.html"),
      );
    case "arxiv":
      return send(
        res,
        200,
        "application/atom+xml",
        empty ? '<feed xmlns="http://www.w3.org/2005/Atom"></feed>' : read("search.xml"),
      );
    case "pubmed":
      if (path.endsWith("/esummary.fcgi")) return send(res, 200, "application/json", read("summary.json"));
      break;
    case "boe":
      if (path.includes("/sumario/")) return send(res, 200, "application/json", read("daily.json"));
      break;
    case "searxng": {
      const answer = JSON.parse(read("search.json"));
      answer.query = url.searchParams.get("q") ?? "";
      if (empty) {
        answer.results = [];
        answer.number_of_results = 0;
      }
      if (query.includes("zqengines")) answer.unresponsive_engines = [["bing", "Suspended: CAPTCHA"]];
      return json(res, answer);
    }
  }
  if (empty)
    return json(
      res,
      {
        wikipedia: { pages: [] },
        openalex: { results: [], meta: { count: 0 } },
        crossref: { message: { items: [] } },
        pubmed: { esearchresult: { count: "0", idlist: [] } },
        github: { total_count: 0, items: [] },
        stackexchange: { items: [], quota_remaining: 298, quota_max: 300 },
        hackernews: { hits: [] },
        npm: { objects: [], total: 0 },
        boe: { data: [] },
        nominatim: [],
      }[id],
    );
  const response = read(id === "github" && path === "/search/issues" ? "issues.json" : "search.json");
  if (id === "stackexchange")
    return send(res, 200, "application/json", gzipSync(response), { "content-encoding": "gzip" });
  return send(res, 200, "application/json", response);
}

async function requestBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024 * 1024) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// A small shared vocabulary gives meaning tests genuine word-disjoint matches. Feature hashing keeps unrelated
// terms apart, ignores the e5 prompt prefix, and pads the 384-dimensional representation to the DB's 1024.
const terms = new Map([
  ["automobile", "car"],
  ["coche", "car"],
  ["vehiculo", "car"],
  ["auto", "car"],
  ["delivery", "entrega"],
  ["shipment", "entrega"],
  ["envio", "entrega"],
  ["despacho", "entrega"],
  ["supplier", "proveedor"],
  ["vendor", "proveedor"],
  ["invoice", "factura"],
  ["billing", "factura"],
  ["budget", "presupuesto"],
  ["proposal", "propuesta"],
  ["contract", "contrato"],
  ["agreement", "contrato"],
]);
function words(text) {
  const value = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/^(?:query|passage):\s*/u, "");
  return (value.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => terms.get(word) ?? word);
}

function embed(text) {
  const vector = Array(1024).fill(0);
  // Split the 384 active coordinates between words and adjacent pairs. Dense signed
  // projections keep a single shared name or a hash collision from dominating a phrase.
  const tokens = words(text);
  const pairs = tokens.slice(1).map((token, index) => `${tokens[index]} ${token}`);
  for (const [group, features] of [tokens, pairs].entries()) {
    for (const feature of new Set(features)) {
      const digest = createHash("sha256").update(feature).digest();
      for (let i = 0; i < 192; i++) vector[group * 192 + i] += digest[i >> 3] & (1 << (i % 8)) ? 1 : -1;
    }
  }
  const norm = Math.hypot(...vector);
  if (!norm) vector[0] = 1;
  return vector.map((value) => value / (norm || 1));
}

async function tei(req, res, path) {
  if ((path === "/info" || path === "/reranker/info") && req.method === "GET")
    return json(res, {
      model_id:
        path === "/info" ? "intfloat/multilingual-e5-small" : "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1",
      max_input_length: 512,
      max_client_batch_size: 32,
      auto_truncate: true,
    });
  if (path.endsWith("/info") || req.method !== "POST") return send(res, 405, TEXT, "Method not allowed");
  const raw = await requestBody(req);
  if (raw === null) return send(res, 413, TEXT, "Batch too large");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, TEXT, "Invalid JSON");
  }
  const batch =
    path === "/embed" ? (typeof body?.inputs === "string" ? [body.inputs] : body?.inputs) : body?.texts;
  if (
    !Array.isArray(batch) ||
    !batch.length ||
    batch.length > 1024 ||
    batch.some((v) => typeof v !== "string")
  )
    return send(res, 422, TEXT, "Invalid inputs");
  if (path === "/embed") return json(res, batch.map(embed));
  if (typeof body.query !== "string") return send(res, 422, TEXT, "Invalid query");
  const query = new Set(words(body.query));
  const rows = batch.map((text, index) => {
    const tokens = new Set(words(text));
    const common = tokens.intersection(query).size;
    const score = common / (Math.sqrt(tokens.size * query.size) || 1);
    return body.return_text ? { index, score, text } : { index, score };
  });
  return json(
    res,
    rows.sort((a, b) => b.score - a.score || a.index - b.index),
  );
}

/** Returns false for unrelated model-server routes. The only form POST is DuckDuckGo HTML search. */
export async function handleFakeWeb(req, res, url) {
  const { pathname } = url;
  if (["/info", "/embed", "/rerank", "/reranker/info", "/reranker/rerank"].includes(pathname))
    return tei(req, res, pathname);
  if (
    !pathname.startsWith(PAGES) &&
    !pathname.startsWith("/src/") &&
    pathname !== "/robots.txt" &&
    pathname !== "/search"
  )
    return false;
  const host = req.headers.host;
  if (!host || !/^[\w.-]+(?::\d{1,5})?$/u.test(host)) return send(res, 400, TEXT, "Bad host");
  const origin = `http://${host}`;
  const form = req.method === "POST" && /^\/src\/duckduckgo\/html\/?$/u.test(pathname);
  if (!form && req.method !== "GET" && req.method !== "HEAD")
    return send(res, 405, TEXT, "Method not allowed");
  if (pathname === "/robots.txt")
    return send(res, 200, TEXT, "User-agent: *\nDisallow: /web/pages/robots-disallow/\n");
  if (pathname.startsWith(PAGES)) return page(res, pathname.slice(PAGES.length), origin);
  const match = /^\/src\/([a-z_]+)(\/.*)?$/u.exec(pathname);
  const id = pathname === "/search" ? "searxng" : match?.[1];
  const path = pathname === "/search" ? pathname : (match?.[2] ?? "").replace(/\/$/u, "");
  if (!Object.hasOwn(paths, id) || (path && !paths[id].test(path))) return missing(res);
  const body = form ? await requestBody(req) : "";
  if (body === null) return send(res, 413, TEXT, "Form too large");
  const query = [...url.searchParams.values(), ...new URLSearchParams(body).values()].join(" ").toLowerCase();
  return provider(res, id, path, url, query, origin);
}

/** In-process API tests get their own ephemeral, loopback-only server and request list. */
export async function startFakeWeb() {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      requests.push({ method: req.method, path: url.pathname });
      if (requests.length > 500) requests.shift();
      if (!(await handleFakeWeb(req, res, url))) missing(res);
    } catch {
      if (!res.headersSent) send(res, 500, TEXT, "Fake web error");
      else res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const origins = Object.fromEntries(Object.keys(paths).map((id) => [id, `${origin}/src/${id}`]));
  return {
    origin,
    url: origin,
    port,
    origins,
    requests,
    page: (name) => origin + PAGES + name,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
