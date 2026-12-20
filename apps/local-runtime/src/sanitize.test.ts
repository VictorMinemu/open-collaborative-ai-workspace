import type { SessionEvent } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { rawEvent } from "./claude/mapper.js";
import { sanitizeRuntimeEvent } from "./runtime.js";
import {
  contain,
  redact,
  sanitizeEvent,
  sanitizeValue,
  THINKING_MAX_BYTES,
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_SUMMARY_MAX_CHARS,
  truncateBytes,
} from "./sanitize.js";

describe("07.18 pool tokens never leave the device (D-13)", () => {
  // Joined at runtime, so no credential literal lives in the repo.
  const TOKEN = ["sk", "ant", "oat01", "Zx9_Kq-pool".repeat(6)].join("-");

  it("redact() removes a setup-token wherever it sits in a text", () => {
    const out = redact(`spawn failed: CLAUDE_CODE_OAUTH_TOKEN=${TOKEN} (exit 1)`);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain("oat01");
    expect(redact(`${TOKEN}`)).not.toContain(TOKEN);
  });

  it("sanitizeValue() removes it from every string of an object", () => {
    const out = sanitizeValue(
      { env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, list: [`token ${TOKEN}`], nested: { deep: { v: TOKEN } } },
      ["/tmp/x"],
    );
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });
});

const HOME = "/Users/alice";
const ROOT = "/Users/alice/code/acme";
const WT = "/Users/alice/code/acme/.ocw-worktrees/s1";

describe("contain()", () => {
  it("makes paths under the project root repo-relative", () => {
    expect(contain(`Edited ${ROOT}/src/app.ts and ${ROOT}/README.md`, [ROOT], HOME)).toBe(
      "Edited src/app.ts and README.md",
    );
  });

  it('maps the root itself to "."', () => {
    expect(contain(`cwd is ${ROOT}`, [ROOT], HOME)).toBe("cwd is .");
    expect(contain(`cwd is ${ROOT}/`, [ROOT], HOME)).toBe("cwd is ");
  });

  it("prefers the longest root (worktree inside the repo)", () => {
    expect(contain(`${WT}/src/a.ts vs ${ROOT}/src/a.ts`, [ROOT, WT], HOME)).toBe("src/a.ts vs src/a.ts");
  });

  it("does not match sibling directories sharing a prefix", () => {
    expect(contain(`${ROOT}-old/x.ts`, [ROOT], HOME)).toBe("~/code/acme-old/x.ts");
  });

  it("turns other home paths into ~/… and collapses other users homes", () => {
    expect(contain("see /Users/alice/.zshrc", [ROOT], HOME)).toBe("see ~/.zshrc");
    expect(contain("see /home/bob/x and /Users/carol/y", [ROOT], HOME)).toBe("see ~/x and ~/y");
  });

  it("leaves system paths and relative paths alone", () => {
    expect(contain("/usr/bin/git src/a.ts", [ROOT], HOME)).toBe("/usr/bin/git src/a.ts");
  });
});

// Fake credentials are assembled at runtime so secret scanners do not flag this file.
const fake = (...parts: string[]) => parts.join("");
const ANTHROPIC = fake("sk-", "ant-api03-", "abcdefghijklmnopqrstuvwxyz0123");

describe("redact()", () => {
  const cases: Array<[string, string]> = [
    [`key ${ANTHROPIC}`, "key [REDACTED:anthropic-key]"],
    [`OPENAI ${fake("sk-", "proj-", "abcdefghijklmnopqrstuvwxyz012345")}`, "OPENAI [REDACTED:api-key]"],
    [`token ${fake("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789")}`, "token [REDACTED:github-token]"],
    [`aws ${fake("AKIA", "IOSFODNN7EXAMPLE")}`, "aws [REDACTED:aws-access-key]"],
    [
      `aws_secret_access_key = ${fake("wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY")}`,
      "aws_secret_access_key = [REDACTED]",
    ],
    [`Authorization: ${fake("Bearer ", "abc.def.ghi-123456")}`, "Authorization: Bearer [REDACTED]"],
    [`ANTHROPIC_API_KEY=${fake("supersecret", "value")}`, "ANTHROPIC_API_KEY=[REDACTED]"],
    [
      `git clone https://bob:${fake("hunter2", "hunter2")}@github.com/x/y`,
      "git clone https://bob:[REDACTED]@github.com/x/y",
    ],
  ];
  for (const [input, expected] of cases) {
    it(`redacts ${expected}`, () => expect(redact(input)).toBe(expected));
  }

  it("redacts PEM blocks, including a block truncated before END", () => {
    const pem = fake("-----BEGIN RSA ", "PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA ", "PRIVATE KEY-----");
    expect(redact(`x ${pem} y`)).toBe("x [REDACTED:pem-block] y");
    expect(redact(fake("-----BEGIN OPENSSH ", "PRIVATE KEY-----\nAAAA"))).toBe("[REDACTED:pem-block]");
  });

  it("keeps ordinary code readable", () => {
    const code = 'const API_KEY: z.string(); const task = "sk-"; token.length > 3';
    expect(redact(code)).toBe(code);
  });

  it("is idempotent", () => {
    const once = redact(`${ANTHROPIC} Bearer abcdefghijkl`);
    expect(redact(once)).toBe(once);
  });
});

describe("native event fallback", () => {
  it("keeps safe nested diagnostics after containment and redaction", () => {
    const raw = rawEvent("future/native", { nested: [{ path: `${ROOT}/src/a.ts`, value: ANTHROPIC }] });
    expect(sanitizeRuntimeEvent(raw, [ROOT])).toStrictEqual({
      type: "runtime.raw",
      rawType: "future/native",
      data: { nested: [{ path: "src/a.ts", value: "[REDACTED:anthropic-key]" }] },
    });
  });

  it("suppresses private keys, unmanaged host paths and truncated native previews", () => {
    for (const data of [
      { nested: [{ [ROOT]: "private" }] },
      { [ANTHROPIC]: "private" },
      { nested: "at /var/tmp/other/member" },
      { nested: "C:\\private\\account" },
      { preview: "x".repeat(4050) + ANTHROPIC + "x".repeat(90) },
    ]) {
      const result = sanitizeRuntimeEvent(rawEvent("future", data), [ROOT]);
      expect(result).toMatchObject({ type: "runtime.raw", data: { redacted: true } });
      expect(JSON.stringify(result)).not.toContain(ANTHROPIC.slice(0, 14));
      expect(JSON.stringify(result)).not.toContain(ROOT);
    }
  });

  it("bounds both an unknown type and an unmapped native payload", () => {
    const result = sanitizeRuntimeEvent(
      { type: "runtime.raw", rawType: `/tmp/private/${"x".repeat(250)}`, data: "x".repeat(10_000) },
      [ROOT],
    );
    expect(result).toStrictEqual({ type: "runtime.raw", rawType: "unknown", data: { redacted: true } });
  });
});

describe("sanitizeEvent()", () => {
  it("applies contain + redact to every string field, including nested raw data", () => {
    const event: SessionEvent = {
      type: "runtime.raw",
      rawType: "system/init",
      data: { cwd: ROOT, nested: [{ path: `${ROOT}/a.ts`, key: ANTHROPIC }], n: 3 },
    };
    expect(sanitizeEvent(event, [ROOT], HOME)).toEqual({
      type: "runtime.raw",
      rawType: "system/init",
      data: { cwd: ".", nested: [{ path: "a.ts", key: "[REDACTED:anthropic-key]" }], n: 3 },
    });
  });

  it("sanitises approval paths and summaries", () => {
    const event: SessionEvent = {
      type: "approval.requested",
      approvalId: "a1",
      tool: "Edit",
      summary: `Edit ${ROOT}/src/x.ts`,
      paths: [`${ROOT}/src/x.ts`, "/Users/alice/.ssh/config"],
    };
    const out = sanitizeEvent(event, [ROOT], HOME);
    expect(out).toMatchObject({ summary: "Edit src/x.ts", paths: ["src/x.ts", "~/.ssh/config"] });
    expect(JSON.stringify(out)).not.toContain("/Users/");
  });

  it("07.13.1.1.6 (D-03): a thought leaves repo-relative, its key redacted", () => {
    const event: SessionEvent = {
      type: "assistant.thinking",
      promptId: "p",
      text: `I'll read ${ROOT}/src/a.ts with ${ANTHROPIC} first.`,
    };
    const out = sanitizeEvent(event, [ROOT], HOME);
    expect(out).toEqual({
      type: "assistant.thinking",
      promptId: "p",
      text: "I'll read src/a.ts with [REDACTED:anthropic-key] first.",
    });
    expect(JSON.stringify(out)).not.toContain("/Users/");
  });

  it("07.13.1.1.6 (D-03): a thought's bound on the device is 8 KiB", () => {
    expect(THINKING_MAX_BYTES).toBe(8 * 1024);
  });

  // Review WR-04: redaction needs a whole token; the bound comes after it, so a cut never leaves a token's prefix.
  const pat = ["github", "pat", "11ABCDEFGHIJ0123456789abcdefghij"].join("_");
  const straddling = (bound: number) => `${"x".repeat(bound - 20)} ${pat} and more text after it`;

  it("review WR-04: a thought is redacted before its 8 KiB cut, so a token across the cut never leaks a prefix", () => {
    const event: SessionEvent = {
      type: "assistant.thinking",
      promptId: "p",
      text: straddling(THINKING_MAX_BYTES),
    };
    const out = sanitizeEvent(event, [ROOT], HOME) as Extract<SessionEvent, { type: "assistant.thinking" }>;
    expect(out.text).not.toContain("github_pat_");
    expect(out.text).not.toContain("11ABCDEF");
    expect(Buffer.byteLength(out.text.split("\n…")[0] ?? "", "utf8")).toBeLessThanOrEqual(THINKING_MAX_BYTES);
  });

  it("review WR-04: a long thought is cut once, on a word boundary, with the marker", () => {
    const event: SessionEvent = { type: "assistant.thinking", promptId: "p", text: "word ".repeat(3000) };
    const out = sanitizeEvent(event, [ROOT], HOME) as Extract<SessionEvent, { type: "assistant.thinking" }>;
    const [kept, marker] = out.text.split("\n…");
    expect(kept).toMatch(/word$/);
    expect(Buffer.byteLength(kept ?? "", "utf8")).toBeLessThanOrEqual(THINKING_MAX_BYTES);
    expect(marker).toMatch(/^\[truncated \d+ bytes\]$/);
    const short: SessionEvent = { type: "assistant.thinking", promptId: "p", text: "short" };
    expect(sanitizeEvent(short, [ROOT], HOME)).toEqual(short);
  });

  it("review WR-04: a failed tool's summary is redacted before its 200-character cut", () => {
    const event: SessionEvent = {
      type: "tool.completed",
      toolUseId: "t",
      ok: false,
      summary: `Bash failed: ${"x".repeat(170)} ${pat} and more`,
    };
    const out = sanitizeEvent(event, [ROOT], HOME) as Extract<SessionEvent, { type: "tool.completed" }>;
    expect(out.summary).not.toContain("github_pat_");
    expect(out.summary).not.toContain("11ABCDEF");
    expect(out.summary.length).toBeLessThanOrEqual(TOOL_SUMMARY_MAX_CHARS);
  });

  it("review WR-04: a tool's output is redacted before its 4 KiB cut too", () => {
    const event: SessionEvent = {
      type: "tool.completed",
      toolUseId: "t",
      ok: true,
      summary: "Bash completed",
      output: straddling(TOOL_OUTPUT_MAX_BYTES),
    };
    const out = sanitizeEvent(event, [ROOT], HOME) as Extract<SessionEvent, { type: "tool.completed" }>;
    expect(out.output).not.toContain("github_pat_");
    expect(out.output).not.toContain("11ABCDEF");
    expect(Buffer.byteLength(out.output?.split("\n…")[0] ?? "", "utf8")).toBeLessThanOrEqual(
      TOOL_OUTPUT_MAX_BYTES,
    );
  });

  it("does not mutate the input event", () => {
    const event: SessionEvent = { type: "assistant.message", messageId: "m", text: `${ROOT}/a` };
    sanitizeEvent(event, [ROOT], HOME);
    expect(event.text).toBe(`${ROOT}/a`);
  });
});

describe("truncateBytes()", () => {
  it("caps by UTF-8 bytes and reports the dropped amount", () => {
    const { text, truncated } = truncateBytes("é".repeat(3000), 4096);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text.split("\n…")[0] ?? "", "utf8")).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/…\[truncated 1904 bytes\]$/);
  });
});
