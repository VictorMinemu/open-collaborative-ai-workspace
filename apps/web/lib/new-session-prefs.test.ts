import { describe, expect, it } from "vitest";
import { readNewSessionPrefs, saveNewSessionModel, saveNewSessionPrefs } from "./new-session-prefs";

/**
 * The repository, agent and (07.22 R4) the model and effort per agent the New session dialog opens on next time (per
 * viewer, this browser only). Stored values are untrusted: anything malformed is dropped, never thrown.
 */

const REPO = "01a11635-d6e7-7c87-9f17-0000000000b2";

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => {
      m.delete(k);
    },
    setItem: (k, v) => {
      m.set(k, v);
    },
  };
}

const broken = {
  getItem() {
    throw new Error("SecurityError");
  },
  setItem() {
    throw new Error("QuotaExceededError");
  },
} as unknown as Storage;

describe("new session prefs", () => {
  it("round-trips the last repository and agent", () => {
    const s = memory();
    saveNewSessionPrefs({ projectId: REPO, runtime: "codex" }, s);
    expect(readNewSessionPrefs(s)).toEqual({ projectId: REPO, runtime: "codex" });
  });

  it("is empty without storage, with blocked storage or with something it did not write", () => {
    expect(readNewSessionPrefs(null)).toEqual({});
    expect(readNewSessionPrefs(broken)).toEqual({});
    expect(() => saveNewSessionPrefs({ projectId: REPO, runtime: "codex" }, broken)).not.toThrow();
    const s = memory();
    s.setItem("ocw.workZone.newSession", "{not json");
    expect(readNewSessionPrefs(s)).toEqual({});
    s.setItem("ocw.workZone.newSession", JSON.stringify({ projectId: 42, runtime: "opencode" }));
    expect(readNewSessionPrefs(s)).toEqual({});
  });

  it("keeps only the fields it knows", () => {
    const s = memory();
    s.setItem(
      "ocw.workZone.newSession",
      JSON.stringify({ projectId: REPO, runtime: "claude-code", permissionMode: "fullAccess" }),
    );
    expect(readNewSessionPrefs(s)).toEqual({ projectId: REPO, runtime: "claude-code" });
  });

  it("reads a value stored before model memory existed, with no models", () => {
    const s = memory();
    s.setItem("ocw.workZone.newSession", JSON.stringify({ projectId: REPO, runtime: "codex" }));
    expect(readNewSessionPrefs(s)).toEqual({ projectId: REPO, runtime: "codex" });
    expect(readNewSessionPrefs(s)).not.toHaveProperty("models");
  });

  it("round-trips the model and effort per agent", () => {
    const s = memory();
    s.setItem(
      "ocw.workZone.newSession",
      JSON.stringify({ models: { "claude-code": { model: "sonnet-5", effort: "high" } } }),
    );
    expect(readNewSessionPrefs(s)).toEqual({
      models: { "claude-code": { model: "sonnet-5", effort: "high" } },
    });
  });

  it("drops unknown agents, non-string or oversize values, and a models that is not an object", () => {
    const s = memory();
    s.setItem(
      "ocw.workZone.newSession",
      JSON.stringify({
        projectId: REPO,
        models: {
          opencode: { model: "x" },
          "claude-code": { model: 42, effort: "high" },
          codex: { model: "m".repeat(65), effort: ["high"] },
        },
      }),
    );
    expect(readNewSessionPrefs(s)).toEqual({
      projectId: REPO,
      models: { "claude-code": { effort: "high" } },
    });
    s.setItem(
      "ocw.workZone.newSession",
      JSON.stringify({ projectId: REPO, models: [{ model: "sonnet-5" }] }),
    );
    expect(readNewSessionPrefs(s)).toEqual({ projectId: REPO });
    s.setItem("ocw.workZone.newSession", JSON.stringify({ models: { codex: "gpt-6" } }));
    expect(readNewSessionPrefs(s)).toEqual({});
    s.setItem("ocw.workZone.newSession", JSON.stringify({ models: { codex: { model: "m".repeat(64) } } }));
    expect(readNewSessionPrefs(s)).toEqual({ models: { codex: { model: "m".repeat(64) } } });
  });

  it("is empty when the stored JSON is not an object", () => {
    const s = memory();
    for (const raw of ["[]", "null", "42", '"codex"', "true"]) {
      s.setItem("ocw.workZone.newSession", raw);
      expect(readNewSessionPrefs(s)).toEqual({});
    }
  });

  it("merges one agent's model without erasing the other agent's or the last repository", () => {
    const s = memory();
    saveNewSessionPrefs({ projectId: REPO, runtime: "codex" }, s);
    saveNewSessionModel("claude-code", { model: "sonnet-5", effort: "high" }, s);
    saveNewSessionModel("codex", { model: "gpt-6" }, s);
    expect(readNewSessionPrefs(s)).toEqual({
      projectId: REPO,
      runtime: "codex",
      models: { "claude-code": { model: "sonnet-5", effort: "high" }, codex: { model: "gpt-6" } },
    });
    // Choosing the default model again forgets that agent's model, keeping the other.
    saveNewSessionModel("claude-code", {}, s);
    expect(readNewSessionPrefs(s).models).toEqual({ codex: { model: "gpt-6" } });
  });

  it("keeps the remembered models when the last repository and agent are saved", () => {
    const s = memory();
    saveNewSessionModel("codex", { model: "gpt-6", effort: "low" }, s);
    saveNewSessionPrefs({ projectId: REPO, runtime: "claude-code" }, s);
    expect(readNewSessionPrefs(s)).toEqual({
      projectId: REPO,
      runtime: "claude-code",
      models: { codex: { model: "gpt-6", effort: "low" } },
    });
  });

  it("never throws when saving a model to blocked storage, and drops oversize values on save", () => {
    expect(() => saveNewSessionModel("codex", { model: "gpt-6" }, broken)).not.toThrow();
    expect(() => saveNewSessionModel("codex", { model: "gpt-6" }, null)).not.toThrow();
    const s = memory();
    saveNewSessionModel("codex", { model: "m".repeat(65), effort: "high" }, s);
    expect(readNewSessionPrefs(s)).toEqual({ models: { codex: { effort: "high" } } });
  });
});
