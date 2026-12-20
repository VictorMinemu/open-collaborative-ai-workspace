import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  AckFrame,
  DeviceToServerFrame,
  ServerToDeviceFrame,
  SessionArtifactAck,
  SessionArtifactFailure,
} from "./device-link";
import * as detector from "./sensitive-data";
import {
  inspectSessionArtifact,
  SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  SessionArtifactList,
  SessionArtifactManifest,
  SessionArtifactPublishRequest,
  SessionArtifactTransferStatus,
  sessionArtifactContentType,
} from "./session-artifacts";
import { WORK_PROJECT_LIMITS } from "./work-projects";

const operationId = randomUUID();
const user = "701fcfb4-a93b-47dc-b7c2-9a48f75b98d0";
const selection = { checkoutGeneration: randomUUID(), handle: "a".repeat(80) };
const request = { operationId, policyRevision: 4, recipientIds: [user], selection };

it("bounds a per-viewer sharing decision without widening the artifact list", () => {
  const sharing = {
    mode: "encrypted_only",
    checkoutGeneration: selection.checkoutGeneration,
    retentionDays: 20,
    policyRevision: 1,
    recipientIds: [user],
  };
  expect(SessionArtifactList.parse({ items: [] })).toEqual({ items: [] });
  for (const value of [
    sharing,
    { ...sharing, checkoutGeneration: null },
    { mode: "disabled" },
    { mode: "unavailable" },
  ]) {
    expect(SessionArtifactList.safeParse({ items: [], sharing: value }).success).toBe(true);
  }
  for (const bad of [
    { ...sharing, recipientIds: [user, user.toUpperCase()] },
    {
      ...sharing,
      recipientIds: Array.from({ length: WORK_PROJECT_LIMITS.viewersMax + 1 }, () => randomUUID()),
    },
    { ...sharing, retentionDays: 0 },
    { ...sharing, policyRevision: 0 },
    { ...sharing, token: "no" },
    { mode: "disabled", recipientIds: [user] },
  ]) {
    expect(SessionArtifactList.safeParse({ items: [], sharing: bad }).success).toBe(false);
  }
});

it("requires one explicit selection and distinct stable recipient IDs", () => {
  expect(SessionArtifactPublishRequest.parse(request)).toEqual(request);
  expect(SessionArtifactPublishRequest.parse({ ...request, recipientIds: [user.toUpperCase()] })).toEqual(
    request,
  );
  for (const invalid of [
    { operationId, recipientIds: [user], path: "output.txt" },
    { ...request, policyRevision: undefined },
    { ...request, policyRevision: 0 },
    { ...request, paths: ["output.txt"] },
    { ...request, selection: [selection] },
    { ...request, selection: { ...selection, kind: "search" } },
    { ...request, selection: { ...selection, handle: "a".repeat(6145) } },
    { ...request, selection: { ...selection, checkoutGeneration: null } },
    { ...request, recipientIds: ["Alex"] },
    { ...request, recipientIds: [user, user.toUpperCase()] },
    {
      ...request,
      recipientIds: Array.from({ length: WORK_PROJECT_LIMITS.userIdsMax + 1 }, () => randomUUID()),
    },
    { ...request, operationId: null },
  ])
    expect(SessionArtifactPublishRequest.safeParse(invalid).success).toBe(false);
});

const commandId = randomUUID();
const receipt = { transferId: commandId, receiptId: randomUUID() };
const success = { type: "ack", commandId, ok: true, artifactReceipt: receipt };
it("preserves one explicit successful completion receipt inside the existing upstream ACK", () => {
  expect(AckFrame.parse(success)).toStrictEqual(success);
  expect(DeviceToServerFrame.parse(success)).toStrictEqual(success);
  expect(ServerToDeviceFrame.safeParse(success).success).toBe(false);
  for (const bad of [
    { ok: false },
    { ok: undefined },
    { error: "failed" },
    { commandId: randomUUID() },
    { artifactReceipt: { ...receipt, receiptId: "unbound" } },
    { artifactReceipt: { ...receipt, url: "hidden" } },
    { retired: { sessionId: randomUUID(), deviceGeneration: 2 } },
    { checkoutConflict: { reason: "checkout_busy", committed: false } },
  ])
    expect(DeviceToServerFrame.safeParse({ ...success, ...bad }).success).toBe(false);
  const old = { type: "ack", commandId };
  expect(AckFrame.parse(old)).toStrictEqual(old);
});

it("requires the exact completion ACK or a bounded failure, never implicit command success", () => {
  expect(SessionArtifactAck.parse(success)).toStrictEqual(success);
  for (const error of SessionArtifactFailure.options) {
    const failed = { type: "ack", commandId, ok: false, error };
    expect(SessionArtifactAck.parse(failed)).toStrictEqual(failed);
    expect(DeviceToServerFrame.parse(failed)).toStrictEqual(failed);
  }
  for (const bad of [
    { type: "ack", commandId },
    { type: "ack", commandId, ok: true },
    { type: "ack", commandId, ok: false },
    { type: "ack", commandId, ok: false, error: "free text" },
    { ...success, ok: false, error: "expired" },
    { ...success, receiptId: randomUUID() },
    { ...success, commandId: randomUUID() },
    { ...success, artifactReceipt: { ...receipt, receiptId: null } },
  ])
    expect(SessionArtifactAck.safeParse(bad).success).toBe(false);
});

it("keeps manifest metadata bounded and excludes unchecked bytes and storage instructions", () => {
  const manifest = {
    sizeBytes: 42,
    sha256: "b".repeat(64),
    contentType: "text/plain",
    policyRevision: 1,
    checks: "passed",
  };
  expect(SessionArtifactManifest.parse(manifest)).toStrictEqual(manifest);
  for (const extra of [
    { sizeBytes: -1 },
    { sizeBytes: 1.5 },
    { sizeBytes: 2 ** 40 },
    { sizeBytes: SESSION_ARTIFACT_DOCUMENT_MAX_BYTES + 1 },
    { contentType: "application/pdf" },
    { contentType: "text/html" },
    { sha256: "b".repeat(63) },
    { sha256: "x".repeat(64) },
    { contentType: "text" },
    { contentType: "text/plain\r\n" },
    { contentType: "a/".padEnd(260, "b") },
    { policyRevision: 0 },
    { checks: "unchecked" },
    { checks: undefined },
    { bytes: [] },
    { path: "source" },
    { url: "storage" },
    { headers: {} },
    { secret: "extra" },
  ])
    expect(SessionArtifactManifest.safeParse({ ...manifest, ...extra }).success).toBe(false);
});

it("exposes one requester status with no storage or private source fields", () => {
  const transferId = commandId;
  const pending = { transferId, status: "pending", expiresAt: new Date().toISOString() };
  const published = { transferId, status: "published", artifactId: randomUUID() };
  const failed = { transferId, status: "failed", error: "expired" };
  for (const value of [pending, published, failed]) {
    expect(SessionArtifactTransferStatus.parse(value)).toStrictEqual(value);
    expect(SessionArtifactTransferStatus.safeParse({ ...value, path: "extra" }).success).toBe(false);
  }
  for (const invalid of [
    { transferId, status: "published" },
    { ...pending, artifactId: randomUUID() },
    { ...published, error: "unavailable" },
    { ...failed, error: "raw detail" },
    { ...failed, status: "ready" },
  ])
    expect(SessionArtifactTransferStatus.safeParse(invalid).success).toBe(false);
});

const encode = (text: string) => new TextEncoder().encode(text);
it.each([
  ["summary.txt", "text/plain"],
  ["reports/out.MD", "text/markdown"],
  ["report.markdown", "text/markdown"],
])("accepts the exact ordinary document declaration (%s)", (name, type) => {
  expect(sessionArtifactContentType(name)).toBe(type);
  for (const text of ["", "\uFEFF# Review\r\n\tDone ✓", "Contact person@example.test."]) {
    expect(inspectSessionArtifact(name, type, encode(text))).toStrictEqual({ ok: true, contentType: type });
  }
});

it.each([
  ["report.md", "text/plain"],
  ["report.txt", "text/markdown"],
  ["report.md", "text/markdown; charset=utf-8"],
  ["report.md", "text/markdown\r\n"],
  ["report.md", "TEXT/MARKDOWN"],
  ["report.md", "application/octet-stream"],
  ["report.md.exe", "text/markdown"],
  ["document.html", "text/html"],
  ["nested/.env.txt", "text/plain"],
  ["output.js", "text/plain"],
  ["report", "text/plain"],
  ["NUL.txt", "text/plain"],
  ["image.jpg", "image/jpeg"],
])("rejects a contradictory or unsupported declaration (%#)", (name, type) => {
  expect(inspectSessionArtifact(name, type, encode("Report"))).toEqual({
    ok: false,
    error: "unsafe_content",
  });
});

it.each([
  Uint8Array.of(0xff, 0xd8, 0xff, 0xe0),
  Uint8Array.of(0xc3, 0x28),
  Uint8Array.of(0x7f, 69, 76, 70),
  encode("binary\u0000data"),
  encode("MZ executable"),
  encode("%PDF-1.7"),
  encode("%!PS"),
  encode("#!/bin/sh"),
  encode("@echo off"),
  encode("console.log('demo')"),
  encode('<?xml version="1.0"?>'),
  encode("Summary\n<svg></svg>"),
  encode("<!doctype html>"),
  encode("Text\n<script>"),
  encode("[link](javascript:example)"),
  encode("[link](data:text/html,example)"),
  encode("Report\n[link](file:///example)"),
  encode(`${" ".repeat(65534)}<script>`),
  encode(" ".repeat(65534) + ["DB_", "PASSWORD", "=", "sample-only"].join("")),
  encode(
    " ".repeat(SESSION_ARTIFACT_DOCUMENT_MAX_BYTES - 23) + ["DB_", "PASSWORD", "=", "sample-only"].join(""),
  ),
])("rejects active, binary or blocked data with a fixed code (%#)", (bytes) => {
  expect(inspectSessionArtifact("report.md", "text/markdown", bytes)).toEqual({
    ok: false,
    error: "unsafe_content",
  });
});

it("inspects the complete bounded input and rejects even one byte over the limit", () => {
  const bytes = encode(" ".repeat(SESSION_ARTIFACT_DOCUMENT_MAX_BYTES));
  expect(inspectSessionArtifact("note.txt", "text/plain", bytes)).toEqual({
    ok: true,
    contentType: "text/plain",
  });
  expect(inspectSessionArtifact("note.txt", "text/plain", new Uint8Array(bytes.length + 1))).toEqual({
    ok: false,
    error: "too_large",
  });
});

it("withholds findings, paths and checker diagnostics on an unavailable required check", () => {
  const check = vi.spyOn(detector, "detectSensitive").mockImplementation(() => {
    throw Error("unpublished detail");
  });
  try {
    expect(inspectSessionArtifact("private.txt", "text/plain", encode("Title"))).toStrictEqual({
      ok: false,
      error: "check_failed",
    });
  } finally {
    check.mockRestore();
  }
});

it("fails closed if a required inspection finishes after its budget", () => {
  const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(60000);
  try {
    expect(inspectSessionArtifact("report.txt", "text/plain", encode("Title"))).toStrictEqual({
      ok: false,
      error: "check_failed",
    });
  } finally {
    now.mockRestore();
  }
});
