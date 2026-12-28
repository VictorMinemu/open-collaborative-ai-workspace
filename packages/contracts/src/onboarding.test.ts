import { describe, expect, it } from "vitest";
import {
  IMPORT_COMMANDS,
  isProfileCommand,
  ONBOARDING_ANCHOR_TEXT,
  ONBOARDING_LIMITS,
  ONBOARDING_STATUSES,
  ONBOARDING_TRIGGERS,
  OnboardingActionRequest,
  OnboardingLocale,
  OnboardingState,
  OnboardingStatus,
  OnboardingUpdatedEvent,
  onboardingAnchorText,
  PROFILE_COMMANDS,
} from "./onboarding";

const ID = "6f1c3b8e-2d4a-4b7c-9e1f-0a2b3c4d5e6f";

describe("the profile command (D-11, D-35)", () => {
  it("isProfileCommand accepts ' /PERFIL ' and '/profile' and refuses '/perfil now', '/perfiles' and '/importar'", () => {
    expect(PROFILE_COMMANDS).toEqual(["/perfil", "/profile"]);
    for (const text of [
      " /PERFIL ",
      "/profile",
      "/perfil",
      "/Profile",
      "\t/perfil\n",
      "/profile\n",
      "\n /PROFILE \r\n",
    ]) {
      expect(isProfileCommand(text), JSON.stringify(text)).toBe(true);
    }
    for (const text of [
      "/perfil now",
      "/perfiles",
      "/importar",
      "/import",
      "",
      "   ",
      "perfil",
      "profile",
      "/ perfil",
      "/per fil",
      "/perfil​",
      "//perfil",
      "/perfil.",
      "please /perfil",
      "/perfil\n/perfil",
    ]) {
      expect(isProfileCommand(text), JSON.stringify(text)).toBe(false);
    }
  });

  it("IMPORT_COMMANDS lists /import and /importar, and neither is the profile command", () => {
    expect(IMPORT_COMMANDS).toEqual(["/import", "/importar"]);
    for (const cmd of IMPORT_COMMANDS) expect(isProfileCommand(cmd)).toBe(false);
  });
});

describe("onboarding state and actions (D-01, D-02, D-60)", () => {
  it("OnboardingActionRequest accepts locale 'es-ES' and refuses 'en_US!' and a 40-char tag", () => {
    expect(OnboardingActionRequest.parse({ action: "start", locale: "es-ES" })).toEqual({
      action: "start",
      locale: "es-ES",
    });
    for (const locale of ["en", "es-419", "zh-Hant-TW", "ast"]) {
      expect(OnboardingActionRequest.safeParse({ action: "start", locale }).success, locale).toBe(true);
    }
    expect(OnboardingActionRequest.parse({ action: "skip" })).toEqual({ action: "skip" });
    expect(OnboardingActionRequest.safeParse({ action: "decline" }).success).toBe(true);
    for (const locale of [
      "en_US!",
      `en-${"a".repeat(37)}`,
      "e",
      "english-language-tag",
      "es-ES-",
      "-es",
      "",
    ]) {
      expect(OnboardingActionRequest.safeParse({ action: "start", locale }).success, locale).toBe(false);
    }
    expect(OnboardingLocale.safeParse("en-abcdefgh-abcdefgh-abcdefgh").success).toBe(true);
    expect(OnboardingLocale.safeParse("en-abcdefgh-abcdefgh-abcdefgh-abcdefgh").success).toBe(false);
    expect(OnboardingActionRequest.safeParse({ action: "restart" }).success).toBe(false);
    expect(OnboardingActionRequest.safeParse({ action: "start", agentId: ID }).success).toBe(false);
  });

  it("OnboardingState parses 'no row yet' and refuses an unknown status or extra key", () => {
    expect(ONBOARDING_STATUSES).toEqual(["running", "done", "skipped"]);
    expect(OnboardingStatus.options).toEqual(["running", "done", "skipped"]);
    expect(OnboardingState.parse({ status: null, conversationId: null, offered: true })).toEqual({
      status: null,
      conversationId: null,
      offered: true,
    });
    expect(OnboardingState.safeParse({ status: "running", conversationId: ID, offered: false }).success).toBe(
      true,
    );
    expect(OnboardingState.safeParse({ status: "paused", conversationId: null, offered: true }).success).toBe(
      false,
    );
    expect(OnboardingState.safeParse({ status: "done", conversationId: "x", offered: false }).success).toBe(
      false,
    );
    expect(
      OnboardingState.safeParse({ status: "done", conversationId: ID, offered: false, locale: "es" }).success,
    ).toBe(false);
  });

  it("ONBOARDING_LIMITS: 14 questions, 60 turns, 14 idle days, 5 profile proposals a day, 4 after-save turns in 24 h", () => {
    expect(ONBOARDING_LIMITS).toEqual({
      maxQuestions: 14,
      maxTurns: 60,
      idleDays: 14,
      startDelaySeconds: 5,
      startRetries: 10,
      profileProposalsPerDay: 5,
      afterSaveTurns: 4,
      afterSaveHours: 24,
    });
    expect(ONBOARDING_TRIGGERS).toEqual(["created", "offer", "command"]);
  });
});

describe("the anchor card (D-43)", () => {
  it("names the agent in D-43's sentence and starts with ONBOARDING_ANCHOR_TEXT", () => {
    expect(ONBOARDING_ANCHOR_TEXT).toBe("Getting to know you");
    const text = onboardingAnchorText("Nova");
    expect(text).toBe(
      "Getting to know you — Nova will ask a few questions to set itself up. You can skip any of them.",
    );
    expect(text.startsWith(ONBOARDING_ANCHOR_TEXT)).toBe(true);
  });

  it("places the name as plain text: no Markdown, no line breaks, at most 40 characters", () => {
    expect(onboardingAnchorText("**Nova**")).toBe(onboardingAnchorText("Nova"));
    expect(onboardingAnchorText("Nova\nthe great")).toContain(" Nova the great will ask");
    expect(onboardingAnchorText("_[x](https://evil.example)_")).not.toMatch(/[*_[\]`#<>|\\]/);
    expect(onboardingAnchorText("zero​width ‮override")).not.toMatch(/[​‮]/);
    const long = onboardingAnchorText("N".repeat(100));
    expect(long).toContain(` ${"N".repeat(40)} will ask`);
    expect(long).not.toContain("N".repeat(41));
    for (const empty of ["", "   ", "**", "\n\r", "​"]) {
      expect(onboardingAnchorText(empty)).toBe(
        "Getting to know you — your agent will ask a few questions to set itself up. You can skip any of them.",
      );
    }
  });
});

describe("onboarding.updated (D-02)", () => {
  it("carries the agent id only", () => {
    expect(OnboardingUpdatedEvent.parse({ agentId: ID })).toEqual({ agentId: ID });
    expect(OnboardingUpdatedEvent.safeParse({ agentId: ID, title: "Getting to know you" }).success).toBe(
      false,
    );
    expect(OnboardingUpdatedEvent.safeParse({ agentId: ID, status: "done" }).success).toBe(false);
    expect(OnboardingUpdatedEvent.safeParse({ agentId: "nova" }).success).toBe(false);
  });
});
