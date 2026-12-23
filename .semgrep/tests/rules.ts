// Semgrep rule fixtures for .semgrep/rules.yml (`node scripts/guard/run.mjs --rule-tests`). Never compiled, linted or
// scanned by the main guard run: each `ruleid:` line must match on the next line, each `ok:` line must not.

// ruleid: ocw.connection-provider-key
const binding = `${org}:connection_provider:composio`;
// ruleid: ocw.connection-provider-key
sealComposioKey(tx, core, org, value, null);
// ruleid: ocw.connection-provider-key
revealComposioKey(core, ctx);
// ok: ocw.connection-provider-key
const kind = "connection_provider_key";
// ok: ocw.connection-provider-key
connectionProviderFor(core);

// ruleid: ocw.permission-bypass-token
const claudeMode = "bypassPermissions";
// ruleid: ocw.permission-bypass-token
const codexSandbox = "danger-full-access";
// ruleid: ocw.permission-bypass-token
const options = { allowDangerouslySkipPermissions: true };
// ruleid: ocw.permission-bypass-token
const argv = ["--dangerously-skip-permissions"];
// ruleid: ocw.permission-bypass-token
const flag = { dangerouslySkipPermissions: true };
// ok: ocw.permission-bypass-token
const safeMode = "default";
// ok: ocw.permission-bypass-token
const sandbox = "workspace-write";

// ruleid: ocw.focused-test
it.only("narrows the suite", () => {});
// ruleid: ocw.focused-test
describe.only("narrows the suite", () => {});
// ruleid: ocw.focused-test
test.only.each([1])("narrows %s", () => {});
// ok: ocw.focused-test
it("runs with the rest of the suite", () => {});

// ruleid: ocw.skipped-policy-test
it.skip("denies cross-tenant reads", () => {});
// ruleid: ocw.skipped-policy-test
describe.todo("denies cross-tenant reads");
// ruleid: ocw.skipped-policy-test
it.skipIf(process.env.CI)("denies cross-tenant reads", () => {});
// ruleid: ocw.skipped-policy-test
describe.runIf(false)("denies cross-tenant reads", () => {});
// ruleid: ocw.skipped-policy-test
xit("denies cross-tenant reads", () => {});
// ruleid: ocw.skipped-policy-test
xdescribe("denies cross-tenant reads", () => {});
// ok: ocw.skipped-policy-test
it("denies cross-tenant reads", () => {});

// ruleid: ocw.ai-telemetry-records-prompts
streamText({ model, messages, experimental_telemetry: { isEnabled: true } });
// ruleid: ocw.ai-telemetry-records-prompts
generateText({ model, prompt, experimental_telemetry: { isEnabled: true, recordInputs: false } });
// ruleid: ocw.ai-telemetry-records-prompts
generateText({ model, prompt, experimental_telemetry: telemetrySettings });
// ruleid: ocw.ai-telemetry-records-prompts
streamText({ model, messages, telemetry: { functionId: "chat" } });
// ok: ocw.ai-telemetry-records-prompts
streamText({ model, messages, experimental_telemetry: { isEnabled: true, recordInputs: false, recordOutputs: false } });
// ok: ocw.ai-telemetry-records-prompts
streamText({ model, messages, experimental_telemetry: { recordOutputs: false, functionId: "x", recordInputs: false } });
// ok: ocw.ai-telemetry-records-prompts
streamText({ model, messages, telemetry: { recordInputs: false, recordOutputs: false } });
// ok: ocw.ai-telemetry-records-prompts
generateText({ model, prompt, experimental_telemetry: { isEnabled: false } });
// ok: ocw.ai-telemetry-records-prompts
const sdk = new NodeSDK({ telemetry: { serviceName: "ocw-api" } });

// ruleid: ocw.raw-egress, ocw.web-research-egress
const r1 = await fetch("https://example.com");
// ruleid: ocw.raw-egress, ocw.web-research-egress
const r2 = await globalThis.fetch(url);
// ruleid: ocw.raw-egress, ocw.web-research-egress
import { Agent } from "undici";
// ruleid: ocw.raw-egress, ocw.web-research-egress
import https from "node:https";
// ruleid: ocw.raw-egress, ocw.web-research-egress
import { request } from "http";
// ruleid: ocw.raw-egress, ocw.web-research-egress
import * as net from "node:net";
// ruleid: ocw.raw-egress, ocw.web-research-egress
import { connect } from "node:net";
// ruleid: ocw.raw-egress, ocw.web-research-egress
const tls = require("node:tls");
// ruleid: ocw.raw-egress, ocw.web-research-egress
const lazy = await import("undici");
// ruleid: ocw.raw-egress, ocw.web-research-egress
import { createConnection } from "node:net";
// ruleid: ocw.raw-egress, ocw.web-research-egress
import http from "node:http";
// ok: ocw.raw-egress
import { createEgressProxy } from "./proxy.ts";
// ok: ocw.raw-egress
const r3 = await egressFor(env).fetch("https://example.com");
// ok: ocw.raw-egress
const r4 = await egress.bound(policy)(url);
// ok: ocw.raw-egress
import { BlockList, isIP } from "node:net";
// ok: ocw.raw-egress
import type { Socket } from "node:net";

// ruleid: ocw.raw-auth-mode
const inCell = server.authMode === "org_secret";
// ruleid: ocw.raw-auth-mode
const proxied = server.authMode !== "org_secret";
// ruleid: ocw.raw-auth-mode
const leftSide = "org_secret" === mode;
// ruleid: ocw.raw-auth-mode
const leftSideNot = "org_secret" !== input.authMode;
// ruleid: ocw.raw-auth-mode
const cellRows = await tx.select().from(mcpServers).where(eq(mcpServers.authMode, "org_secret"));
// ruleid: ocw.raw-auth-mode
const proxyRows = await tx.select().from(mcpServers).where(ne(mcpServers.authMode, "org_secret"));
// ok: ocw.raw-auth-mode
const rendered = rendersInCell(server.authMode);
// ok: ocw.raw-auth-mode
const perMember = isPerMemberMode(m);
// ok: ocw.raw-auth-mode
const cellModes = await tx.select().from(mcpServers).where(inArray(mcpServers.authMode, CELL_MODES));
// ok: ocw.raw-auth-mode
const defaultMode: ConnectorAuthMode = "org_secret";
// ok: ocw.raw-auth-mode
const memberKey = server.authMode === "per_member_secret";
// ok: ocw.raw-auth-mode
setAuthMode("org_secret");
// 07.14 review IN-03: the loose operators, switch cases and list membership are raw comparisons too.
// ruleid: ocw.raw-auth-mode
const loose = server.authMode == "org_secret";
// ruleid: ocw.raw-auth-mode
const looseNot = "org_secret" != server.authMode;
switch (server.authMode) {
  // ruleid: ocw.raw-auth-mode
  case "org_secret":
    break;
  // ok: ocw.raw-auth-mode
  case "per_member_oauth":
    break;
}
// ruleid: ocw.raw-auth-mode
const listed = ["org_secret", "per_member_secret"].includes(server.authMode);
// ruleid: ocw.raw-auth-mode
const listedRows = await tx.select().from(mcpServers).where(inArray(mcpServers.authMode, ["org_secret"]));
// ruleid: ocw.raw-auth-mode
const notListedRows = await tx.select().from(mcpServers).where(notInArray(mcpServers.authMode, ["org_secret"]));
// ok: ocw.raw-auth-mode
const memberListed = ["per_member_oauth", "per_member_secret"].includes(server.authMode);
// ok: ocw.raw-auth-mode
const modes: ConnectorAuthMode[] = ["org_secret", "org_oauth"];

// 07.17.1.1.2 PD-19, P1 (ADR-0042 § 14): a task audit carries ids, counts, reasons and durations, never the bot's text.
// ruleid: ocw.bot-task-text-in-audit
await core.audit.record(tx, { action: "bot.task_started", actorKind: "agent", metadata: { taskId, goal } });
// ruleid: ocw.bot-task-text-in-audit
await core.audit.record(tx, { action: "bot.task_continued", metadata: { taskId: task.id, progress: body.progress } });
// ruleid: ocw.bot-task-text-in-audit
await core.audit.record(tx, { metadata: { taskId, summary: body.summary }, action: "bot.task_finished" });
// ruleid: ocw.bot-task-text-in-audit
await core.audit.record(tx, { ...auditBase, action: "bot.task_refused", metadata: { ...ids, nextStep } });
// ruleid: ocw.bot-task-text-in-audit
await core.audit.record(tx, {
  action: "bot.task_stopped",
  resourceType: "bot_task",
  metadata: { taskId: task.id, turnsUsed, goal: task.goal },
});
// ruleid: ocw.bot-task-text-in-audit
await auditTask(tx, core, "bot.task_finished", task, { turnsUsed, summary: body.summary });
// ok: ocw.bot-task-text-in-audit
await core.audit.record(tx, { action: "bot.task_started", metadata: { taskId, turnsUsed } });
// ok: ocw.bot-task-text-in-audit
await core.audit.record(tx, { action: "bot.task_stopped", metadata: { taskId, reason: "budget_turns", byUserId } });
// ok: ocw.bot-task-text-in-audit
await auditTask(tx, core, "bot.task_continued", task, { eventId, turnsUsed, maxTurns, waitKind });
// ok: ocw.bot-task-text-in-audit
await core.audit.record(tx, { action: "bot.work_session_started", metadata: { sessionId, goal: profile.goal } });
// ok: ocw.bot-task-text-in-audit
const taskRow = { goal: body.goal, progress: body.progress, nextStep: body.nextStep, summary: null };
export async function auditTask(tx: Tx, core: Core, action: TaskAction, task: BotTaskRow, metadata: object) {
  // ruleid: ocw.bot-task-text-in-audit
  await core.audit.record(tx, { action, metadata: { taskId: task.id, goal: task.goal, ...metadata } });
}
async function auditTaskRefused(tx: Tx, core: Core, p: Refusal) {
  // ok: ocw.bot-task-text-in-audit
  await core.audit.record(tx, { action: "bot.task_refused", metadata: { taskId: p.task?.id ?? null, code: p.code } });
}

// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.terms_added", metadata: { personId, amountMinor: body.amountMinor } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { metadata: { personId: row.id, displayName }, action: "hr.person_created" });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, {
  action: "hr.route_created",
  resourceType: "hr_pay_route",
  metadata: { routeId: row.id, name: row.name },
});
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.question_asked", metadata: { questionId, question: body.question } });
// ok: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.terms_added", metadata: { personId, termsId: row.id, basis: row.basis } });
// ok: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.settings_updated", metadata: { changed: ["calcDay"] } });
// ok: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "agent.created", metadata: { username, name: body.name } });
// Phase 07.21 (PD-08, PD-17): never an e-mail, a profile value, a note, a file name, a concept or a header either.
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.person_hired", metadata: { personId, email: change.email } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.profile_saved", metadata: { personId, values: body.values } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.receipt_recorded", metadata: { payoutId, note: body.note } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.import_parsed", metadata: { importId, filename: upload.filename } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.import_parsed", metadata: { importId, header: sheet.headers[0] } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.import_previewed", metadata: { importId, concept: row.concept } });
// ruleid: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.invite_created", metadata: { personId, link: invitation.link } });
// ok: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.profile_saved", metadata: { personId, via, state } });
// ok: ocw.hr-amounts-in-audit
await core.audit.record(tx, { action: "hr.import_parsed", metadata: { importId, sheets: 2, rows: 140 } });

// Phase 07.21 (PD-01): exceljs is imported only by the bounded import worker, the export builder and the test helper.
// ruleid: ocw.exceljs-confined
import ExcelJS from "exceljs";
// ruleid: ocw.exceljs-confined
import { Workbook } from "exceljs";
// ruleid: ocw.exceljs-confined
import * as excel from "exceljs";
// ruleid: ocw.exceljs-confined
const excelLib = await import("exceljs");
// ruleid: ocw.exceljs-confined
const excelReq = require("exceljs");
// ok: ocw.exceljs-confined
import { workbookBytes } from "../testing-xlsx";
// Anywhere, the excluded files included: never the streaming namespace, never a file path or a stream (in memory only).
// ruleid: ocw.exceljs-in-memory
const streamReader = new ExcelJS.stream.xlsx.WorkbookReader(input, {});
// ruleid: ocw.exceljs-in-memory
const streamWriter = new excel.stream.xlsx.WorkbookWriter({ filename: "/tmp/pay.xlsx" });
// ruleid: ocw.exceljs-in-memory
await workbook.xlsx.readFile("/tmp/pay.xlsx");
// ruleid: ocw.exceljs-in-memory
await workbook.xlsx.writeFile(target);
// ruleid: ocw.exceljs-in-memory
await workbook.xlsx.read(fileStream);
// ruleid: ocw.exceljs-in-memory
await workbook.xlsx.write(response);
// ruleid: ocw.exceljs-in-memory
await workbook.csv.readFile("/tmp/pay.csv");
// ok: ocw.exceljs-in-memory
await workbook.xlsx.load(buffer);
// ok: ocw.exceljs-in-memory
const exported = await workbook.xlsx.writeBuffer();

// ruleid: ocw.hr-lens-outside-access
await tx.execute(sql`select set_config('app.hr_lens', 'manage', true)`);
// ruleid: ocw.hr-lens-outside-access
const lensSetting = "app.hr_lens";
// ok: ocw.hr-lens-outside-access
await withHrLens(tx, perms, userId, () => listPeople(tx));

// ruleid: ocw.notices-direct-write
await tx.insert(notices).values(row);
// ruleid: ocw.notices-direct-write
await db.insert(notices).values([row]).onConflictDoNothing();
// ruleid: ocw.notices-direct-write
await tx.execute(sql`insert into app.notices (organization_id, user_id, kind) values (${org}, ${userId}, ${kind})`);
// ruleid: ocw.notices-direct-write
await client.query("INSERT INTO app.notices (user_id, kind) VALUES ($1, $2)", [userId, kind]);
// ruleid: ocw.notices-direct-write
await tx.execute(sql`select id, silent from app.insert_notice(${userId}::uuid, ${kind})`);
// ok: ocw.notices-direct-write
await tx.insert(noticeMutes).values(row);
// ok: ocw.notices-direct-write
await tx.select().from(notices);
// ok: ocw.notices-direct-write
await (core.notices ?? createNoticeWriter(core)).write(tx, input);
// ok: ocw.notices-direct-write
// every notice insert goes through app.insert_notice(...) in lib/notices.ts

// Mini app renderers and the one-use port bootstrap (ADR-0073).
// ruleid: ocw.mini-app-render
mount.innerHTML = supplied;
// ruleid: ocw.mini-app-render
frame.srcdoc = supplied;
// ruleid: ocw.mini-app-render
panel.insertAdjacentHTML("beforeend", supplied);
// ok: ocw.mini-app-render
mount.textContent = supplied;
// ok: ocw.mini-app-render
mount.append(document.createTextNode(supplied));
// ruleid: ocw.mini-app-target
window.parent.postMessage(payload, "*", [port]);
// ruleid: ocw.mini-app-target
panel.postMessage(payload, { targetOrigin: "*" });
// ok: ocw.mini-app-target
window.parent.postMessage(hello, origin, [port]);
// ok: ocw.mini-app-target
port.postMessage(reply);

// ruleid: ocw.raw-transport
const wireCheck = server.transport === "sse";
// ruleid: ocw.raw-transport
const remote = "sandboxed-stdio" !== server.transport;
// ruleid: ocw.raw-transport
const apiMatch = server.transport == "http-api";
// ruleid: ocw.raw-transport
const nonStream = server.transport != "streamable-http";
// ruleid: ocw.raw-transport
const byWire = eq(servers.transport, "sse");
// ruleid: ocw.raw-transport
const exceptApi = ne(servers.transport, "http-api");
// ruleid: ocw.raw-transport
const someWire = ["streamable-http", "sse"].includes(server.transport);
// ruleid: ocw.raw-transport
const matching = inArray(servers.transport, ["http-api"]);
// ruleid: ocw.raw-transport
const excluding = notInArray(servers.transport, ["sandboxed-stdio"]);
switch (server.transport) {
  // ruleid: ocw.raw-transport
  case "http-api":
    break;
}
// ok: ocw.raw-transport
const deviceSocket = device.transport === "socket";
// ok: ocw.raw-transport
const wire = mcpWireTransport(server.transport);
