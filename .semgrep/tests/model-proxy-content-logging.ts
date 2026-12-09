// Semgrep fixtures for `ocw.model-proxy-content-logging` (.semgrep/rules.yml, 07.18.1-03; `node scripts/guard/run.mjs
// --rule-tests`). Never compiled, linted or scanned by the main guard run: each `ruleid:` line must match on the next
// line, each `ok:` line must not. The model proxy never logs a body, a header map, an SSE chunk or a credential (D-10).

declare const log: {
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};
declare const req: { log: typeof log; body: unknown; headers: Record<string, string>; raw: unknown };
declare const res: { headers: Headers; rawBody: string };
declare const core: { log: typeof log };
declare const cred: {
  token: string;
  accessToken: string;
  refreshToken: string;
  idToken: string;
  setupToken: string;
};
declare const upstream: { authorization: string };
declare const chunk: Uint8Array;
declare const line: string;
declare const data: string;
declare const bundle: object;
declare const bearer: string;
declare const credential: string;
declare const sessionId: string;
declare const status: number;
declare const provider: string;
declare const accountId: string;
declare const name: string;
declare const n: number;

function contentLogged() {
  // ruleid: ocw.model-proxy-content-logging
  req.log.info({ body: req.body });
  // ruleid: ocw.model-proxy-content-logging
  log.debug(req.headers);
  // ruleid: ocw.model-proxy-content-logging
  log.warn({ chunk });
  // ruleid: ocw.model-proxy-content-logging
  core.log.error({ token: cred.token });
  // ruleid: ocw.model-proxy-content-logging
  log.info(line);
  // ruleid: ocw.model-proxy-content-logging
  log.info({ bearer });
  // ruleid: ocw.model-proxy-content-logging
  log.debug({ headers: res.headers }, "upstream answered");
  // ruleid: ocw.model-proxy-content-logging
  log.error({ raw: res.rawBody });
  // ruleid: ocw.model-proxy-content-logging
  req.log.warn({ incoming: req.raw });
  // ruleid: ocw.model-proxy-content-logging
  log.info({ auth: upstream.authorization });
  // ruleid: ocw.model-proxy-content-logging
  log.debug({ access: cred.accessToken });
  // ruleid: ocw.model-proxy-content-logging
  log.debug({ refresh: cred.refreshToken });
  // ruleid: ocw.model-proxy-content-logging
  log.info({ setup: cred.setupToken });
  // ruleid: ocw.model-proxy-content-logging
  log.debug("sse", data);
  // ruleid: ocw.model-proxy-content-logging
  log.info({ bundle });
  // ruleid: ocw.model-proxy-content-logging
  log.warn({ credential }, "renewal failed");
  // ruleid: ocw.model-proxy-content-logging
  core.log.warn({ accountId, id: cred.idToken }, "chatgpt pool sign-in refused");
  // ruleid: ocw.model-proxy-content-logging
  core.log.warn({ accountId, bundle }, "chatgpt pool grant could not be revoked at the issuer");
}

function metadataLogged() {
  // ok: ocw.model-proxy-content-logging
  log.info({ sessionId, status });
  // ok: ocw.model-proxy-content-logging
  log.warn({ err: { name } }, "upstream failed");
  // ok: ocw.model-proxy-content-logging
  log.info({ provider, accountId });
  // ok: ocw.model-proxy-content-logging
  log.debug({ bytes: n });
  // ok: ocw.model-proxy-content-logging
  req.log.info({ status }, "proxied");
  // ok: ocw.model-proxy-content-logging
  log.warn({ status }, "the upstream data line ended early");
  // ok: ocw.model-proxy-content-logging
  core.log.warn({ accountId, code: "revoke_failed" }, "chatgpt pool grant could not be revoked at the issuer");
}
