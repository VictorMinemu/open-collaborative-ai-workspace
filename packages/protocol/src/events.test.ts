import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  DeviceToServerFrame,
  EPHEMERAL_SESSION_EVENTS,
  projectPromptChange,
  SESSION_EVENT_PROTOCOL,
  ServerSessionAction,
  SessionEvent,
} from "./index";

const id = randomUUID();
const member = { sessionId: id, userId: randomUUID() };
const prompt = { id: randomUUID(), workSessionId: id, position: 1, status: "queued" };
const commandId = randomUUID();
const tool = { toolUseId: "call-1", name: "Edit", summary: "Check the file" };
const file = { ...member, fileId: randomUUID() };

// One independent positive example for every PRD §35 concept. A projected name is never a second event.
const fixtures = {
  "session.started": { type: "session.started", runtime: "codex", runtimeSessionId: "native" },
  "session.waiting": { type: "session.state", status: "waiting_approval" },
  "session.completed": { type: "session.state", status: "completed" },
  "session.failed": { type: "session.state", status: "failed" },
  "assistant.message": { type: "assistant.message", messageId: "m", text: "Visible" },
  "assistant.thinking": { type: "assistant.thinking", promptId: prompt.id, text: "" },
  "tool.requested": { type: "tool.requested", ...tool },
  "tool.started": { type: "tool.started", ...tool },
  "tool.output": { type: "tool.completed", toolUseId: "call-1", summary: "Done", ok: true, output: "Result" },
  "command.started": { type: "command.started", commandId, summary: "Check" },
  "command.completed": { type: "command.completed", commandId, exitCode: 0 },
  "file.changed": { type: "file.changed", path: "src/file.ts", change: "modified" },
  "git.diff": { type: "diff.result", requestId: commandId, sessionId: id, files: [], patch: "" },
  "approval.requested": {
    type: "approval.requested",
    approvalId: commandId,
    tool: "Edit",
    summary: "Review",
    paths: ["src/file.ts"],
  },
  "approval.resolved": { type: "approval.resolved", approvalId: commandId, decision: "once" },
  "participant.joined": { type: "participant.joined", ...member },
  "participant.left": { type: "participant.left", ...member },
  "participant.typing": { type: "participant.typing", ...member, typing: true },
  "prompt.created": prompt,
  "prompt.updated": { ...prompt, status: "running" },
  "prompt.queued": prompt,
  "prompt.reordered": { ...prompt, position: 2 },
  "prompt.cancelled": { ...prompt, status: "cancelled" },
  "execution.steered": { type: "prompt.steered", promptId: randomUUID(), intoPromptId: prompt.id },
  "file.requested": { type: "file.requested", ...file },
  "file.shared": { type: "file.shared", ...file },
  "file.downloaded": { type: "file.downloaded", ...file },
  "artifact.created": { type: "artifact.created", sessionId: id, artifactId: randomUUID() },
  "session.followed": { type: "session.followed", ...member },
  "permission.denied": { type: "permission.denied", ...member },
} satisfies Record<keyof typeof SESSION_EVENT_PROTOCOL, unknown>;

const frame = (event: unknown) => ({ type: "event", sessionId: id, event });

it("enumerates all 30 PRD concepts with their real producer, direction and audience", () => {
  expect(Object.keys(SESSION_EVENT_PROTOCOL).sort()).toEqual(Object.keys(fixtures).sort());
  expect(Object.keys(fixtures)).toHaveLength(30);
  for (const name of Object.keys(fixtures) as Array<keyof typeof fixtures>) {
    const value = fixtures[name];
    const entry = SESSION_EVENT_PROTOCOL[name];
    expect(entry.schema.safeParse(value).success, name).toBe(true);
    expect(entry.schema.safeParse({}).success, name).toBe(false);
    const server =
      name.startsWith("participant.") ||
      name.startsWith("prompt.") ||
      [
        "file.requested",
        "file.shared",
        "file.downloaded",
        "artifact.created",
        "session.followed",
        "permission.denied",
      ].includes(name);
    const diff = name === "git.diff";
    expect(entry.producer, name).toBe(server ? "api" : diff ? "daemon" : "adapter");
    expect(entry.direction, name).toBe(server ? "api-to-member" : "device-to-api");
    expect(entry.wire, name).toBe("type" in value ? value.type : "prompt.updated");
    expect(entry.delivery, name).toBe(
      name === "participant.typing" ? "ephemeral" : diff ? "response" : "durable",
    );
    expect(entry.audience, name).toBe(
      diff || name === "permission.denied" || name === "session.followed"
        ? "requester"
        : name === "artifact.created"
          ? "artifact-readers"
          : name.startsWith("file.") && name !== "file.changed"
            ? "file-readers"
            : "session-readers",
    );
    expect(DeviceToServerFrame.safeParse(diff ? value : frame(value)).success, name).toBe(!server);
    if (server) expect(SessionEvent.safeParse({ type: name, ...member }).success, name).toBe(false);
  }
});

it("projects a single queue update without inventing a join or repeating prompt text", () => {
  expect(projectPromptChange(null, { ...prompt, body: "Private" })).toEqual({
    name: "prompt.created",
    prompt,
  });
  expect(projectPromptChange(prompt, { ...prompt, status: "running" })?.name).toBe("prompt.updated");
  expect(projectPromptChange({ ...prompt, status: "dispatched" }, prompt)?.name).toBe("prompt.queued");
  expect(projectPromptChange(prompt, { ...prompt, position: 2 })?.name).toBe("prompt.reordered");
  expect(projectPromptChange(prompt, { ...prompt, status: "cancelled" })?.name).toBe("prompt.cancelled");
  expect(projectPromptChange(prompt, { ...prompt, workSessionId: randomUUID() })).toBeNull();
  expect(
    SESSION_EVENT_PROTOCOL["execution.steered"].schema.safeParse({
      type: "prompt.started",
      promptId: id,
      fromSteer: true,
    }).success,
  ).toBe(false);
  expect(
    SESSION_EVENT_PROTOCOL["session.failed"].schema.safeParse(fixtures["session.completed"]).success,
  ).toBe(false);
  expect(SESSION_EVENT_PROTOCOL["prompt.cancelled"].schema.safeParse(prompt).success).toBe(false);
});

it("keeps private actions out of the device union and typing and deltas out of replay", () => {
  expect(EPHEMERAL_SESSION_EVENTS.has("assistant.delta")).toBe(true);
  expect(EPHEMERAL_SESSION_EVENTS.has("participant.typing")).toBe(true);
  expect(EPHEMERAL_SESSION_EVENTS.has("assistant.message")).toBe(false);
  for (const event of [
    fixtures["permission.denied"],
    fixtures["file.shared"],
    fixtures["session.followed"],
  ]) {
    expect(ServerSessionAction.safeParse({ ...event, path: "src/a.ts" }).success).toBe(false);
    expect(DeviceToServerFrame.safeParse(frame(event)).success).toBe(false);
  }
});

it("rejects unbounded or unsafe adapter fields without converting unknown wire input to runtime.raw", () => {
  const secret = ["sk", "ant", "api03", "a".repeat(32)].join("-");
  for (const bad of [
    ...["/tmp/member", "../../member", "C:\\folder", "~/.key", `src/${secret}`, "src/\u0000file"].map(
      (path) => ({ ...fixtures["file.changed"], path }),
    ),
    { ...fixtures["file.changed"], fileId: randomUUID() },
    { ...fixtures["tool.requested"], summary: "x".repeat(4097) },
    { ...fixtures["command.started"], summary: secret },
    { ...fixtures["command.completed"], exitCode: 0.5 },
    { ...fixtures["approval.resolved"], promptId: "wrong" },
    { type: "runtime.raw", rawType: "future", data: "x".repeat(4097) },
    { type: "runtime.raw", rawType: "future", data: { [secret]: "canary" } },
    { type: "runtime.raw", rawType: "future", data: { path: "/var/private/fixture" } },
    { type: "unsupported" },
  ])
    expect(DeviceToServerFrame.safeParse(frame(bad)).success).toBe(false);
  expect(
    SessionEvent.parse({ type: "runtime.raw", rawType: "system/future", data: { path: "src/a.ts" } }),
  ).toMatchObject({ type: "runtime.raw" });
});
