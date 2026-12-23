import { ConnectOption, ConnectState, ConnectWidget } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  assertConnectTransition,
  CONNECT_TRANSITIONS,
  type ConnectPosition,
  canConnectTransition,
  expiresAtFor,
  expiryFor,
  optionById,
  optionsFor,
  optionView,
  undoUntil,
} from "./connect-requests";

/**
 * 07.41-06 (D-03; UI-SPEC "State vocabulary"; T-07.41-06-03, -04): the request store's pure rules. A request moves only
 * along the listed transitions, every card expires after the UI-SPEC default, and a choice's options are opaque ids whose
 * values stay on the server.
 */

const at = (widget: ConnectWidget, state: ConnectState): ConnectPosition => ({ widget, state });
const key = (p: ConnectPosition) => `${p.widget}:${p.state}`;

/** The UI-SPEC moves, written out by hand (the table must match this list exactly, no more, no less). */
const ALLOWED: ReadonlyArray<readonly [ConnectPosition, ConnectPosition]> = [
  // choice idle → pending → next widget idle (a follow-up question, sign-in, secret or confirmation) | failed | cancelled.
  [at("choice", "idle"), at("choice", "pending")],
  [at("choice", "pending"), at("choice", "idle")],
  [at("choice", "pending"), at("waiting_admin", "idle")],
  [at("choice", "pending"), at("turn_on", "idle")],
  [at("waiting_admin", "idle"), at("waiting_admin", "cancelled")],
  [at("waiting_admin", "idle"), at("sign_in", "idle")],
  [at("turn_on", "idle"), at("sign_in", "idle")],
  [at("choice", "pending"), at("sign_in", "idle")],
  [at("choice", "pending"), at("secret", "idle")],
  [at("choice", "pending"), at("confirm", "idle")],
  // A multi-select commit that is the sign-in itself (R-03, one tap), and "Ask an admin" (the asked-admin receipt).
  [at("choice", "pending"), at("sign_in", "pending")],
  [at("choice", "pending"), at("receipt", "done")],
  [at("choice", "pending"), at("choice", "failed")],
  [at("choice", "pending"), at("choice", "cancelled")],
  // 07.41-22 (R-06, UI-SPEC W1): an account choice is decided on the card itself, which stays the choice, done.
  [at("choice", "pending"), at("choice", "done")],
  // Try again on a retryable failed choice.
  [at("choice", "failed"), at("choice", "pending")],
  // sign_in and secret: idle or failed → pending → receipt done | failed.
  [at("sign_in", "idle"), at("sign_in", "pending")],
  [at("sign_in", "failed"), at("sign_in", "pending")],
  [at("sign_in", "pending"), at("receipt", "done")],
  [at("sign_in", "pending"), at("sign_in", "failed")],
  [at("secret", "idle"), at("secret", "pending")],
  [at("secret", "failed"), at("secret", "pending")],
  [at("secret", "pending"), at("receipt", "done")],
  [at("secret", "pending"), at("secret", "failed")],
  // confirm: idle → pending → receipt done | cancelled | failed (no longer allowed).
  [at("confirm", "idle"), at("confirm", "pending")],
  [at("confirm", "pending"), at("receipt", "done")],
  [at("confirm", "pending"), at("confirm", "cancelled")],
  [at("confirm", "pending"), at("confirm", "failed")],
  // receipt: done → pending (Undo or Connect again) → done (undone, or the undo did not apply) | sign_in | secret idle.
  [at("receipt", "done"), at("receipt", "pending")],
  [at("receipt", "pending"), at("receipt", "done")],
  [at("receipt", "pending"), at("sign_in", "idle")],
  [at("receipt", "pending"), at("secret", "idle")],
  [at("receipt", "pending"), at("waiting_admin", "idle")],
  [at("receipt", "pending"), at("turn_on", "idle")],
  // Any idle or failed widget (and a pending one left past its expiry) → superseded | expired; never a receipt.
  ...(["choice", "sign_in", "secret", "confirm", "waiting_admin", "turn_on"] as const).flatMap((w) => [
    [at(w, "idle"), at(w, "superseded")] as const,
    [at(w, "idle"), at(w, "expired")] as const,
    [at(w, "failed"), at(w, "superseded")] as const,
    [at(w, "failed"), at(w, "expired")] as const,
    [at(w, "pending"), at(w, "expired")] as const,
  ]),
];

const allPositions = ConnectWidget.options.flatMap((w) => ConnectState.options.map((s) => at(w, s)));

describe("CONNECT_TRANSITIONS (D-03, UI-SPEC state vocabulary)", () => {
  it("lists exactly the UI-SPEC moves", () => {
    const listed = CONNECT_TRANSITIONS.map(([from, to]) => `${key(from)}>${key(to)}`).sort();
    const expected = ALLOWED.map(([from, to]) => `${key(from)}>${key(to)}`).sort();
    expect(listed).toEqual(expected);
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("accepts every listed move and refuses every other pair with invalid_transition", () => {
    const allowed = new Set(ALLOWED.map(([from, to]) => `${key(from)}>${key(to)}`));
    let refused = 0;
    for (const from of allPositions) {
      for (const to of allPositions) {
        const ok = allowed.has(`${key(from)}>${key(to)}`);
        expect(canConnectTransition(from, to), `${key(from)} → ${key(to)}`).toBe(ok);
        if (ok) expect(() => assertConnectTransition(from, to)).not.toThrow();
        else {
          refused += 1;
          expect(() => assertConnectTransition(from, to), `${key(from)} → ${key(to)}`).toThrow(
            expect.objectContaining({ code: "invalid_transition", statusCode: 409 }),
          );
        }
      }
    }
    expect(refused).toBe(allPositions.length ** 2 - ALLOWED.length);
  });

  it("a final state never moves, and nothing reaches a receipt but a decision", () => {
    for (const state of ["expired", "superseded", "cancelled"] as const) {
      for (const widget of ConnectWidget.options) {
        for (const to of allPositions) expect(canConnectTransition(at(widget, state), to)).toBe(false);
      }
    }
    for (const w of ["choice", "sign_in", "secret", "confirm", "waiting_admin", "turn_on"] as const) {
      expect(canConnectTransition(at(w, "idle"), at("receipt", "done"))).toBe(false);
      expect(canConnectTransition(at(w, "idle"), at(w, "done"))).toBe(false);
    }
    // A done receipt is never superseded or expired (the person's change stands).
    expect(canConnectTransition(at("receipt", "done"), at("receipt", "superseded"))).toBe(false);
    expect(canConnectTransition(at("receipt", "done"), at("receipt", "expired"))).toBe(false);
  });
});

describe("expiry (UI-SPEC expiry table)", () => {
  const HOUR = 60 * 60 * 1000;

  it("24 h for choice, sign-in and secret; 30 min for a confirmation; none for a receipt", () => {
    expect(expiryFor("choice")).toBe(24 * HOUR);
    expect(expiryFor("sign_in")).toBe(24 * HOUR);
    expect(expiryFor("secret")).toBe(24 * HOUR);
    expect(expiryFor("confirm")).toBe(30 * 60 * 1000);
    expect(expiryFor("receipt")).toBeNull();
  });

  it("expiresAtFor is now plus the default, as an ISO time; null for a receipt", () => {
    const now = Date.parse("2026-12-22T10:00:00.000Z");
    expect(expiresAtFor("sign_in", now)).toBe("2026-12-23T10:00:00.000Z");
    expect(expiresAtFor("confirm", now)).toBe("2026-12-22T10:30:00.000Z");
    expect(expiresAtFor("receipt", now)).toBeNull();
  });

  it("undoUntil is 24 h after the change was done, from a date, a number or a database time", () => {
    expect(undoUntil("2026-12-22T10:00:00.000Z")).toBe("2026-12-23T10:00:00.000Z");
    expect(undoUntil(Date.parse("2026-12-22T10:00:00.000Z"))).toBe("2026-12-23T10:00:00.000Z");
    expect(undoUntil(new Date("2026-12-22T10:00:00.000Z"))).toBe("2026-12-23T10:00:00.000Z");
    expect(undoUntil("2026-12-22 10:00:00.5+00")).toBe("2026-12-23T10:00:00.500Z");
  });
});

describe("options (T-07.41-06-03)", () => {
  const values = [
    { label: "Soporte", detail: "Operaciones", value: { kind: "unit", id: "u-1" } },
    { label: "Soporte", detail: "Ventas", value: { kind: "unit", id: "u-2" } },
    { label: "Just me", detail: null, value: "me" },
  ];

  it("mints one opaque 16-byte base64url id per option and keeps the value server-side", () => {
    const stored = optionsFor(values);
    expect(stored).toHaveLength(3);
    for (const [i, o] of stored.entries()) {
      expect(o.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(Buffer.from(o.id, "base64url")).toHaveLength(16);
      expect(o).toEqual({ id: o.id, ...values[i] });
    }
    expect(new Set(stored.map((o) => o.id)).size).toBe(3);
    // Two mints never share ids.
    const again = optionsFor(values);
    for (const o of again) expect(stored.map((s) => s.id)).not.toContain(o.id);
  });

  it("refuses more options than a request may keep, and an empty label", () => {
    expect(() =>
      optionsFor(Array.from({ length: 51 }, (_, i) => ({ label: `T${i}`, detail: null, value: i }))),
    ).toThrow();
    expect(() => optionsFor([{ label: "", detail: null, value: 1 }])).toThrow();
  });

  it("optionView strips the value and is a valid contract option", () => {
    const [stored] = optionsFor(values);
    if (!stored) throw new Error("no option");
    const view = optionView(stored);
    expect(view).toEqual({ id: stored.id, label: "Soporte", detail: "Operaciones" });
    expect("value" in view).toBe(false);
    expect(ConnectOption.parse(view)).toEqual(view);
  });

  it("optionById answers the stored option, and null for an unknown or malformed id", () => {
    const stored = optionsFor(values);
    const second = stored[1];
    if (!second) throw new Error("no option");
    expect(optionById(stored, second.id)).toEqual(second);
    expect(optionById(stored, "AAAAAAAAAAAAAAAAAAAAAA")).toBeNull();
    expect(optionById(stored, "")).toBeNull();
    expect(optionById(stored, "value")).toBeNull();
    expect(optionById([], second.id)).toBeNull();
  });
});
