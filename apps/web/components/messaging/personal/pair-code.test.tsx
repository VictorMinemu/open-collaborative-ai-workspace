import { readFileSync } from "node:fs";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import { PERSONAL_WA_COPY } from "../personal-copy";
import { pairIssue, requestPairCode } from "./api";
import {
  copyThenReset,
  countdown,
  formatCode,
  normalizePhone,
  PairCodeDisplay,
  PairCodeForm,
  spellCode,
  submitNumber,
} from "./pair-code";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, post: vi.fn(), get: vi.fn() } };
});

/**
 * Phase 34 (D-01, UI-SPEC § 2.3, W4, T-34-14-01): the number form and the pairing code. The web project renders without
 * a DOM, so the views are rendered to static markup and the number's path is driven through `submitNumber` with the
 * real `requestPairCode` over a mocked `api.post` and in-memory storage stubs.
 */
const es = PERSONAL_WA_COPY.es;
const post = vi.mocked(api.post);
const challenge = {
  challengeId: "10000000-0000-4000-8000-000000000099",
  epoch: 2,
  expiresAt: "2026-12-28T10:05:00.000Z",
  method: "code" as const,
};
const send = (v: { expectedRevision: number; phone: string }) =>
  requestPairCode(v).then(
    (data) => ({ ok: true as const, data }),
    (error: unknown) => ({ ok: false as const, error }),
  );

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

beforeEach(() => {
  post.mockReset();
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the number form", () => {
  it("accepts a spaced number with its prefix and posts only its digits, once, in the body", async () => {
    expect(normalizePhone("+34 600 000 000")).toBe("34600000000");
    expect(normalizePhone("+34-600.000.000")).toBe("34600000000");
    post.mockResolvedValueOnce(challenge);
    const out = await submitNumber("+34 600 000 000", 3, send);
    expect(post).toHaveBeenCalledTimes(1);
    const [path, opts] = post.mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/me/whatsapp/pair-code");
    expect(path).not.toMatch(/\d{2,}/);
    expect((opts as { body: unknown }).body).toEqual({ expectedRevision: 3, phone: "34600000000" });
    expect(out.pair).toEqual({ ...challenge, revision: 3 });
    // The number leaves the state once the code request is accepted.
    expect(out.state).toEqual({ phone: "", invalid: false });
  });

  it("refuses a short number with aria-invalid and the error line, without a request", async () => {
    expect(normalizePhone("600")).toBeNull();
    expect(normalizePhone("+0034600000000")).toBeNull();
    const out = await submitNumber("600", 3, send);
    expect(post).not.toHaveBeenCalled();
    expect(out.state.invalid).toBe(true);
    const html = render(
      <PairCodeForm language="es" phone="600" invalid busy={false} onChange={() => {}} onSubmit={() => {}} />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain(es["flow.numberInvalid"]);
    expect(html).toMatch(/aria-describedby="[^"]*-error/);
    expect(html).toContain('type="tel"');
    expect(html).toContain('inputMode="tel"');
    expect(html).toContain("min-h-11");
  });

  it("keeps the field read-only and the button disabled while the code is requested", () => {
    const html = render(
      <PairCodeForm
        language="es"
        phone="+34 600 000 000"
        invalid={false}
        busy
        onChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(html).toContain("readOnly");
    expect(html).toMatch(/<button[^>]* disabled=""/);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(es["flow.getting"]);
    expect(html).not.toContain('aria-invalid="true"');
  });

  it("maps a server refusal of the number to the field error and every limit to its own sentence", async () => {
    post.mockRejectedValueOnce(new ApiRequestError(400, "invalid_phone", "x"));
    const bad = await submitNumber("+34 600 000 000", 3, send);
    expect(bad.state.invalid).toBe(true);
    expect(bad.issue).toBeUndefined();
    const refusal = (status: number, code: string) => pairIssue(new ApiRequestError(status, code, "x"));
    expect(refusal(429, "pair_cooldown")).toBe("cooldown");
    expect(refusal(429, "pair_numbers_limit")).toBe("numbers");
    expect(refusal(429, "pair_org_limit")).toBe("org");
    expect(refusal(429, "rate_limited")).toBe("tooMany");
    expect(refusal(503, "pairing_unavailable")).toBe("codeUnavailable");
    expect(refusal(503, "whatsapp_unavailable")).toBe("unavailable");
    expect(refusal(409, "writer_busy")).toBe("busy");
    expect(refusal(403, "not_enabled")).toBe("off");
    post.mockRejectedValueOnce(new ApiRequestError(429, "pair_cooldown", "x"));
    const cooled = await submitNumber("+34 600 000 000", 3, send);
    expect(cooled.issue).toBe("cooldown");
  });

  it("never writes the number to storage, a URL or a query key", async () => {
    post.mockResolvedValueOnce(challenge);
    await submitNumber("+34 600 000 000", 3, send);
    for (const store of [localStorage, sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i) ?? "";
        expect(`${k}${store.getItem(k)}`).not.toMatch(/\d{7}/);
      }
    }
    for (const [path] of post.mock.calls) expect(String(path)).not.toMatch(/\d{2,}/);
    const dir = new URL(".", import.meta.url);
    for (const file of ["pair-code.tsx", "api.ts", "link-flow.tsx"]) {
      const src = readFileSync(new URL(file, dir), "utf8");
      expect(src).not.toMatch(/localStorage|sessionStorage|queryKey|useQuery\(|console\./);
    }
  });
});

describe("the code", () => {
  it("shows ABCD-EFGH in the 28 px mono style with a spelled label and a countdown from the server", () => {
    expect(formatCode("ABCD2EFG")).toBe("ABCD-2EFG");
    expect(spellCode("ABCDEFGH")).toBe("A B C D, E F G H");
    const now = Date.parse("2026-12-28T10:00:01.000Z");
    expect(countdown(challenge.expiresAt, now)).toBe("4:59");
    expect(countdown(challenge.expiresAt, Date.parse(challenge.expiresAt) + 5)).toBe("0:00");
    const html = render(
      <PairCodeDisplay
        language="es"
        code="ABCDEFGH"
        expiresAt={challenge.expiresAt}
        now={now}
        copied={false}
        onCopy={() => {}}
        onOther={() => {}}
      />,
    );
    expect(html).toContain("ABCD-EFGH");
    expect(html).toContain('aria-label="A B C D, E F G H"');
    for (const c of ["font-mono", "text-[28px]", "tracking-[0.12em]", "tabular-nums", "select-all"])
      expect(html).toContain(c);
    expect(html).toContain("Caduca en 4:59.");
    expect(html).toContain('aria-live="off"');
    expect(html).toContain(es["flow.copy"]);
    expect(html).toContain(es["flow.otherNumber"]);
    expect(html).toContain(es["flow.codeStep2"]);
  });

  it("says Copied for 2 s after a copy, then goes back", async () => {
    vi.useFakeTimers();
    const states: boolean[] = [];
    const write = vi.fn(async () => {});
    expect(await copyThenReset("ABCDEFGH", write, (v) => states.push(v))).toBe(true);
    expect(write).toHaveBeenCalledWith("ABCDEFGH");
    expect(states).toEqual([true]);
    vi.advanceTimersByTime(1999);
    expect(states).toEqual([true]);
    vi.advanceTimersByTime(1);
    expect(states).toEqual([true, false]);
    const copied = render(
      <PairCodeDisplay
        language="es"
        code="ABCDEFGH"
        expiresAt={challenge.expiresAt}
        now={0}
        copied
        onCopy={() => {}}
        onOther={() => {}}
      />,
    );
    expect(copied).toContain(es["flow.copied"]);
    expect(copied).toContain('role="status"');
    expect(
      await copyThenReset(
        "X",
        async () => Promise.reject(new Error("denied")),
        () => {},
      ),
    ).toBe(false);
  });

  it("renders the English copy from the same record", () => {
    const html = render(
      <PairCodeForm
        language="en"
        phone=""
        invalid={false}
        busy={false}
        onChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(html).toContain(PERSONAL_WA_COPY.en["flow.numberLabel"]);
    expect(html).toContain(PERSONAL_WA_COPY.en["flow.getCode"]);
    expect(html).toContain(`value=""`);
  });
});
