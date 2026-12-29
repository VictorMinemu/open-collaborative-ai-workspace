import { MEMORY_LIMITS } from "@ocw/contracts";
import { measureScaling } from "@ocw/contracts/testing/scaling";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { HttpError } from "../../lib/errors";
import {
  assertNoSecret,
  assertNotFlaggedRoot,
  assertProfileWrite,
  guarded,
  isFlagRootPath,
  isProfileRootPath,
  isRootPath,
  lineChanges,
} from "./files";

/** 07.2-08: the pure parts of the file operations (line counts, the root file, secrets, driver errors). */

describe("lineChanges", () => {
  it("counts added and removed lines and numbers the added ones in the new text", () => {
    expect(lineChanges("", "# Memory\n")).toEqual({ added: 1, removed: 0, addedLines: [1] });
    expect(lineChanges("# Memory\n", "# Memory\n\n- one\n")).toEqual({
      added: 2,
      removed: 0,
      addedLines: [2, 3],
    });
    expect(lineChanges("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ added: 2, removed: 1, addedLines: [2, 4] });
    expect(lineChanges("one\n", "one\n")).toEqual({ added: 0, removed: 0, addedLines: [] });
  });

  it("past the edit budget a change counts as a full replacement instead of doing quadratic work", () => {
    const doc = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i}`).join("\n");
    const small = { before: doc(3_000, "old"), after: doc(3_000, "new") };
    const large = { before: doc(12_000, "old"), after: doc(12_000, "new") };
    // Warm-up (JIT), then the smallest ratio of three small-then-large rounds: a busy shared CI runner stalls single
    // passes (one took 2.9 s for 3,000 lines), but quadratic work is slow in every round of the large rewrite relative
    // to the small one.
    let out = { added: 0, removed: 0, addedLines: [] as number[] };
    const { ratio, ratios, largeMs } = measureScaling(
      () => lineChanges(small.before, small.after),
      () => {
        out = lineChanges(large.before, large.after);
      },
      // The 1 ms floor keeps a tiny baseline from inflating the ratio.
      { rounds: 3, floorMs: 1 },
    );
    expect(out.added).toBe(12_000);
    expect(out.removed).toBe(12_000);
    expect(out.addedLines).toHaveLength(12_000);
    // The edit budget bounds the diff, so 4x the lines costs at most about 4x (in practice about the same); an
    // unbounded diff of a full rewrite is quadratic: 16x.
    expect(ratio, `per-round ratios ${ratios.map((r) => r.toFixed(1)).join(", ")}`).toBeLessThan(10);
    // A generous absolute cap still catches catastrophic work (about 0.13 s on a laptop; unbounded, about 9 s).
    expect(largeMs).toBeLessThan(8_000);
    // Eight rewrites on a loaded shared CI runner outlast vitest's 5 s default; the budget is the assertions above.
  }, 60_000);
});

describe("isRootPath", () => {
  it("is MEMORY.md at the scope root, any casing; a nested MEMORY.md is an ordinary file", () => {
    expect(isRootPath("MEMORY.md")).toBe(true);
    expect(isRootPath("memory.md")).toBe(true);
    expect(isRootPath("notes/MEMORY.md")).toBe(false);
  });
});

describe("assertNoSecret", () => {
  const key = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");

  it("blocks a secret on the added lines with masked samples only", () => {
    let err: unknown;
    try {
      assertNoSecret(`ok\nkey ${key}\n`, [2]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ statusCode: 422, code: "secret_detected" });
    expect(JSON.stringify((err as HttpError).details)).not.toContain(key);
  });

  it("ignores lines the write did not add, and warnings (PII is for approvers, not a block)", () => {
    expect(() => assertNoSecret(`key ${key}\nnew line\n`, [2])).not.toThrow();
    expect(() => assertNoSecret("mail ana@example.com, IBAN ES9121000418450200051332\n")).not.toThrow();
  });

  it("the import redaction marker passes the secret check (07.26 D-17)", () => {
    expect(() =>
      assertNoSecret("Uses the CRM login [removed: looked like a secret] every morning"),
    ).not.toThrow();
  });
});

/** What a throwing call threw (undefined when it did not throw). */
function thrown(fn: () => unknown): HttpError | undefined {
  try {
    fn();
  } catch (e) {
    return e as HttpError;
  }
  return undefined;
}

describe("isProfileRootPath / isFlagRootPath (07.26 D-07, D-49)", () => {
  it("PROFILE.md at the scope root, any casing, is the profile; a nested one is an ordinary file", () => {
    expect(isProfileRootPath("PROFILE.md")).toBe(true);
    expect(isProfileRootPath("profile.md")).toBe(true);
    expect(isProfileRootPath("Profile.MD")).toBe(true);
    expect(isProfileRootPath("notes/PROFILE.md")).toBe(false);
    expect(isProfileRootPath("MEMORY.md")).toBe(false);
  });

  it("the files a turn loader may inject are the two root files, nothing else", () => {
    expect(isFlagRootPath("MEMORY.md")).toBe(true);
    expect(isFlagRootPath("memory.md")).toBe(true);
    expect(isFlagRootPath("PROFILE.md")).toBe(true);
    expect(isFlagRootPath("imported/chatgpt/2026-12-01/memory.md")).toBe(false);
    expect(isFlagRootPath("notes/PROFILE.md")).toBe(false);
  });
});

describe("assertProfileWrite (07.26 D-07, D-54, D-56)", () => {
  const key = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");
  const limit = MEMORY_LIMITS.profileBytes;
  const over = "a".repeat(limit + 1);
  const actors = ["user", "approved", "agent"] as const;

  it("root PROFILE.md of a personal scope over 6 KiB or with a secret is refused for user, approved and agent actors alike (D-54)", () => {
    for (const actorKind of actors) {
      const big = thrown(() => assertProfileWrite({ personal: true, path: "PROFILE.md", actorKind }, over));
      expect(big, actorKind).toBeInstanceOf(HttpError);
      expect(big, actorKind).toMatchObject({
        statusCode: 422,
        code: "profile_too_large",
        details: { bytes: limit + 1, limit },
      });
      expect(big?.message, actorKind).toBe(`The profile is over ${limit / 1024} KB`);
      expect(big?.message, actorKind).toBe("The profile is over 6 KB");

      const secret = thrown(() =>
        assertProfileWrite({ personal: true, path: "PROFILE.md", actorKind }, `## Who you are\nkey ${key}\n`),
      );
      expect(secret, actorKind).toMatchObject({ statusCode: 422, code: "secret_detected" });
      expect(JSON.stringify(secret?.details), actorKind).not.toContain(key);
      expect(secret?.details, actorKind).toMatchObject({ findings: [{ lines: [2] }] });
    }
  });

  it("clean text: only the person writes it; an approved or agent write is profile_card_only (D-56)", () => {
    const clean = "## Who you are\nAna, in sales.\n";
    expect(() =>
      assertProfileWrite({ personal: true, path: "PROFILE.md", actorKind: "user" }, clean),
    ).not.toThrow();
    for (const actorKind of ["approved", "agent", "system"] as const) {
      expect(
        thrown(() => assertProfileWrite({ personal: true, path: "PROFILE.md", actorKind }, clean)),
        actorKind,
      ).toMatchObject({ statusCode: 409, code: "profile_card_only" });
    }
  });

  it("exactly 6,144 bytes pass; any casing is the profile; a nested PROFILE.md or a shared scope is never checked", () => {
    const exact = "é".repeat(limit / 2);
    expect(Buffer.byteLength(exact, "utf8")).toBe(limit);
    expect(limit).toBe(6_144);
    expect(() =>
      assertProfileWrite({ personal: true, path: "PROFILE.md", actorKind: "user" }, exact),
    ).not.toThrow();
    expect(
      thrown(() => assertProfileWrite({ personal: true, path: "profile.md", actorKind: "user" }, over)),
    ).toMatchObject({ code: "profile_too_large" });
    for (const actorKind of actors) {
      expect(() =>
        assertProfileWrite({ personal: true, path: "notes/PROFILE.md", actorKind }, `${over}\n${key}\n`),
      ).not.toThrow();
      expect(() =>
        assertProfileWrite({ personal: false, path: "PROFILE.md", actorKind }, `${over}\n${key}\n`),
      ).not.toThrow();
    }
  });
});

describe("assertNotFlaggedRoot (07.26 D-49)", () => {
  it("a flagged MEMORY.md or PROFILE.md (any casing) is outside_content_root; a flagged ordinary file or an unflagged root passes", () => {
    expect(thrown(() => assertNotFlaggedRoot("MEMORY.md", true))).toMatchObject({
      statusCode: 422,
      code: "outside_content_root",
    });
    expect(thrown(() => assertNotFlaggedRoot("Profile.md", true))).toMatchObject({
      statusCode: 422,
      code: "outside_content_root",
    });
    expect(() => assertNotFlaggedRoot("imported/a.md", true)).not.toThrow();
    expect(() => assertNotFlaggedRoot("MEMORY.md", false)).not.toThrow();
  });
});

describe("guarded (driver errors never carry content into logs)", () => {
  it("drops the query parameters and the failing row of a driver error", async () => {
    const cause = Object.assign(new Error('new row violates check constraint "x"'), {
      code: "23514",
      detail: "Failing row contains (secret content canary-55)",
    });
    const driver = new DrizzleQueryError(
      "insert into app.memory_files …",
      ["clients/acme.md", "canary-55"],
      cause,
    );
    const err = await guarded(() => Promise.reject(driver)).catch((e: unknown) => e as Error);
    expect(err.message).toBe("memory query failed (sqlstate 23514)");
    expect(JSON.stringify({ message: err.message, stack: err.stack, cause: err.cause })).not.toMatch(
      /canary-55|acme/,
    );
  });

  it("turns the unique path index into memory_path_exists and lets domain errors through", async () => {
    const unique = new DrizzleQueryError(
      "insert …",
      ["x"],
      Object.assign(new Error("duplicate key"), { code: "23505", constraint: "memory_files_scope_path_uq" }),
    );
    await expect(guarded(() => Promise.reject(unique))).rejects.toMatchObject({
      statusCode: 409,
      code: "memory_path_exists",
    });
    const domain = new HttpError(409, "memory_version_conflict", "changed");
    await expect(guarded(() => Promise.reject(domain))).rejects.toBe(domain);
  });
});
