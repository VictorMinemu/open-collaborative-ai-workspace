import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * OCW-001: Tab from the email field lands on the password field. The browser's focus order is the DOM order of the
 * focusable elements (no positive `tabIndex`), so the sign-in form is rendered to static markup with its data hooks
 * stubbed, and the focusable elements are read in document order.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/queries", () => ({
  useSetupStatus: () => ({ isPending: false, isError: false, data: { setupComplete: true } }),
  useMe: () => ({ data: undefined }),
  signedInMe: () => null,
  useSignIn: () => ({ isPending: false, mutateAsync: async () => undefined }),
}));
vi.mock("@/lib/account-queries", () => ({ useAuthCapabilities: () => ({ data: undefined }) }));
vi.mock("@/components/auth/forgot-password-dialog", () => ({ ForgotPasswordDialog: () => null }));

const { default: LoginPage } = await import("./page");

/** The focusable elements of the form in document order: `[tag, id or test id or label]`. */
function focusOrder(html: string): string[] {
  const form = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
  const out: string[] = [];
  for (const m of form.matchAll(/<(input|button|a|select|textarea)\b([^>]*)>/g)) {
    const attrs = m[2] ?? "";
    if (/\sdisabled(=""|\s|\/?$)/.test(attrs) || /tabindex="-1"/i.test(attrs) || /type="hidden"/.test(attrs))
      continue;
    const name =
      /\bid="([^"]+)"/.exec(attrs)?.[1] ??
      /data-testid="([^"]+)"/.exec(attrs)?.[1] ??
      /aria-label="([^"]+)"/.exec(attrs)?.[1] ??
      /type="([^"]+)"/.exec(attrs)?.[1] ??
      m[1];
    out.push(name as string);
  }
  return out;
}

describe("login form focus order (OCW-001)", () => {
  const html = renderToStaticMarkup(<LoginPage />);

  it("moves from the email field straight to the password field", () => {
    const order = focusOrder(html);
    expect(order.indexOf("email")).toBeGreaterThanOrEqual(0);
    expect(order[order.indexOf("email") + 1]).toBe("password");
  });

  it("still offers Forgot password? after the password field, and never uses a positive tabindex", () => {
    const order = focusOrder(html);
    expect(order.indexOf("forgot-password")).toBeGreaterThan(order.indexOf("password"));
    expect(html).not.toMatch(/tabindex="[1-9]/i);
  });
});
