import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";

// Capture the adapter's actual private dispatch using a one-way receipt.
// Match the entire key including the organization, agent and slot. Never
// return the line, a tool name, server ids or any other session's key.
const hash = (value) => createHash("sha256").update(value).digest("hex");
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const dispatch = new RegExp(
  `\\bturn (${uuid}) → session (agent:ocw-(${uuid}):ocw:private:(${uuid}):helper:(${uuid})) \\(tools: `,
);
const review = new RegExp(
  `\\bturn (${uuid}) → session (agent:ocw-(${uuid}):ocw:private:(${uuid}):review:(${uuid})) \\(tools: none\\)`,
);
export const traceSubject = (event, agent, organization, lane) =>
  hash([event, agent, organization, lane].join("/"));
export function privateDispatch(line) {
  const helper = dispatch.exec(line);
  const m = helper ?? review.exec(line);
  if (!m || (!helper && m[1] !== m[5])) return;
  return { subject: traceSubject(m[1], m[3], m[4], m[5]), holder: hash(m[2]) };
}

// Synchronization only. The independent ledger and transcript assertions
// below the test are authoritative. No request body, header or URL is stored.
export function createTurnReceipts() {
  const pending = new WeakMap();
  const reported = new Set();
  const notice = new EventEmitter();
  const route = new RegExp(`^POST /agent-channel/v1/turns/(${uuid})/done HTTP/1\\.[01]\\r\\n`);
  function request(socket, data) {
    const match = route.exec(data.subarray(0, 96).toString("ascii"));
    if (match) pending.set(socket, hash(match[1]));
  }
  function response(socket, data) {
    const key = pending.get(socket);
    if (!key) return;
    pending.delete(socket);
    if (!/^HTTP\/1\.[01] 2\d\d /.test(data.subarray(0, 13).toString("ascii"))) return;
    if (reported.size >= 64) return;
    reported.add(key);
    notice.emit(key);
  }
  const has = (id) => reported.has(hash(id));
  async function wait(id) {
    if (!has(id)) await once(notice, hash(id), { signal: AbortSignal.timeout(30000) });
  }
  return { request, response, has, wait, closed: (socket) => pending.delete(socket) };
}

// Only this finite vocabulary and opaque digests can leave the gateway. Never forward a log
// line, path, tool payload, URL, token, exception description or prompt.
const states = {
  configured: /base config rendered/,
  connected: /agent channel connected/,
  subscribed: /subscribed to .+server lastSeq=/,
  private_incomplete: /Private turn ended without a result/,
  sync_failure: /initial cell sync failed/i,
  invalid_config: /invalid config|config invalid/i,
  missing_module: /cannot find (?:package|module)|module_not_found/i,
  permission: /EACCES|EPERM|permission denied|not permitted/i,
  ownership: /owner(?:ship)?|world.writable|group.writable|unsafe path/i,
  invalid_manifest: /manifest.+(?:invalid|fail|missing)|invalid.+manifest/i,
  gateway_listening: /listening on ws/i,
  startup: /starting .*provider|starting .*channel|starting gateway/i,
  retry: /retrying|restart attempt/i,
  tools: /tool.+(?:fail|error)|(?:fail|error).+tool/i,
  unavailable: /not configured|not registered|not available/i,
  unavailable_network: /ENETUNREACH|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN/i,
  gateway_error: /\berror\b|\bfailed\b/i,
  process_error: /TypeError|SyntaxError|ReferenceError/i,
  missing_export: /does not provide an export|not exported|not a function/i,
  input_error: /invalid input|unsupported|schema.+(?:fail|error)/i,
  missing_file: /ENOENT|not found|no such file/i,
  provider_timeout: /(?:provider|model|connect|request).*(?:timeout|timed out)/i,
  network_policy: /blocked by policy|private network|not allowed by policy|ssrf|non-public address/i,
  network_timeout: /fetch failed|connection (?:closed|failed)|ECONNRESET|socket hang up|ETIMEDOUT/i,
  address_refusal: /blocked.*address|private (?:IP|address)|resolves? to (?:a )?private|denied.*private/i,
  local_model: /127\.0\.0\.1:18999|fake-model:18999/i,
  mock_model: /fake\/mock-1|model=mock-1|provider=fake/i,
  model_path: /\/chat\/completions/i,
  guard_refusal: /blocked.*request|blocked url|ssrf.+block|not permitted|not allowed/i,
  model_retry: /failed before reply|model request failed|failover|attempt failed|attempt timeout/i,
  model_api: /openai-completions|responses-api/i,
  fetch_timeout: /UND_ERR_CONNECT_TIMEOUT|request timed out|fetch timeout/i,
  invalid_model: /no.+model.+configured|failed.*resolve.*model|unrecognized model/i,
  session_failure: /session.+(?:error|fail|denied)|scope is closed/i,
  approval_pending: /approval required|pending approval/i,
  gateway_timeout: /gateway (?:timeout|timed out)|gateway call failed|gateway closed/i,
  request_refusal: /(?:4[0-9][0-9]|5[0-9][0-9]) (?:unauthorized|forbidden|bad request|not found|unexpected)/i,
  rate_limit: /rate.limit|quota exceeded|too many requests/i,
  model_lookup: /model (?:not found|not available|does not exist)|unknown model|no available model/i,
  missing_credentials: /missing (?:credentials|api key)|not authenticated|no auth profile/i,
  busy_session: /session.+(?:lock|in use|busy)|session file locked/i,
  context_limit: /context (?:window|limit|length)|too many tokens/i,
  time_limit: /timeout|timed out/i,
  channel_error: /(?:ocw|channel).*(?:error|failed)|(?:error|failed).*(?:ocw|channel)/i,
  plugin_error: /plugin.*(?:error|failed)|(?:error|failed).*plugin/i,
  plugin_load: /(?:failed to|cannot) load|load.+(?:failed|error)/i,
  environment: /missing .*(?:config|environment|env var|token)|no api key/i,
  provision: /provision|cell sync/i,
};
export const isGatewayState = (state) => typeof state === "string" && Object.hasOwn(states, state);
export function gatewayStates(line) {
  return Object.keys(states).filter((state) => states[state].test(line));
}
