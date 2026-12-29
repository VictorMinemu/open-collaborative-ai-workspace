import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createFakeComposio } from "./fake-composio.mjs";

const key = "unit-test-synthetic-key";

async function start(t) {
  const server = createServer((req, res) => fake(req, res, new URL(req.url, origin)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fake = createFakeComposio({ publicBase: origin });
  const control = `${origin}/composio/__control`;
  const patch = async (body) => (await fetch(control, { method: "POST", body: JSON.stringify(body) })).json();
  await patch({ reset: true, validKeys: [key] });
  const api = (path, body, method = body ? "POST" : "GET", secret = key) =>
    fetch(path.startsWith("http") ? path : `${origin}/composio/api/v3.1${path}`, {
      method,
      headers: secret ? { "x-api-key": secret } : {},
      body: JSON.stringify(body),
    });
  async function link() {
    const { auth_config } = await (
      await api("/auth_configs", {
        toolkit: { slug: "gmail" },
        auth_config: { type: "use_composio_managed_auth" },
      })
    ).json();
    const response = await api("/connected_accounts/link", {
      auth_config_id: auth_config.id,
      user_id: "member-account",
      callback_url: `${origin}/callback?state=old`,
    });
    return response.json();
  }
  return { api, link, patch, control };
}

test("managed config, hosted consent, callback state, read and revoke", async (t) => {
  const { api, link, control } = await start(t);
  const { redirect_url, connected_account_id: id, expires_at } = await link();
  assert.ok(Date.parse(expires_at) > Date.now());
  assert.equal((await (await api("/auth_configs?toolkit_slug=gmail")).json()).items.length, 1);
  const text = await (await fetch(redirect_url)).text();
  assert.match(text, /Allow/);
  assert.match(text, /Deny/);
  const res = await fetch(`${redirect_url}?decision=allow`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const params = new URL(res.headers.get("location")).searchParams;
  assert.equal(params.get("status"), "success");
  assert.equal(params.get("connected_account_id"), id);
  assert.equal(params.get("state"), "old");
  const path = `/connected_accounts/${id}`;
  assert.equal((await (await api(path)).json()).status, "ACTIVE");
  assert.ok((await api(path, undefined, "DELETE")).ok);
  assert.equal((await api(path)).status, 404);
  const state = await (await fetch(control)).json();
  assert.equal(state.lastLink.user_id, "member-account");
  assert.equal(state.hits["DELETE /connected_accounts/:id"], 1);
  assert.equal(state.keysSeen[0].length, 64);
  assert.ok(!JSON.stringify(state).includes(key));
});

test("denial preserves pending state", async (t) => {
  const { api, link } = await start(t);
  const result = await link();
  const res = await fetch(`${result.redirect_url}?decision=deny`, { redirect: "manual" });
  assert.equal(new URL(res.headers.get("location")).searchParams.get("status"), "failed");
  assert.equal(
    (await (await api(`/connected_accounts/${result.connected_account_id}`)).json()).status,
    "INITIATED",
  );
});

test("REST and MCP require project key and the session lists and executes Gmail tools", async (t) => {
  const { api, link, control } = await start(t);
  const result = await link();
  await fetch(`${result.redirect_url}?decision=allow`, { redirect: "manual" });
  const body = {
    user_id: "member-account",
    toolkits: { enable: ["gmail"] },
    connected_accounts: { gmail: [result.connected_account_id] },
  };
  const { mcp } = await (await api("/tool_router/session", body)).json();
  for (const path of [
    "/auth_configs",
    "/connected_accounts/link",
    "/connected_accounts/id",
    "/tool_router/session",
    mcp.url,
  ]) {
    for (const secret of ["", "wrong"]) {
      const r = await api(path, {}, "POST", secret);
      assert.equal(r.status, 401);
      assert.equal((await r.json()).error.status, 401);
    }
  }
  const send = (method, params, session) =>
    fetch(mcp.url, {
      method: "POST",
      headers: { "x-api-key": key, ...(session && { "mcp-session-id": session }) },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    });
  const init = await send("initialize", { protocolVersion: "2025-03-26" });
  const session = init.headers.get("mcp-session-id");
  const list = await (await send("tools/list", {}, session)).json();
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["GMAIL_FETCH_EMAILS", "GMAIL_SEND_EMAIL"],
  );
  const call = await (
    await send("tools/call", { name: "GMAIL_FETCH_EMAILS", arguments: {} }, session)
  ).json();
  assert.ok(call.result.content.length);
  assert.deepEqual((await (await fetch(control)).json()).lastSession, body);
});

test("control modes have closed error envelopes and reset clears counters", async (t) => {
  const { patch, api } = await start(t);
  for (const [mode, status, scope] of [
    ["invalid_key", 401],
    ["rate_limited", 429, "org"],
    ["plan_limit", 429, "managed_app"],
    ["down", 503],
  ]) {
    await patch({ mode });
    const res = await api("/auth_configs");
    assert.equal(res.status, status);
    const { error } = await res.json();
    assert.equal(error.status, status);
    assert.ok(error.slug && error.message && error.code);
    if (scope) assert.equal(res.headers.get("x-ratelimit-scope"), scope);
    if (mode === "plan_limit") assert.equal(error.code, 7800);
    if (mode === "rate_limited") assert.ok(res.headers.get("retry-after"));
  }
  assert.deepEqual((await patch({ reset: true })).hits, {});
});

test("each Outlook account answers as its own mailbox and can fail alone", async (t) => {
  const { patch, api, control } = await start(t);
  const { auth_config } = await (
    await api("/auth_configs", {
      toolkit: { slug: "outlook" },
      auth_config: { type: "use_composio_managed_auth" },
    })
  ).json();
  const session = async (mailbox) => {
    const link = await (
      await api("/connected_accounts/link", {
        auth_config_id: auth_config.id,
        user_id: mailbox,
        callback_url: "http://127.0.0.1/callback",
      })
    ).json();
    await fetch(`${link.redirect_url}?decision=allow&mailbox=${encodeURIComponent(mailbox)}`, {
      redirect: "manual",
    });
    const created = await api("/tool_router/session", {
      user_id: mailbox,
      toolkits: { enable: ["outlook"] },
      connected_accounts: { outlook: [link.connected_account_id] },
    });
    return (await created.json()).mcp.url;
  };
  const call = async (url) => {
    const post = (body, id) =>
      fetch(url, {
        method: "POST",
        headers: { "x-api-key": key, ...(id && { "mcp-session-id": id }) },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", ...body }),
      });
    const init = await post({ method: "initialize", params: { protocolVersion: "2025-03-26" } });
    if (!init.ok) return init.status;
    const res = await post(
      { method: "tools/call", params: { name: "OUTLOOK_GET_PROFILE", arguments: {} } },
      init.headers.get("mcp-session-id"),
    );
    return JSON.parse((await res.json()).result.content[0].text).data.userPrincipalName;
  };
  const one = await session("one@outlook.test");
  const two = await session("two@outlook.test");
  assert.equal(await call(one), "one@outlook.test");
  await patch({ failingMailboxes: ["two@outlook.test"] });
  assert.equal(await call(two), 503);
  assert.equal(await call(one), "one@outlook.test");
  assert.deepEqual((await (await fetch(control)).json()).toolCalls, [
    { tool: "OUTLOOK_GET_PROFILE", mailbox: "one@outlook.test" },
    { tool: "OUTLOOK_GET_PROFILE", mailbox: "one@outlook.test" },
  ]);
});
