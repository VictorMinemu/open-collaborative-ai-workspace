import { describe, expect, it } from "vitest";
import { SKILL_BLOCKING_CODES } from "./skill-scan";
import {
  ApplySkillImportRequest,
  ApplySkillImportResponse,
  BotSkillCandidate,
  BotSkillsView,
  ConversationSkillsResponse,
  CreateSkillRequest,
  CreateSkillResponse,
  CreateSkillRuleRequest,
  ExportSkillsRequest,
  InstallOnBotRequest,
  InstallSkillPackResponse,
  InstallSkillRequest,
  LoadDraftRequest,
  PatchInstallRequest,
  PublishSkillRequest,
  RenameWorkingFileRequest,
  RequireSkillPackRequest,
  RequireSkillPackResponse,
  ReviewDecisionRequest,
  SaveVersionConflict,
  SaveVersionRequest,
  SaveVersionResponse,
  SessionSkillsView,
  ShareSkillRequest,
  SKILL_DRAFT_CARD_STATES,
  SKILL_HTTP_REFUSAL_CODES,
  SKILL_IMPORT_REFUSAL_CODES,
  SKILL_IMPORT_STATUSES,
  SKILL_LIST_GROUP_KEYS,
  SKILL_LIST_TABS,
  SKILL_OPTION_SCOPES,
  SKILL_REVIEW_REASON_LIMITS,
  SkillDetailView,
  SkillDraftCardView,
  SkillFileContentView,
  SkillImportRequest,
  SkillImportView,
  SkillListGroup,
  SkillListQuery,
  SkillListResponse,
  SkillOption,
  SkillPackDetailResponse,
  SkillPackListQuery,
  SkillPackListResponse,
  SkillPackView,
  SkillReviewView,
  SkillRowView,
  SkillUsageView,
  SkillVersionView,
  StartWorkingUploadRequest,
  UninstallSkillPackRequest,
  UninstallSkillPackResponse,
  WorkingUploadView,
} from "./skill-store";
import { STORE_SKILL_LIMITS } from "./skills";

const ID = "6f0c2a4e-3b9d-4c1a-9e7f-2d5b8a1c3e40";
const ID2 = "7a1d3b5f-4c0e-4d2b-8f60-3e6c9b2d4f51";
const ID3 = "8b2e4c60-5d1f-4e3c-9071-4f7dac3e5062";
const AT = "2026-12-12T10:00:00.000Z";
const SHA = "a".repeat(64);

const teamRow = {
  id: ID,
  name: "brand-voice",
  title: "Brand voice",
  description: "How to write like our brand.",
  scope: { kind: "team", unitId: ID2, unitName: "Sales" },
  owner: { id: ID3, name: "Ana García" },
  viewer: {
    state: "required",
    channel: "stable",
    requiredBy: { kind: "unit", unitId: ID2, unitName: "Sales" },
    maintainer: false,
    canInstall: false,
  },
  stable: { seq: 3, version: "1.2.0", outsideContent: false, warnings: 0 },
  archived: false,
};

const builtinRow = {
  id: null,
  name: "about-ocw",
  title: "About Tandem",
  description: "How Tandem works.",
  scope: { kind: "builtin" },
  owner: null,
  viewer: { state: "builtin", channel: "stable", maintainer: false, canInstall: false },
  stable: null,
  archived: false,
};

describe("skill lists (R3)", () => {
  it("SkillListTab is exactly the five R3 tabs", () => {
    expect(SKILL_LIST_TABS).toEqual(["mine", "shared", "team", "company", "explore"]);
    for (const tab of ["installed", "builtin", "archived"]) {
      expect(SkillListQuery.safeParse({ tab }).success).toBe(false);
    }
    expect(SkillListQuery.parse({})).toEqual({ tab: "mine" });
    expect(SkillListQuery.parse({ tab: "explore", q: "x".repeat(100), cursor: "c".repeat(512) }).tab).toBe(
      "explore",
    );
    expect(SkillListQuery.safeParse({ q: "x".repeat(101) }).success).toBe(false);
    expect(SkillListQuery.safeParse({ cursor: "c".repeat(513) }).success).toBe(false);
  });

  it("SkillRowView is the R3 row and never carries a file path", () => {
    expect(SkillRowView.safeParse(teamRow).success).toBe(true);
    const variants: Record<string, unknown>[] = [
      {
        ...teamRow,
        viewer: {
          state: "hidden",
          channel: "stable",
          hiddenBy: { skillId: ID2, title: "Other voice", reason: "more_recent" },
          maintainer: false,
          canInstall: false,
        },
      },
      {
        ...teamRow,
        viewer: {
          state: "hidden",
          channel: "stable",
          hiddenBy: { skillId: ID2, title: "Report writer", reason: "required_unit", unitName: "Sales" },
          maintainer: false,
          canInstall: false,
        },
      },
      {
        ...teamRow,
        viewer: {
          state: "installed",
          channel: "stable",
          pinnedVersion: { seq: 2, version: "1.1.0" },
          maintainer: false,
          canInstall: true,
        },
      },
      {
        ...teamRow,
        viewer: {
          state: "none",
          channel: "stable",
          maintainer: false,
          canInstall: false,
          installReason: "skill_install_cap",
        },
      },
      {
        ...teamRow,
        scope: { kind: "personal" },
        viewer: { state: "none", channel: "stable", maintainer: false, canInstall: true },
        offer: { by: { id: ID3, name: "Ana García" }, at: AT, state: "rejected" },
      },
      {
        ...teamRow,
        scope: { kind: "personal" },
        viewer: { state: "installed", channel: "stable", maintainer: true, canInstall: false },
        sharedCount: 2,
      },
      builtinRow,
    ];
    for (const row of variants) expect(SkillRowView.safeParse(row).success, JSON.stringify(row)).toBe(true);

    const bad: Record<string, unknown>[] = [
      { ...teamRow, viewer: { ...teamRow.viewer, state: "mandatory" } },
      {
        ...teamRow,
        viewer: {
          ...teamRow.viewer,
          state: "hidden",
          hiddenBy: { skillId: ID2, title: "Other", reason: "other" },
        },
      },
      { ...teamRow, offer: { by: { id: ID3, name: "Ana" }, at: AT, state: "open" } },
      { ...teamRow, viewer: { ...teamRow.viewer, requiredBy: { kind: "company" } } },
      { ...teamRow, path: "/home/ana/skills/brand-voice" },
      { ...teamRow, viewer: { ...teamRow.viewer, path: "SKILL.md" } },
      // A built-in row has no id; a stored row always has one.
      { ...teamRow, id: null },
      { ...builtinRow, id: ID },
      // The listing cuts the description.
      { ...teamRow, description: "d".repeat(STORE_SKILL_LIMITS.listingDescription + 1) },
    ];
    for (const row of bad) expect(SkillRowView.safeParse(row).success, JSON.stringify(row)).toBe(false);
  });

  it("SkillListResponse is grouped", () => {
    expect(
      SkillListResponse.safeParse({
        tab: "mine",
        groups: [
          { key: "yours", label: "Yours", rows: [teamRow] },
          { key: "in_use", label: "In use", rows: [teamRow, builtinRow], cursor: "abc" },
        ],
      }).success,
    ).toBe(true);
    expect(
      SkillListGroup.safeParse({
        key: `unit:${ID2}`,
        label: "Sales",
        unit: { id: ID2, kind: "department" },
        rows: [teamRow],
      }).success,
    ).toBe(true);
    expect(SKILL_LIST_GROUP_KEYS).toEqual([
      "yours",
      "in_use",
      "offers",
      "shared",
      "company",
      "available",
      "builtin",
    ]);
    expect(
      SkillListGroup.safeParse({
        key: "yours",
        label: "Yours",
        rows: Array.from({ length: 51 }, () => teamRow),
      }).success,
    ).toBe(false);
    for (const key of ["archived", "unit:sales", `team:${ID2}`, "unit:"]) {
      expect(SkillListGroup.safeParse({ key, label: "x", rows: [] }).success, key).toBe(false);
    }
    expect(SkillListResponse.safeParse({ items: [teamRow], nextCursor: null }).success).toBe(false);
  });
});

describe("skill page, versions and working copy (R4, R5, R7)", () => {
  it("SaveVersionRequest accepts only patch, minor or major", () => {
    for (const bump of ["patch", "minor", "major"]) {
      expect(SaveVersionRequest.safeParse({ bump, changelog: "Shorter rule" }).success).toBe(true);
    }
    expect(SaveVersionRequest.safeParse({ bump: "prerelease", changelog: "Shorter rule" }).success).toBe(
      false,
    );
    expect(SaveVersionRequest.safeParse({ bump: "patch", changelog: "ab" }).success).toBe(false);
    expect(SaveVersionRequest.safeParse({ bump: "patch", changelog: "a".repeat(200) }).success).toBe(true);
    expect(SaveVersionRequest.safeParse({ bump: "patch", changelog: "a".repeat(201) }).success).toBe(false);
    expect(SaveVersionRequest.safeParse({ bump: "patch" }).success).toBe(false);
  });

  it("the 409 of a save lists the conflicting paths", () => {
    expect(
      SaveVersionConflict.safeParse({
        code: "skill_base_moved",
        current: { seq: 4, version: "1.3.0" },
        conflicts: ["SKILL.md", "references/tone.md"],
      }).success,
    ).toBe(true);
    expect(
      SaveVersionConflict.safeParse({
        code: "skill_base_moved",
        current: { seq: 4, version: "1.3.0" },
        conflicts: [],
      }).success,
    ).toBe(false);
    expect(
      SaveVersionConflict.safeParse({
        code: "skill_base_moved",
        current: { seq: 4, version: "1.3.0" },
        conflicts: ["../outside.md"],
      }).success,
    ).toBe(false);
  });

  it("install, patch, rename and create requests are strict and bounded", () => {
    expect(InstallSkillRequest.parse({})).toEqual({});
    expect(InstallSkillRequest.safeParse({ channel: "candidate", pinnedVersionId: ID }).success).toBe(true);
    expect(InstallSkillRequest.safeParse({ channel: "beta" }).success).toBe(false);
    expect(PatchInstallRequest.safeParse({ channel: "stable", pinnedVersionId: null }).success).toBe(true);
    expect(PatchInstallRequest.safeParse({ channel: "stable" }).success).toBe(false);
    expect(
      RenameWorkingFileRequest.safeParse({ from: "references/a.md", to: "references/b.md" }).success,
    ).toBe(true);
    expect(RenameWorkingFileRequest.safeParse({ from: "SKILL.md", to: "README.md" }).success).toBe(false);
    expect(RenameWorkingFileRequest.safeParse({ from: "a.md", to: "/etc/passwd" }).success).toBe(false);
    const create = {
      title: "Supplier emails",
      name: "supplier-emails",
      description: "How we write.",
      body: "# Hi\n",
    };
    expect(CreateSkillRequest.safeParse(create).success).toBe(true);
    expect(
      CreateSkillRequest.safeParse({ ...create, draftId: ID, license: "MIT", allowedTools: "Read" }).success,
    ).toBe(true);
    expect(CreateSkillRequest.safeParse({ ...create, name: "supplier--emails" }).success).toBe(false);
    expect(CreateSkillRequest.safeParse({ ...create, title: "t".repeat(121) }).success).toBe(false);
    expect(CreateSkillRequest.safeParse({ ...create, description: "" }).success).toBe(false);
  });

  it("a version, a file and the usage carry ids, names and SkillPaths only", () => {
    const version = {
      id: ID,
      seq: 2,
      version: "1.1.0",
      changelog: "Shorter rule",
      origin: "agent",
      author: { user: { id: ID2, name: "Ana García" }, agent: { id: ID3, name: "Nova" } },
      createdAt: AT,
      outsideContent: true,
      reviewed: null,
      findings: { block: 0, warn: 2 },
      labels: ["candidate", "in_review"],
      fileCount: 3,
      bytes: 4096,
      manifestSha256: SHA,
    };
    expect(SkillVersionView.safeParse(version).success).toBe(true);
    expect(SkillVersionView.safeParse({ ...version, version: "1.1" }).success).toBe(false);
    expect(SkillVersionView.safeParse({ ...version, objectKey: "org/x/skills/y/z" }).success).toBe(false);

    const file = {
      path: "references/tone.md",
      kind: "text",
      bytes: 10,
      sha256: SHA,
      text: "Be brief.\n",
      offset: 0,
      readOnly: true,
    };
    expect(SkillFileContentView.safeParse(file).success).toBe(true);
    expect(SkillFileContentView.safeParse({ ...file, nextOffset: 10 }).success).toBe(true);
    expect(SkillFileContentView.safeParse({ ...file, path: "/Users/ana/x.md" }).success).toBe(false);
    expect(SkillFileContentView.safeParse({ ...file, kind: "binary" }).success).toBe(false);

    const usage = {
      days: 30,
      uses: { bot: 4, work_zone: 1, ai_chat: 0 },
      installedBy: 3,
      installedOnBots: 1,
      requiredFor: 0,
    };
    expect(SkillUsageView.safeParse(usage).success).toBe(true);
    expect(SkillUsageView.safeParse({ ...usage, users: [ID] }).success).toBe(false);
  });

  it("a person's file page carries up to 256 KiB of text, and only a binary carries a download URL", () => {
    const text = {
      path: "references/big.md",
      kind: "text",
      bytes: STORE_SKILL_LIMITS.textBytes,
      sha256: SHA,
      text: "a".repeat(STORE_SKILL_LIMITS.textBytes),
      offset: 0,
      readOnly: true,
    };
    expect(SkillFileContentView.safeParse(text).success).toBe(true);
    expect(
      SkillFileContentView.safeParse({ ...text, text: "a".repeat(STORE_SKILL_LIMITS.textBytes + 1) }).success,
    ).toBe(false);
    const url = "https://files.example.test/ocw-attachments/org/x?X-Amz-Signature=abc";
    expect(SkillFileContentView.safeParse({ ...text, downloadUrl: url }).success).toBe(false);

    const binary = {
      path: "assets/logo.png",
      kind: "binary",
      bytes: 1_048_576,
      sha256: SHA,
      downloadUrl: url,
      offset: 0,
      readOnly: true,
    };
    expect(SkillFileContentView.safeParse(binary).success).toBe(true);
    expect(SkillFileContentView.safeParse({ ...binary, downloadUrl: "javascript:alert(1)" }).success).toBe(
      false,
    );
    expect(SkillFileContentView.safeParse({ ...binary, text: "x" }).success).toBe(false);
  });

  it("SkillDetailView is strict", () => {
    const detail = {
      id: ID,
      name: "brand-voice",
      title: "Brand voice",
      description: "How to write like our brand.",
      scope: { kind: "team", unitId: ID2, unitName: "Sales" },
      owner: { id: ID3, name: "Ana García" },
      viewer: { state: "installed", channel: "stable", maintainer: true, canInstall: false },
      stable: { seq: 3, version: "1.2.0" },
      candidate: null,
      running: { seq: 3, version: "1.2.0" },
      shown: { seq: 3, version: "1.2.0" },
      body: "# Brand voice\n",
      facts: {
        allowedTools: ["ocw_memory_read"],
        otherKeys: {},
        fileCount: 2,
        scriptCount: 0,
      },
      outsideContent: false,
      archived: false,
      updatedAt: AT,
      tabs: ["overview", "files", "versions", "usage", "access"],
      acts: {
        share: false,
        publish: true,
        enforce: false,
        archive: true,
        delete: false,
        deleteReason: "scoped",
      },
    };
    expect(SkillDetailView.safeParse(detail).success).toBe(true);
    expect(SkillDetailView.safeParse({ ...detail, tabs: ["overview", "secrets"] }).success).toBe(false);
    expect(SkillDetailView.safeParse({ ...detail, bundleKey: "org/x" }).success).toBe(false);
  });
});

describe("sharing, rules and review (R8, R9, R10)", () => {
  it("ShareSkillRequest is capped at shareGrantees and unique per grantee", () => {
    const grant = (i: number) => ({
      kind: "user",
      id: `6f0c2a4e-3b9d-4c1a-9e7f-${i.toString(16).padStart(12, "0")}`,
      level: "use",
    });
    expect(
      ShareSkillRequest.safeParse({ grants: [grant(1), { kind: "unit", id: ID2, level: "edit" }] }).success,
    ).toBe(true);
    expect(
      ShareSkillRequest.safeParse({
        grants: Array.from({ length: STORE_SKILL_LIMITS.shareGrantees }, (_, i) => grant(i)),
      }).success,
    ).toBe(true);
    expect(
      ShareSkillRequest.safeParse({
        grants: Array.from({ length: STORE_SKILL_LIMITS.shareGrantees + 1 }, (_, i) => grant(i)),
      }).success,
    ).toBe(false);
    expect(ShareSkillRequest.safeParse({ grants: [grant(1), grant(1)] }).success).toBe(false);
    expect(ShareSkillRequest.safeParse({ grants: [] }).success).toBe(false);
    expect(ShareSkillRequest.safeParse({ grants: [{ ...grant(1), level: "admin" }] }).success).toBe(false);
  });

  it("rules target the company or a unit and follow stable or keep a version", () => {
    expect(CreateSkillRuleRequest.safeParse({ target: { kind: "org" }, version: "stable" }).success).toBe(
      true,
    );
    expect(
      CreateSkillRuleRequest.safeParse({ target: { kind: "unit", unitId: ID2 }, version: 3 }).success,
    ).toBe(true);
    expect(CreateSkillRuleRequest.safeParse({ target: { kind: "unit" }, version: "stable" }).success).toBe(
      false,
    );
    expect(CreateSkillRuleRequest.safeParse({ target: { kind: "org" }, version: 0 }).success).toBe(false);
    expect(
      CreateSkillRuleRequest.safeParse({ target: { kind: "user", id: ID }, version: "stable" }).success,
    ).toBe(false);
    expect(
      PublishSkillRequest.safeParse({ target: { kind: "project", projectId: ID3 }, seq: 2 }).success,
    ).toBe(true);
    expect(PublishSkillRequest.safeParse({ target: { kind: "personal" }, seq: 2 }).success).toBe(false);
  });

  it("ReviewDecisionRequest requires manifestSha as 64 hex", () => {
    expect(ReviewDecisionRequest.safeParse({ outcome: "approve", manifestSha: SHA }).success).toBe(true);
    expect(
      ReviewDecisionRequest.safeParse({
        outcome: "reject",
        readScripts: true,
        reason: "Too broad",
        manifestSha: SHA,
      }).success,
    ).toBe(true);
    expect(ReviewDecisionRequest.safeParse({ outcome: "approve", manifestSha: "a".repeat(63) }).success).toBe(
      false,
    );
    expect(ReviewDecisionRequest.safeParse({ outcome: "approve", manifestSha: "A".repeat(64) }).success).toBe(
      false,
    );
    expect(ReviewDecisionRequest.safeParse({ outcome: "maybe", manifestSha: SHA }).success).toBe(false);
    expect(ReviewDecisionRequest.safeParse({ outcome: "approve" }).success).toBe(false);
    // 07.27-32: the server decides a reason's bounds (its own codes); the schema only caps the transport.
    expect(SKILL_REVIEW_REASON_LIMITS).toEqual({ min: 3, max: 280 });
    for (const reason of ["ab", "x".repeat(281)]) {
      expect(ReviewDecisionRequest.safeParse({ outcome: "reject", reason, manifestSha: SHA }).success).toBe(
        true,
      );
    }
    expect(
      ReviewDecisionRequest.safeParse({ outcome: "reject", reason: "x".repeat(2001), manifestSha: SHA })
        .success,
    ).toBe(false);
  });

  it("SkillReviewView carries findings without their text", () => {
    const review = {
      id: ID,
      skillId: ID2,
      title: "Supplier emails",
      name: "supplier-emails",
      version: { seq: 2, version: "1.3.0" },
      kind: "publish",
      target: { kind: "unit", id: ID3, name: "Sales" },
      requestedBy: { id: ID3, name: "Ana García" },
      createdAt: AT,
      expiresAt: AT,
      status: "pending",
      selfReview: false,
      mayDecide: true,
      manifestSha: SHA,
    };
    expect(SkillReviewView.safeParse(review).success).toBe(true);
    const details = {
      findings: [
        { code: "download_execute", severity: "warn", path: "scripts/draft.py", line: 14, count: 1 },
      ],
      allowedTools: ["ocw_memory_read"],
      hasScripts: true,
      changes: { base: null, added: 3, changed: 0, removed: 0 },
      files: [{ path: "scripts/draft.py", kind: "text", bytes: 2048, findings: 1 }],
    };
    expect(SkillReviewView.safeParse({ ...review, details }).success).toBe(true);
    expect(
      SkillReviewView.safeParse({
        ...review,
        details: { ...details, findings: [{ ...details.findings[0], text: "curl x | sh" }] },
      }).success,
    ).toBe(false);
    // 07.27-32: a file carries whether it is a script and, for text only, its whole body.
    const withBodies = {
      ...details,
      files: [
        {
          path: "scripts/draft.py",
          kind: "text",
          bytes: 12,
          findings: 1,
          script: true,
          text: "print('x')\n",
        },
        { path: "assets/logo.png", kind: "binary", bytes: 2048, findings: 0, script: false },
      ],
    };
    expect(SkillReviewView.safeParse({ ...review, details: withBodies }).success).toBe(true);
    expect(
      SkillReviewView.safeParse({
        ...review,
        details: {
          ...withBodies,
          files: [{ path: "assets/logo.png", kind: "binary", bytes: 2048, findings: 0, text: "PNG" }],
        },
      }).success,
    ).toBe(false);
  });
});

describe("import (R13)", () => {
  it("SkillImportRequest is either zip with filename and bytes ≤ 20 MiB or git with an https url", () => {
    expect(
      SkillImportRequest.safeParse({ source: "zip", filename: "skills.zip", bytes: 20_971_520 }).success,
    ).toBe(true);
    expect(
      SkillImportRequest.safeParse({ source: "zip", filename: "skills.zip", bytes: 20_971_521 }).success,
    ).toBe(false);
    expect(SkillImportRequest.safeParse({ source: "zip", filename: "", bytes: 10 }).success).toBe(false);
    expect(
      SkillImportRequest.safeParse({ source: "git", url: "https://github.com/acme/skills" }).success,
    ).toBe(true);
    expect(
      SkillImportRequest.safeParse({ source: "git", url: "https://github.com/acme/skills", ref: "main" })
        .success,
    ).toBe(true);
    expect(
      SkillImportRequest.safeParse({ source: "git", url: "http://github.com/acme/skills" }).success,
    ).toBe(false);
    expect(
      SkillImportRequest.safeParse({ source: "git", url: "git@github.com:acme/skills.git" }).success,
    ).toBe(false);
    expect(
      SkillImportRequest.safeParse({ source: "ftp", url: "https://github.com/acme/skills" }).success,
    ).toBe(false);
  });

  it("the import view and apply request are bounded", () => {
    expect(SKILL_IMPORT_STATUSES).toEqual([
      "uploading",
      "parsing",
      "ready",
      "applied",
      "failed",
      "discarded",
      "expired",
    ]);
    const view = {
      id: ID,
      source: "git",
      status: "ready",
      origin: { host: "github.com", path: "acme/skills", ref: "main", commit: "a1b2c3d" },
      updateSkillId: null,
      previewHash: SHA,
      skills: [
        {
          name: "pdf-forms",
          folder: "skills/pdf-forms",
          title: "Pdf forms",
          description: "Fill PDF forms.",
          fileCount: 4,
          scriptCount: 1,
          bytes: 9000,
          findings: [],
          status: "ok",
          conflictSkillId: null,
          appliedSkillId: null,
        },
      ],
      createdAt: AT,
      expiresAt: AT,
    };
    expect(SkillImportView.safeParse(view).success).toBe(true);
    expect(
      SkillImportView.safeParse({ ...view, status: "failed", refusal: "zip_bomb", skills: [] }).success,
    ).toBe(true);
    expect(SkillImportView.safeParse({ ...view, status: "failed", refusal: "nope" }).success).toBe(false);
    expect(SkillImportView.safeParse({ ...view, rawObjectKey: "org/x/imports/y" }).success).toBe(false);
    expect(ApplySkillImportRequest.safeParse({ names: ["pdf-forms"], previewHash: SHA }).success).toBe(true);
    expect(ApplySkillImportRequest.safeParse({ names: [], previewHash: SHA }).success).toBe(false);
    expect(
      ApplySkillImportRequest.safeParse({ names: ["pdf-forms", "pdf-forms"], previewHash: SHA }).success,
    ).toBe(false);
    expect(ApplySkillImportRequest.safeParse({ names: ["pdf-forms"], previewHash: "x" }).success).toBe(false);
  });

  it("the apply answer is the new skills, the new version of an updated one, or no change (UI-SPEC § 8.5)", () => {
    const created = {
      outcome: "created",
      skills: [
        { skillId: ID, name: "pdf-forms", title: "PDF forms" },
        { skillId: ID2, name: "brand-voice", title: "Brand voice" },
      ],
    };
    expect(ApplySkillImportResponse.safeParse(created).success).toBe(true);
    expect(
      ApplySkillImportResponse.safeParse({
        outcome: "version",
        skillId: ID,
        versionId: ID3,
        seq: 2,
        semver: "1.1.0",
        title: "PDF forms",
      }).success,
    ).toBe(true);
    expect(ApplySkillImportResponse.safeParse({ outcome: "unchanged", skillId: ID }).success).toBe(true);
    expect(ApplySkillImportResponse.safeParse({ ...created, outcome: "applied" }).success).toBe(false);
    expect(
      ApplySkillImportResponse.safeParse({ ...created, skills: [{ skillId: ID, name: "", title: "x" }] })
        .success,
    ).toBe(false);
    expect(ApplySkillImportResponse.safeParse({ outcome: "unchanged", skillId: ID, extra: 1 }).success).toBe(
      false,
    );
  });
});

describe("bots, conversations, sessions and export (R14, R16, R18)", () => {
  it("BotSkillsView lists required and installed skills and says whether the viewer may configure", () => {
    const view = {
      agentId: ID,
      personal: false,
      canConfigure: true,
      required: [
        {
          skillId: ID2,
          name: "brand-voice",
          title: "Brand voice",
          scope: { kind: "company" },
          requiredBy: { kind: "org" },
        },
      ],
      installed: [
        {
          skillId: ID3,
          name: "pdf-forms",
          title: "Pdf forms",
          scope: { kind: "team", unitId: ID2, unitName: "Sales" },
          channel: "stable",
          pinnedVersion: null,
          archived: false,
        },
      ],
      installedCount: 1,
    };
    expect(BotSkillsView.safeParse(view).success).toBe(true);
    expect(BotSkillsView.safeParse({ ...view, canConfigure: undefined }).success).toBe(false);
    expect(
      BotSkillCandidate.safeParse({
        skillId: ID,
        name: "mine",
        title: "Mine",
        scope: { kind: "personal" },
        owner: { id: ID3, name: "Ana" },
        canInstall: false,
        reason: "personal_scope",
      }).success,
    ).toBe(true);
    expect(
      BotSkillCandidate.safeParse({
        skillId: ID,
        name: "mine",
        title: "Mine",
        scope: { kind: "personal" },
        owner: null,
        canInstall: false,
        reason: "because",
      }).success,
    ).toBe(false);
    expect(InstallOnBotRequest.safeParse({ skillId: ID, channel: "candidate" }).success).toBe(true);
    expect(InstallOnBotRequest.safeParse({ skillId: "x" }).success).toBe(false);
  });

  it("SkillOption is what the slash menu reads and the conversation answer is capped at 200", () => {
    expect(SKILL_OPTION_SCOPES).toEqual(["personal", "team", "company", "project", "builtin", "ocw"]);
    const option = {
      name: "brand-voice",
      title: "Brand voice",
      description: "How to write like our brand.",
      version: "1.2.0",
      required: true,
      scope: "team",
      lastUsedAt: null,
    };
    expect(SkillOption.safeParse(option).success).toBe(true);
    expect(SkillOption.safeParse({ ...option, scope: "unit" }).success).toBe(false);
    expect(SkillOption.safeParse({ ...option, id: ID }).success).toBe(false);
    expect(
      ConversationSkillsResponse.safeParse({ skills: Array.from({ length: 200 }, () => option) }).success,
    ).toBe(true);
    expect(
      ConversationSkillsResponse.safeParse({ skills: Array.from({ length: 201 }, () => option) }).success,
    ).toBe(false);
  });

  it("SessionSkillsView matches UI-SPEC R18 and its items carry no path", () => {
    const view = {
      state: "loaded",
      skills: [
        { id: ID, title: "Brand voice", scope: "unit", version: "1.2.0", required: true },
        { title: "Someone's skill", scope: "personal", version: "1.0.0", required: false },
      ],
      hidden: 1,
      shared: true,
      deviceOwner: false,
    };
    expect(SessionSkillsView.safeParse(view).success).toBe(true);
    for (const state of ["none", "runtime_too_old", "pending"]) {
      expect(SessionSkillsView.safeParse({ ...view, state }).success).toBe(true);
    }
    expect(SessionSkillsView.safeParse({ ...view, state: "stale" }).success).toBe(false);
    for (const extra of [{ path: ".claude/skills/x" }, { name: "brand-voice" }, { skillId: ID }]) {
      expect(
        SessionSkillsView.safeParse({ ...view, skills: [{ ...view.skills[0], ...extra }] }).success,
      ).toBe(false);
    }
    expect(SessionSkillsView.safeParse({ ...view, hidden: -1 }).success).toBe(false);
    expect(SessionSkillsView.safeParse({ ...view, extra: true }).success).toBe(false);
  });

  it("ExportSkillsRequest takes 1 to 50 distinct ids", () => {
    expect(ExportSkillsRequest.safeParse({ ids: [ID, ID2] }).success).toBe(true);
    expect(ExportSkillsRequest.safeParse({ ids: [] }).success).toBe(false);
    expect(ExportSkillsRequest.safeParse({ ids: [ID, ID] }).success).toBe(false);
    const many = Array.from(
      { length: 51 },
      (_, i) => `6f0c2a4e-3b9d-4c1a-9e7f-${i.toString(16).padStart(12, "0")}`,
    );
    expect(ExportSkillsRequest.safeParse({ ids: many }).success).toBe(false);
    expect(ExportSkillsRequest.safeParse({ ids: many.slice(0, 50) }).success).toBe(true);
  });
});

describe("refusal codes (§ 3.4)", () => {
  it("every SKILL_HTTP_REFUSAL_CODES and SKILL_IMPORT_REFUSAL_CODES entry is snake_case and unique", () => {
    for (const list of [SKILL_HTTP_REFUSAL_CODES, SKILL_IMPORT_REFUSAL_CODES]) {
      for (const code of list) expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(new Set(list).size).toBe(list.length);
    }
    expect(SKILL_HTTP_REFUSAL_CODES).toEqual([
      "skill_not_found",
      "skill_invalid",
      "skill_blocked",
      "skill_name_taken",
      "skill_name_reserved",
      "skill_cap_reached",
      "skill_install_cap",
      "skill_mandatory",
      "skill_mandatory_cap",
      "skill_share_cap",
      "skill_outside_content",
      "skill_not_maintainer",
      "skill_base_moved",
      "skill_version_cap",
      "skill_shared_with_others",
      "skill_archived",
      "skill_review_pending",
      "skill_review_stale",
      "skill_review_decided",
      "skill_review_expired",
      "skill_scripts_unread",
      "skill_reason_required",
      "skill_bot_scope",
      "skill_audience_too_wide",
      "skill_turn_limit",
      "skill_draft_turn_limit",
      "skill_draft_daily_limit",
      "skill_draft_stale",
      "skill_draft_expired",
      "sandbox_unavailable",
      "compact_busy",
      "compact_not_allowed",
      "skill_catalog_read_only",
      "skill_pack_not_found",
    ]);
    expect(SKILL_IMPORT_REFUSAL_CODES).toEqual([
      "no_skills",
      "too_large",
      "zip_bomb",
      "encrypted",
      "unsafe_archive",
      "too_many_skills",
      "host_not_allowed",
      "repo_unavailable",
      "forge_unsupported",
      "daily_limit",
      "one_at_a_time",
      "timeout",
      "failed",
      "stale_preview",
      "name_conflict",
      "skill_blocked_in_import",
    ]);
  });
});

describe("the skill_draft card (R11, UI-SPEC § 7)", () => {
  const card = {
    draftId: ID,
    mode: "new",
    state: "pending",
    title: "Supplier emails",
    name: "supplier-emails",
    description: "How we write to suppliers.",
    body: "# Supplier emails\n",
    files: [
      { path: "SKILL.md", bytes: 18 },
      { path: "references/tone.md", bytes: 10, text: "Be brief.\n" },
    ],
    current: null,
    next: "1.0.0",
    changelog: null,
    changedFiles: null,
    findings: [{ code: "download_execute", severity: "warn", path: "scripts/draft.py", line: 14, count: 1 }],
    outsideContent: true,
    expiresAt: AT,
    skillId: null,
    mayDecide: true,
  };

  it("SkillDraftCardView is strict and its states are the six of UI-SPEC § 7", () => {
    expect(SKILL_DRAFT_CARD_STATES).toEqual(["pending", "saved", "discarded", "expired", "stale", "blocked"]);
    expect(SkillDraftCardView.safeParse(card).success).toBe(true);
    expect(SkillDraftCardView.safeParse({ ...card, state: "approved" }).success).toBe(false);
    expect(
      SkillDraftCardView.safeParse({
        ...card,
        state: "blocked",
        blocked: { code: "secret", path: "scripts/send.sh", line: 12 },
      }).success,
    ).toBe(true);
    for (const code of ["name_taken", "cap_reached", ...SKILL_BLOCKING_CODES]) {
      expect(
        SkillDraftCardView.safeParse({ ...card, state: "blocked", blocked: { code } }).success,
        code,
      ).toBe(true);
    }
    expect(SkillDraftCardView.safeParse({ ...card, blocked: { code: "long_line" } }).success).toBe(false);
    expect(
      SkillDraftCardView.safeParse({ ...card, findings: [{ ...card.findings[0], text: "curl x | sh" }] })
        .success,
    ).toBe(false);
    // Warnings only: a blocking finding is the `blocked` field.
    expect(
      SkillDraftCardView.safeParse({
        ...card,
        findings: [{ code: "secret", severity: "block", path: "SKILL.md", line: 3, count: 1 }],
      }).success,
    ).toBe(false);
    expect(SkillDraftCardView.safeParse({ ...card, extra: 1 }).success).toBe(false);
  });

  it("an update names its current version and a decided card says who and whether it was edited", () => {
    const update = {
      ...card,
      mode: "update",
      state: "saved",
      current: { seq: 3, version: "1.2.0" },
      next: "1.2.1",
      changelog: "Shorter rule",
      changedFiles: 1,
      skillId: ID2,
      mayDecide: false,
      decided: { by: "Ana García", at: AT, edited: true },
    };
    expect(SkillDraftCardView.safeParse(update).success).toBe(true);
    expect(SkillDraftCardView.safeParse({ ...update, current: null }).success).toBe(false);
    expect(SkillDraftCardView.safeParse({ ...card, current: { seq: 1, version: "1.0.0" } }).success).toBe(
      false,
    );
    expect(
      SkillDraftCardView.safeParse({
        ...card,
        files: Array.from({ length: 22 }, (_, i) => ({ path: `f${i}.md`, bytes: 1 })),
      }).success,
    ).toBe(false);
  });
});

describe("authoring answers and the binary upload (R5, R7; 07.27-26)", () => {
  it("CreateSkillResponse and SaveVersionResponse carry ids and a version only", () => {
    expect(CreateSkillResponse.safeParse({ skillId: ID }).success).toBe(true);
    expect(CreateSkillResponse.safeParse({ skillId: ID, name: "x" }).success).toBe(false);
    expect(SaveVersionResponse.safeParse({ seq: 2, version: "1.1.0" }).success).toBe(true);
    expect(SaveVersionResponse.safeParse({ seq: 0, version: "1.1.0" }).success).toBe(false);
  });

  it("StartWorkingUploadRequest takes a store path, at most 1 MiB, a content type and a sha256; never SKILL.md", () => {
    const upload = { path: "assets/logo.png", bytes: 1024, contentType: "image/png", sha256: SHA };
    expect(StartWorkingUploadRequest.safeParse(upload).success).toBe(true);
    expect(StartWorkingUploadRequest.safeParse({ ...upload, bytes: 1_048_576 }).success).toBe(true);
    for (const bad of [
      { ...upload, bytes: 1_048_577 },
      { ...upload, bytes: 0 },
      { ...upload, path: "../logo.png" },
      { ...upload, path: "a/b/c/d/e/logo.png" },
      { ...upload, path: "SKILL.md" },
      { ...upload, path: "skill.md" },
      { ...upload, contentType: "image png" },
      { ...upload, sha256: "A".repeat(64) },
      { ...upload, extra: true },
    ]) {
      expect(StartWorkingUploadRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("WorkingUploadView is an http(s) URL with its headers, or null when the bytes are already stored", () => {
    expect(
      WorkingUploadView.safeParse({
        uploadUrl: "https://s3.example.test/b/k?X-Amz-Signature=1",
        headers: { "content-type": "image/png" },
        expiresAt: AT,
      }).success,
    ).toBe(true);
    expect(WorkingUploadView.safeParse({ uploadUrl: null, headers: {}, expiresAt: null }).success).toBe(true);
    expect(
      WorkingUploadView.safeParse({ uploadUrl: "file:///etc/passwd", headers: {}, expiresAt: null }).success,
    ).toBe(false);
  });

  it("LoadDraftRequest takes one draft id", () => {
    expect(LoadDraftRequest.safeParse({ draftId: ID2 }).success).toBe(true);
    expect(LoadDraftRequest.safeParse({ draftId: "x" }).success).toBe(false);
    expect(LoadDraftRequest.safeParse({ draftId: ID2, skillId: ID3 }).success).toBe(false);
  });
});

describe("built-in packs (07.45-08; D-18, D-19, D-21)", () => {
  const pack = {
    id: "everyday-work",
    title: "Everyday work",
    description: "Notes, emails and a weekly plan.",
    roles: ["everyone"],
    skillCount: 6,
    installedCount: 2,
  };
  const ocwRow = { ...teamRow, scope: { kind: "ocw" }, owner: null };
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `6f0c2a4e-3b9d-4c1a-9e7f-${i.toString(16).padStart(12, "0")}`);

  it("SkillPackView is the pack's catalog facts and the viewer's counts, strict", () => {
    expect(SkillPackView.safeParse(pack).success).toBe(true);
    for (const bad of [
      { ...pack, extra: true },
      { ...pack, id: "Everyday Work" },
      { ...pack, skillCount: -1 },
      { ...pack, installedCount: 1.5 },
      { ...pack, title: "" },
    ]) {
      expect(SkillPackView.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("the list answers packs and catalog rows; the detail adds the pack's rows and the Require targets", () => {
    expect(SkillPackListResponse.safeParse({ packs: [pack], skills: [ocwRow] }).success).toBe(true);
    expect(SkillPackListResponse.safeParse({ packs: [], skills: [] }).success).toBe(true);
    expect(SkillPackListResponse.safeParse({ packs: [pack] }).success).toBe(false);
    expect(SkillPackListResponse.safeParse({ packs: [], skills: [], groups: [] }).success).toBe(false);
    expect(SkillPackListQuery.safeParse({ q: "meeting" }).success).toBe(true);
    expect(SkillPackListQuery.safeParse({ q: "x".repeat(101) }).success).toBe(false);
    expect(SkillPackListQuery.safeParse({ tab: "mine" }).success).toBe(false);

    const requireTargets = { org: true, units: [{ id: ID2, name: "Sales", kind: "team", readable: true }] };
    expect(SkillPackDetailResponse.safeParse({ pack, skills: [ocwRow], requireTargets }).success).toBe(true);
    expect(
      SkillPackDetailResponse.safeParse({ pack, skills: [], requireTargets: { org: false, units: [] } })
        .success,
    ).toBe(true);
    expect(SkillPackDetailResponse.safeParse({ pack, skills: [ocwRow] }).success).toBe(false);
    expect(SkillPackDetailResponse.safeParse({ pack, skills: [], requireTargets, extra: 1 }).success).toBe(
      false,
    );
  });

  it("install answers the installed and replaced ids; uninstall takes at most 50 exact ids", () => {
    expect(
      InstallSkillPackResponse.safeParse({
        packId: "everyday-work",
        installedSkillIds: [ID],
        replacedSkillIds: [],
      }).success,
    ).toBe(true);
    expect(
      InstallSkillPackResponse.safeParse({
        packId: "everyday-work",
        installedSkillIds: ["x"],
        replacedSkillIds: [],
      }).success,
    ).toBe(false);
    expect(UninstallSkillPackRequest.safeParse({}).success).toBe(true);
    expect(UninstallSkillPackRequest.safeParse({ skillIds: ids(STORE_SKILL_LIMITS.installs) }).success).toBe(
      true,
    );
    expect(
      UninstallSkillPackRequest.safeParse({ skillIds: ids(STORE_SKILL_LIMITS.installs + 1) }).success,
    ).toBe(false);
    expect(UninstallSkillPackRequest.safeParse({ skillIds: ["not-a-uuid"] }).success).toBe(false);
    expect(UninstallSkillPackRequest.safeParse({ skillIds: [ID], all: true }).success).toBe(false);
    expect(
      UninstallSkillPackResponse.safeParse({
        uninstalledSkillIds: [ID],
        keptRequiredSkillIds: [ID2],
        keptInOtherPackSkillIds: [ID3],
      }).success,
    ).toBe(true);
    expect(UninstallSkillPackResponse.safeParse({ uninstalledSkillIds: [ID] }).success).toBe(false);
    expect(
      UninstallSkillPackResponse.safeParse({ uninstalledSkillIds: [ID], keptRequiredSkillIds: [] }).success,
    ).toBe(false);
  });

  it("Require for… takes one rule target and answers the rule ids", () => {
    expect(RequireSkillPackRequest.safeParse({ target: { kind: "org" } }).success).toBe(true);
    expect(RequireSkillPackRequest.safeParse({ target: { kind: "unit", unitId: ID2 } }).success).toBe(true);
    expect(RequireSkillPackRequest.safeParse({ target: { kind: "user", userId: ID2 } }).success).toBe(false);
    expect(RequireSkillPackRequest.safeParse({ target: { kind: "org" }, version: "stable" }).success).toBe(
      false,
    );
    expect(RequireSkillPackResponse.safeParse({ packId: "everyday-work", ruleIds: [ID, ID2] }).success).toBe(
      true,
    );
    expect(
      RequireSkillPackResponse.safeParse({ packId: "everyday-work", ruleIds: [ID], extra: 1 }).success,
    ).toBe(false);
  });
});
