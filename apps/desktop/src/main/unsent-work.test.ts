import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasUnsentWork, UNSENT_WORK_SCRIPT } from "./unsent-work";

/** Runs the page script against the elements a page would answer for each selector. */
function probe(found: { fields?: object[]; dictating?: boolean }): unknown {
  const asked: string[] = [];
  const document = {
    querySelectorAll: (selector: string) => {
      asked.push(selector);
      return found.fields ?? [];
    },
    querySelector: (selector: string) => {
      asked.push(selector);
      return found.dictating ? {} : null;
    },
  };
  return runInNewContext(UNSENT_WORK_SCRIPT, { document });
}

const field = (text: string, shown = true) => ({ value: text, getClientRects: () => (shown ? [{}] : []) });
const editable = (text: string) => ({ textContent: text, getClientRects: () => [{}] });

const page = (answer: () => Promise<unknown>) => ({
  isDestroyed: () => false,
  executeJavaScriptInIsolatedWorld: vi.fn(answer),
});

afterEach(() => vi.useRealTimers());

describe("the question a required update asks a window before it restarts Tandem", () => {
  it("text somebody typed, or a dictation, is work that would be lost", () => {
    expect(probe({ fields: [field("half a message")] })).toBe(true);
    expect(probe({ fields: [editable("half a note")] })).toBe(true);
    expect(probe({ dictating: true })).toBe(true);
  });

  it("empty or hidden fields are not", () => {
    expect(probe({})).toBe(false);
    expect(probe({ fields: [field(""), field("  \n"), field("a hidden panel", false)] })).toBe(false);
  });

  it("answers a yes or a no, never the text", () => {
    expect(UNSENT_WORK_SCRIPT).not.toMatch(/return [^;]*(value|textContent)\s*;/);
    expect(typeof probe({ fields: [field("secret")] })).toBe("boolean");
  });

  it("any window with work counts, and runs the fixed script in its own world", async () => {
    const a = page(async () => false);
    const b = page(async () => true);
    expect(await hasUnsentWork([a, b])).toBe(true);
    expect(a.executeJavaScriptInIsolatedWorld).toHaveBeenCalledExactlyOnceWith(expect.any(Number), [
      { code: UNSENT_WORK_SCRIPT },
    ]);
    expect(a.executeJavaScriptInIsolatedWorld.mock.calls[0]?.at(0)).toBeGreaterThanOrEqual(1000);
    expect(await hasUnsentWork([a])).toBe(false);
    expect(await hasUnsentWork([])).toBe(false);
  });

  it("anything but `true`, a page that fails and one that never answers hold nothing back", async () => {
    vi.useFakeTimers();
    const odd = page(async () => "yes");
    const broken = page(async () => Promise.reject(new Error("gone")));
    const stuck = page(() => new Promise(() => {}));
    const gone = { ...page(async () => true), isDestroyed: () => true };
    const answer = hasUnsentWork([odd, broken, stuck, gone]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await answer).toBe(false);
    expect(gone.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  });
});
