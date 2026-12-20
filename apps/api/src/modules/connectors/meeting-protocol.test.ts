import { expect, it } from "vitest";
import { meetingTool, pinnedTool, readTranscriptPage } from "./meeting-protocol";

it("matches only closed, approved, side-effect-free connector methods and schemas", () => {
  const name = "plaud_transcript_read";
  const tool = {
    name,
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: "object",
      required: ["id", "revision"],
      additionalProperties: false,
      properties: { cursor: { type: "string" }, id: { type: "string" }, revision: { type: "string" } },
    },
  };
  expect(pinnedTool(tool, name)).toBe(true);
  for (const change of [
    { name: "read" },
    { destructive: true },
    { readOnly: false },
    { inputSchema: { ...tool.inputSchema, additionalProperties: true } },
    {
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, url: { type: "string" } },
      },
    },
  ])
    expect(pinnedTool({ ...tool, ...change }, name)).toBe(false);
  expect(meetingTool("post_message")).toBeNull();
});
it("refuses incomplete, malformed, unbounded and unselected transcript results", () => {
  const range = { id: "r1", text: "A decision", startMs: 0, endMs: 500 };
  const key = { id: "recording-1", revision: "v1" };
  const page = { ...key, next: null, ranges: [range] };
  expect(readTranscriptPage(page, key)).toEqual(page);
  for (const change of [
    { id: "other" },
    { next: "https://unapproved.invalid" },
    { revision: "v2" },
    { url: "x" },
    { ranges: [] },
    { ranges: [{ ...range, text: "a".repeat(66000) }] },
  ])
    expect(() => readTranscriptPage({ ...page, ...change }, key)).toThrow();
});

import { shapeTool } from "./mcp-client";

it("rejects contradictory live upstream safety annotations even for an exact read schema", () => {
  const name = "plaud_recordings_list";
  const candidate = shapeTool({
    name,
    annotations: { readOnlyHint: true, destructiveHint: true },
    inputSchema: {
      type: "object",
      required: [],
      properties: { cursor: { type: "string" } },
      additionalProperties: false,
    },
  });
  expect(candidate && pinnedTool(candidate, name)).toBe(false);
});
