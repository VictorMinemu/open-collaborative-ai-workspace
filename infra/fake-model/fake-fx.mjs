// Fake FX sources (07.19-09, D-07): a deterministic stand-in for the two public rate sources the HR area reads, for the
// API's tests, the CI e2e and the compose tests. Nothing here talks to Airwallex or the ECB. No dependencies.
//
//   GET  /fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR   Airwallex's live-rate JSON shape:
//        {"rateDate":1796662020000,"source":"AWX","sellCcy":"USD","buyCcy":"EUR","ccyPair":"EURUSD","rate":1.087015}
//        (`ccyPair` names the base first: EUR when either side is EUR, else USD, else sell+buy; 1 base = rate quote)
//   GET  /fx/ecb/eurofxref-daily.xml                     the ECB daily file with single-quoted cubes
//        (`<Cube time='2026-12-07'>`, `<Cube currency='USD' rate='1.0865'/>`, also JPY and GBP)
//   POST /fx/__control  JSON { reset?: true, airwallexRate?: number, rateDate?: number, ecbRates?: {CCY: "rate"},
//                              ecbDay?: "YYYY-MM-DD", fail?: "airwallex" | "ecb" | "both" | null, status?: number,
//                              redirect?: string | null, body?: string | null, delayMs?: number }
//        `fail` makes that source misbehave: a 302 to `redirect` when set, else a 200 with `body` when set, else
//        `status` (default 503). `delayMs` (0-30000) holds every source answer that long (a slow source). Answers the
//        state.
//   GET  /fx/__control                                   the state, plus the last requests (source and query)
//
// Every other `/fx/...` path is a 404. The handler answers false for anything outside `/fx/`.

const PREFIX = "/fx/";
const MAX_CONTROL_BYTES = 64 * 1024;
const MAX_REQUESTS_KEPT = 50;

export const FAKE_FX_DEFAULTS = Object.freeze({
  airwallexRate: 1.087015,
  rateDate: 1796662020000,
  ecbDay: "2026-12-07",
  ecbRates: Object.freeze({ USD: "1.0865", JPY: "163.42", GBP: "0.83125" }),
});

function defaults() {
  return {
    airwallexRate: FAKE_FX_DEFAULTS.airwallexRate,
    rateDate: FAKE_FX_DEFAULTS.rateDate,
    ecbDay: FAKE_FX_DEFAULTS.ecbDay,
    ecbRates: { ...FAKE_FX_DEFAULTS.ecbRates },
    fail: null,
    status: 503,
    redirect: null,
    body: null,
    delayMs: 0,
  };
}

function send(res, status, contentType, body) {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  res.end(body);
}

const sendJson = (res, status, body) => send(res, status, "application/json", JSON.stringify(body));

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_CONTROL_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function pairOf(sell, buy) {
  for (const first of ["EUR", "USD"]) {
    if (sell === first) return `${sell}${buy}`;
    if (buy === first) return `${buy}${sell}`;
  }
  return `${sell}${buy}`;
}

function ecbXml(day, rates) {
  const cubes = Object.entries(rates)
    .map(([currency, rate]) => `\t\t\t<Cube currency='${currency}' rate='${rate}'/>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
\t<gesmes:subject>Reference rates</gesmes:subject>
\t<gesmes:Sender>
\t\t<gesmes:name>European Central Bank</gesmes:name>
\t</gesmes:Sender>
\t<Cube>
\t\t<Cube time='${day}'>
${cubes}
\t\t</Cube>
\t</Cube>
</gesmes:Envelope>
`;
}

/** Applies a control body; returns an error message, or null when it was valid. */
function applyControl(state, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return "expected a JSON object";
  if (patch.reset === true) Object.assign(state, defaults());
  if ("airwallexRate" in patch) {
    if (typeof patch.airwallexRate !== "number") return "airwallexRate must be a number";
    state.airwallexRate = patch.airwallexRate;
  }
  if ("rateDate" in patch) {
    if (!Number.isInteger(patch.rateDate)) return "rateDate must be an integer (ms)";
    state.rateDate = patch.rateDate;
  }
  if ("ecbDay" in patch) {
    if (typeof patch.ecbDay !== "string") return "ecbDay must be a string";
    state.ecbDay = patch.ecbDay;
  }
  if ("ecbRates" in patch) {
    const rates = patch.ecbRates;
    if (!rates || typeof rates !== "object" || Array.isArray(rates)) return "ecbRates must be an object";
    if (!Object.values(rates).every((v) => typeof v === "string")) return "ecbRates values must be strings";
    state.ecbRates = { ...rates };
  }
  if ("fail" in patch) {
    if (![null, "airwallex", "ecb", "both"].includes(patch.fail))
      return "fail must be airwallex, ecb, both or null";
    state.fail = patch.fail;
  }
  if ("status" in patch) {
    if (!Number.isInteger(patch.status) || patch.status < 100 || patch.status > 599)
      return "status must be 100-599";
    state.status = patch.status;
  }
  if ("delayMs" in patch) {
    if (!Number.isInteger(patch.delayMs) || patch.delayMs < 0 || patch.delayMs > 30_000)
      return "delayMs must be 0-30000";
    state.delayMs = patch.delayMs;
  }
  for (const key of ["redirect", "body"]) {
    if (key in patch) {
      if (patch[key] !== null && typeof patch[key] !== "string") return `${key} must be a string or null`;
      state[key] = patch[key];
    }
  }
  return null;
}

/** True (and answered) when the state says `source` misbehaves. */
function misbehave(state, source, res) {
  if (state.fail !== source && state.fail !== "both") return false;
  if (state.redirect !== null) {
    res.writeHead(302, { location: state.redirect, "cache-control": "no-store" });
    res.end();
  } else if (state.body !== null) {
    send(res, 200, source === "ecb" ? "text/xml" : "application/json", state.body);
  } else {
    sendJson(res, state.status, { error: `fake-fx: forced status ${state.status}` });
  }
  return true;
}

/**
 * Returns `handle(req, res, url)`: false when the path is outside `/fx/`, else true (it answers asynchronously).
 * `handle.state()` and `handle.control(patch)` drive the same state in-process.
 */
export function createFakeFx() {
  const state = defaults();
  const requests = [];
  const remember = (source, url) => {
    requests.push({ source, query: url.search });
    if (requests.length > MAX_REQUESTS_KEPT) requests.shift();
  };
  const view = () => ({
    ...state,
    ecbRates: { ...state.ecbRates },
    requests: requests.map((r) => ({ ...r })),
  });

  async function route(req, res, url) {
    if (url.pathname === "/fx/__control") {
      if (req.method === "GET") return sendJson(res, 200, view());
      if (req.method !== "POST") return sendJson(res, 405, { error: "fake-fx: GET or POST" });
      const text = await readBody(req);
      if (text === null) return sendJson(res, 413, { error: "fake-fx: control body too large" });
      let patch;
      try {
        patch = JSON.parse(text || "{}");
      } catch {
        return sendJson(res, 400, { error: "fake-fx: control body is not JSON" });
      }
      const error = applyControl(state, patch);
      if (error) return sendJson(res, 400, { error: `fake-fx: ${error}` });
      return sendJson(res, 200, view());
    }
    const slow = () => (state.delayMs > 0 ? new Promise((r) => setTimeout(r, state.delayMs)) : null);
    if (req.method === "GET" && url.pathname === "/fx/airwallex/liveRate") {
      remember("airwallex", url);
      await slow();
      if (misbehave(state, "airwallex", res)) return;
      const sellCcy = url.searchParams.get("sellCcy") ?? "";
      const buyCcy = url.searchParams.get("buyCcy") ?? "";
      if (!/^[A-Z]{3}$/.test(sellCcy) || !/^[A-Z]{3}$/.test(buyCcy))
        return sendJson(res, 400, { code: "invalid_argument", message: "sellCcy and buyCcy are required" });
      return sendJson(res, 200, {
        rateDate: state.rateDate,
        source: "AWX",
        sellCcy,
        buyCcy,
        ccyPair: pairOf(sellCcy, buyCcy),
        rate: state.airwallexRate,
      });
    }
    if (req.method === "GET" && url.pathname === "/fx/ecb/eurofxref-daily.xml") {
      remember("ecb", url);
      await slow();
      if (misbehave(state, "ecb", res)) return;
      return send(res, 200, "text/xml", ecbXml(state.ecbDay, state.ecbRates));
    }
    return sendJson(res, 404, { error: `fake-fx: no route ${req.method} ${url.pathname}` });
  }

  const handle = (req, res, url) => {
    if (!url.pathname.startsWith(PREFIX)) return false;
    route(req, res, url).catch((error) => {
      if (res.headersSent) return void res.end();
      sendJson(res, 500, { error: `fake-fx: ${error instanceof Error ? error.message : String(error)}` });
    });
    return true;
  };
  handle.state = view;
  handle.control = (patch) => {
    const error = applyControl(state, patch);
    if (error) throw new Error(`fake-fx: ${error}`);
    return view();
  };
  return handle;
}
