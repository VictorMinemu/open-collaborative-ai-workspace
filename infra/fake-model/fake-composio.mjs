// Local REST v3.1 and hosted consent fixture. The control surface observes only digests of project keys.
import { createHash, randomUUID } from "node:crypto";
import { createFakeMcp } from "./fake-mcp.mjs";

export const FAKE_COMPOSIO_KEY = "fake-composio-test-key";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const modes = ["ok", "invalid_key", "forbidden", "rate_limited", "plan_limit", "down"];

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}
function fail(res, status, slug, headers = {}, code = status) {
  send(res, status, { error: { status, code, message: slug, slug } }, headers);
}
async function read(req) {
  let input = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    input += chunk;
    if (input.length > 65536) throw new Error("large request");
  }
  return JSON.parse(input);
}

// The catalogue as `GET /toolkits` lists it, most used first. `managed` = Composio has its own app for it; the rest sign
// in with the scheme they declare, or need an app the company registered itself (`OAUTH2` alone).
const kit = (slug, name, schemes, managed = []) => ({ slug, name, schemes, managed });
export const FAKE_TOOLKITS = [
  kit("gmail", "Gmail", ["OAUTH2"], ["OAUTH2"]),
  kit("outlook", "Outlook", ["OAUTH2"], ["OAUTH2"]),
  kit("googlecalendar", "Google Calendar", ["OAUTH2"], ["OAUTH2"]),
  kit("googledrive", "Google Drive", ["OAUTH2"], ["OAUTH2"]),
  kit("googlesheets", "Google Sheets", ["OAUTH2"], ["OAUTH2"]),
  kit("slack", "Slack", ["OAUTH2"], ["OAUTH2"]),
  kit("tiktok", "Tiktok", ["OAUTH2"], ["OAUTH2"]),
  kit("googleads", "Google Ads", ["OAUTH2"], ["OAUTH2"]),
  kit("zoho_books", "Zoho Books", ["OAUTH2"], ["OAUTH2"]),
  kit("zoho_mail", "Zoho Mail", ["OAUTH2"], ["OAUTH2"]),
  kit("odoo", "Odoo", ["API_KEY"]),
  kit("shopify", "Shopify", ["OAUTH2", "S2S_OAUTH2"]),
  kit("fixture_mcp", "Fixture Notes MCP", ["DCR_OAUTH"]),
  kit("hackernews", "Hacker News", ["NO_AUTH"]),
];
const managedOf = (toolkits, slug) => toolkits.find((t) => t.slug === slug)?.managed.length !== 0;

// Outlook also tells whose mailbox it is, as Microsoft Graph does: a personal account has no `mail`, only its sign-in name.
const outlookProfile = {
  name: "OUTLOOK_GET_PROFILE",
  description: "Read the mailbox profile",
  readOnly: true,
};
function toolsOf(toolkit) {
  if (!["gmail", "outlook"].includes(toolkit))
    return [{ name: `${toolkit.toUpperCase()}_LIST`, description: "List messages", readOnly: true }];
  const prefix = toolkit.toUpperCase();
  return [
    { name: `${prefix}_FETCH_EMAILS`, description: "List messages", readOnly: true },
    { name: `${prefix}_SEND_EMAIL`, description: "Send a message", readOnly: false },
    ...(toolkit === "outlook" ? [outlookProfile] : []),
  ];
}
function createSessionMcp(toolkit, account, onCall) {
  const tools = toolsOf(toolkit);
  return createFakeMcp({
    fixtureTools: () =>
      tools.map(({ name, description, readOnly }) => ({
        name,
        description,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly },
      })),
    fixtureRead: (name) => {
      if (!tools.some((t) => t.name === name)) return { ok: false };
      onCall({ tool: name, mailbox: account.mailbox });
      if (name === outlookProfile.name)
        return {
          successful: true,
          data: { displayName: "Fixture", mail: null, userPrincipalName: account.mailbox },
        };
      return { ok: true, tool: name };
    },
  });
}

export function createFakeComposio({ publicBase }) {
  const configs = new Map();
  const accounts = new Map();
  const links = new Map();
  const sessions = new Map();
  const mailboxes = new Map();
  let valid, stats;
  // Mailboxes whose session does not answer, one account at a time (the others keep working).
  let failing = new Set();
  let toolkits = FAKE_TOOLKITS;
  const state = () => structuredClone(stats);

  function control(patch) {
    if (
      !patch ||
      typeof patch !== "object" ||
      Array.isArray(patch) ||
      (patch.mode !== undefined && !modes.includes(patch.mode)) ||
      (patch.validKeys !== undefined &&
        (!Array.isArray(patch.validKeys) || patch.validKeys.some((k) => typeof k !== "string" || !k))) ||
      (patch.failingMailboxes !== undefined &&
        (!Array.isArray(patch.failingMailboxes) ||
          patch.failingMailboxes.some((m) => typeof m !== "string" || !m))) ||
      (patch.toolkits !== undefined && !Array.isArray(patch.toolkits)) ||
      (patch.ownApps !== undefined && !Array.isArray(patch.ownApps))
    )
      throw new Error("bad patch");
    if (patch.reset === true) {
      for (const map of [configs, accounts, links, sessions, mailboxes]) map.clear();
      valid = new Set([digest(FAKE_COMPOSIO_KEY)]);
      stats = {
        mode: "ok",
        keysSeen: [],
        hits: {},
        lastSession: null,
        lastLink: null,
        lastConfig: null,
        keyOutsideHeader: false,
        sessionUrls: [],
        toolCalls: [],
      };
      failing = new Set();
      toolkits = FAKE_TOOLKITS;
    }
    // Services Composio adds to its catalogue from now on.
    if (patch.toolkits) toolkits = [...toolkits, ...patch.toolkits];
    // Apps the company registered itself in its Composio account.
    for (const slug of patch.ownApps ?? []) {
      const id = `ac_${randomUUID()}`;
      configs.set(id, {
        id,
        name: "Company app",
        toolkit: { slug },
        is_composio_managed: false,
        auth_scheme: "OAUTH2",
        status: "ENABLED",
      });
    }
    if (patch.failingMailboxes) failing = new Set(patch.failingMailboxes);
    if (patch.mode) stats.mode = patch.mode;
    if (patch.validKeys) valid = new Set(patch.validKeys.map(digest));
    if (patch.expireSessions === true) sessions.clear();
    return state();
  }
  control({ reset: true });

  function hosted(url, res) {
    const token = url.pathname.split("/").at(-1);
    const link = links.get(token);
    const account = accounts.get(link?.id);
    if (!account || link.expires <= Date.now()) return fail(res, 404, "not_found");
    const decision = url.searchParams.get("decision");
    if (!decision) {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" });
      return res.end('<a href="?decision=allow">Allow</a> <a href="?decision=deny">Deny</a>');
    }
    if (!["allow", "deny"].includes(decision)) return fail(res, 400, "bad_decision");
    links.delete(token);
    const callback = new URL(link.callback);
    if (decision === "allow") {
      account.status = "ACTIVE";
      // The person picks the mailbox on the provider's page; OCW is never told which one.
      mailboxes.set(account.id, url.searchParams.get("mailbox") ?? null);
    }
    callback.searchParams.set("status", decision === "allow" ? "success" : "failed");
    callback.searchParams.set("connected_account_id", account.id);
    res.writeHead(302, { location: callback.href, "cache-control": "no-store" });
    res.end();
  }

  async function dispatch(req, res, url) {
    const method = req.method;
    if (url.pathname === "/composio/__control") {
      if (method === "GET") return send(res, 200, state());
      if (method === "POST") return send(res, 200, control(await read(req)));
      return fail(res, 405, "wrong_method");
    }
    if (method === "GET" && url.pathname.startsWith("/composio/hosted/")) return hosted(url, res);
    const path = url.pathname.replace(/^\/composio\/api\/v3\.1\//, "/");
    const mcp = /^\/composio\/mcp\/([\w-]+)$/.exec(path);
    const account = /^\/connected_accounts\/(ca_[\w-]+)$/.exec(path);
    const toolkit = /^\/toolkits\/(\w+)$/.exec(path);
    const session = /^\/tool_router\/session\/([\w-]+)$/.exec(path);
    const route =
      method +
      " " +
      (mcp
        ? "/mcp"
        : account
          ? "/connected_accounts/:id"
          : session
            ? "/tool_router/session/:id"
            : toolkit
              ? "/toolkits/:slug"
              : path);
    stats.hits[route] = (stats.hits[route] ?? 0) + 1;
    const { "x-api-key": key, ...headers } = req.headers;
    const hash = digest(key ?? "");
    if (key) {
      if (req.url.includes(key) || JSON.stringify(headers).includes(key)) stats.keyOutsideHeader = true;
      // Inspect streaming MCP bodies too. Retain only a boolean after this request ends.
      let tail = "";
      req.on("data", (chunk) => {
        const text = tail + chunk.toString();
        if (text.includes(key)) stats.keyOutsideHeader = true;
        tail = text.slice(1 - key.length);
      });
    }
    stats.keysSeen.push(hash);
    if (stats.keysSeen.length > 100) stats.keysSeen.shift();
    if (!valid.has(hash) || stats.mode === "invalid_key") return fail(res, 401, "invalid_key");
    if (stats.mode === "forbidden") return fail(res, 403, "forbidden");
    if (stats.mode === "down") return fail(res, 503, "down");
    if (stats.mode === "plan_limit")
      return fail(res, 429, "plan_limit", { "x-ratelimit-scope": "managed_app" }, 7800);
    if (stats.mode === "rate_limited")
      return fail(res, 429, "rate_limited", { "x-ratelimit-scope": "org", "retry-after": "1" });

    if (mcp || session) {
      const saved = sessions.get((mcp ?? session)[1]);
      if (!saved || !accounts.has(saved.accountId)) return fail(res, 404, "session_gone");
      if (mcp && failing.has(mailboxes.get(saved.accountId))) return fail(res, 503, "down");
      if (mcp) return saved.handle(req, res, new URL("/mcp", publicBase));
      if (method === "GET") return send(res, 200, saved.response);
    }
    if (route === "GET /toolkits") {
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const next = from + limit < toolkits.length ? String(from + limit) : null;
      const items = toolkits.slice(from, from + limit).map((t) => ({
        slug: t.slug,
        name: t.name,
        type: "native",
        toolkit_type: "api",
        no_auth: t.schemes.includes("NO_AUTH"),
        auth_schemes: t.schemes,
        composio_managed_auth_schemes: t.managed,
        meta: { description: `${t.name} fixture`, tools_count: 2 },
      }));
      return send(res, 200, { items, next_cursor: next, total_items: toolkits.length });
    }
    if (toolkit && method === "GET") {
      const found = toolkits.find((t) => t.slug === toolkit[1]);
      if (!found) return fail(res, 404, "not_found");
      return send(res, 200, {
        slug: found.slug,
        name: found.name,
        composio_managed_auth_schemes: found.managed,
        auth_config_details: found.schemes.map((mode) => ({ mode, name: mode, fields: {} })),
      });
    }
    if (route === "GET /auth_configs") {
      const slug = url.searchParams.get("toolkit_slug");
      const managed = url.searchParams.get("is_composio_managed");
      const items = [...configs.values()].filter(
        (item) =>
          (!slug || item.toolkit.slug === slug) &&
          (managed === null || String(item.is_composio_managed) === managed),
      );
      return send(res, 200, { items: items.slice(0, Number(url.searchParams.get("limit") ?? 100)) });
    }
    if (route === "POST /auth_configs") {
      const body = await read(req);
      const auth = body.auth_config;
      const slug = body.toolkit?.slug;
      const managed = auth?.type === "use_composio_managed_auth";
      const schemes = toolkits.find((t) => t.slug === slug)?.schemes ?? [];
      // As the service does: no managed app for this toolkit, or a scheme it does not declare, is a bad request.
      if (
        !slug ||
        (managed
          ? !managedOf(toolkits, slug)
          : auth?.type !== "use_custom_auth" || !schemes.includes(auth.authScheme))
      )
        return fail(res, 400, "bad_config");
      const config = {
        id: `ac_${randomUUID()}`,
        name: auth.name ?? slug,
        toolkit: { slug },
        is_composio_managed: managed,
        auth_scheme: managed ? "OAUTH2" : auth.authScheme,
        status: "ENABLED",
      };
      configs.set(config.id, config);
      stats.lastConfig = body;
      return send(res, 201, {
        toolkit: config.toolkit,
        auth_config: { id: config.id, auth_scheme: config.auth_scheme, is_composio_managed: managed },
      });
    }
    if (route === "POST /connected_accounts/link") {
      const body = await read(req);
      const config = configs.get(body.auth_config_id);
      if (!config || !body.user_id || !/^https?:$/.test(new URL(body.callback_url).protocol))
        return fail(res, 400, "bad_link");
      if (stats.keyOutsideHeader) return fail(res, 400, "bad_link");
      stats.lastLink = body;
      const id = `ca_${randomUUID()}`;
      const token = randomUUID();
      const expires = Date.now() + 1800000;
      accounts.set(id, {
        id,
        status: "INITIATED",
        is_disabled: false,
        user_id: body.user_id,
        auth_config: { id: config.id },
        toolkit: config.toolkit,
      });
      links.set(token, { id, callback: body.callback_url, expires });
      return send(res, 201, {
        link_token: token,
        redirect_url: `${publicBase}/composio/hosted/${token}`,
        connected_account_id: id,
        expires_at: new Date(expires).toISOString(),
      });
    }
    if (account) {
      const record = accounts.get(account[1]);
      if (!record) return fail(res, 404, "not_found");
      if (method === "GET") return send(res, 200, record);
      if (method === "DELETE") {
        accounts.delete(account[1]);
        return send(res, 200, { success: true });
      }
    }
    if (route === "POST /tool_router/session") {
      const body = await read(req);
      if (stats.keyOutsideHeader) return fail(res, 400, "bad_session");
      stats.lastSession = body;
      const toolkit = body.toolkits?.enable?.[0];
      const record = accounts.get(body.connected_accounts?.[toolkit]?.[0]);
      if (record?.status !== "ACTIVE" || record.user_id !== body.user_id || record.toolkit.slug !== toolkit)
        return fail(res, 404, "account_missing");
      const id = `trs_${randomUUID()}`;
      const response = {
        session_id: id,
        mcp: { type: "http", url: `${publicBase}/composio/mcp/${id}` },
        config: { user_id: record.user_id, connected_accounts: body.connected_accounts },
      };
      stats.sessionUrls.push(response.mcp.url);
      const handle = createSessionMcp(toolkit, { mailbox: mailboxes.get(record.id) ?? null }, (call) =>
        stats.toolCalls.push(call),
      );
      sessions.set(id, { accountId: record.id, response, handle });
      return send(res, 201, response);
    }
    return fail(res, 404, "not_found");
  }
  function handle(req, res, url) {
    if (!url.pathname.startsWith("/composio/")) return false;
    dispatch(req, res, url).catch(() => fail(res, 400, "bad_request"));
    return true;
  }
  return Object.assign(handle, { handle, state, control });
}
