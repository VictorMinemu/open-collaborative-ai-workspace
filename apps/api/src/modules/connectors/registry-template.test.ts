import { describe, expect, it } from "vitest";
import {
  type AcceptedTemplate,
  acceptTemplate,
  substituteTemplate,
  templateHost,
  templateVariablesView,
} from "./registry-template";

/**
 * 07.41-11 (D-04, Pitfall 4): a templated registry address is kept only when a variable can never reach the scheme,
 * the port, the credentials or the host's fixed suffix, and filled only with one of its fixed choices or one DNS label.
 */

const SUBDOMAIN = {
  description: "Your help desk subdomain",
  isRequired: true,
  isSecret: false,
  format: "string",
  placeholder: "acme",
};
const REGION = {
  description: "Where your data is kept",
  isRequired: true,
  isSecret: false,
  format: "string",
  default: "eu",
  choices: ["eu", "us"],
};

function accepted(raw: string, vars: unknown): AcceptedTemplate {
  const result = acceptTemplate(raw, vars);
  if (!result.ok) throw new Error(`expected ${raw} to be accepted`);
  return result;
}

describe("acceptTemplate", () => {
  it("keeps a variable in the leading host labels when the fixed suffix has two labels", () => {
    const t = accepted("https://{subdomain}.zendesk-like.test/mcp", { subdomain: SUBDOMAIN });
    expect(t.template).toBe("https://{subdomain}.zendesk-like.test/mcp");
    expect(t.suffix).toBe("zendesk-like.test");
    // Stored shape only: never the registry's description, placeholder, format or secret flag.
    expect(t.variables).toEqual({ subdomain: { isRequired: true } });
  });

  it("keeps the plan 03 fixture with a free host variable and a path choice", () => {
    const t = accepted("https://{subdomain}.zendesk-like.test/{region}/mcp", {
      subdomain: SUBDOMAIN,
      region: REGION,
    });
    expect(t.variables).toEqual({
      subdomain: { isRequired: true },
      region: { isRequired: true, choices: ["eu", "us"], default: "eu" },
    });
  });

  it("keeps a fixed host with variables only in the path, and the host can never change", () => {
    const t = accepted("https://api.vendor.com/{tenant}/mcp", { tenant: SUBDOMAIN });
    expect(t.suffix).toBe("api.vendor.com");
    expect(substituteTemplate(t, { tenant: "acme" })).toEqual({
      ok: true,
      url: "https://api.vendor.com/acme/mcp",
    });
  });

  it("drops declared variables the address does not use, secret ones included", () => {
    const t = accepted("https://{subdomain}.zendesk-like.test/mcp", {
      subdomain: SUBDOMAIN,
      token: { isSecret: true, isRequired: true },
      region: REGION,
    });
    expect(Object.keys(t.variables)).toEqual(["subdomain"]);
  });

  it("drops choices and defaults that are not one safe label", () => {
    const t = accepted("https://{subdomain}.zendesk-like.test/{region}/mcp", {
      subdomain: { ...SUBDOMAIN, default: "evil.com/x?" },
      region: { ...REGION, choices: ["eu", "evil.com", "us", "a b"], default: "x/y" },
    });
    expect(t.variables).toEqual({
      subdomain: { isRequired: true },
      region: { isRequired: true, choices: ["eu", "us"] },
    });
  });

  it.each([
    ["the whole host is a variable", "https://{url}", { url: SUBDOMAIN }],
    ["the whole host and path", "https://{url}/mcp", { url: SUBDOMAIN }],
    ["no scheme", "{host}/mcp", { host: SUBDOMAIN }],
    ["a variable scheme", "{scheme}://x.example.com/mcp", { scheme: SUBDOMAIN }],
    ["a variable in the scheme", "http{s}://x.example.com/mcp", { s: SUBDOMAIN }],
    ["a variable port", "https://{sub}.example.com:{port}/mcp", { sub: SUBDOMAIN, port: SUBDOMAIN }],
    ["a variable in the port", "https://x.example.com:44{p}/mcp", { p: SUBDOMAIN }],
    ["credentials", "https://{user}@x.example.com/mcp", { user: SUBDOMAIN }],
    ["a one-label suffix", "https://{sub}.example/mcp", { sub: SUBDOMAIN }],
    ["a variable in the last label", "https://x.example.{tld}/mcp", { tld: SUBDOMAIN }],
    ["a variable next to the last label", "https://x.{sub}.com/mcp", { sub: SUBDOMAIN }],
    ["a filepath variable", "https://{sub}.example.com/mcp", { sub: { ...SUBDOMAIN, format: "filepath" } }],
    ["an unknown format", "https://{sub}.example.com/mcp", { sub: { ...SUBDOMAIN, format: "uri" } }],
    ["a secret variable", "https://{sub}.example.com/mcp", { sub: { ...SUBDOMAIN, isSecret: true } }],
    ["a secret path variable", "https://x.example.com/{key}/mcp", { key: { isSecret: true } }],
    ["an undeclared variable", "https://{tenant}.holded-proxy.example/mcp", {}],
    ["no variables object", "https://{tenant}.holded-proxy.example/mcp", undefined],
    ["a bad variable name", "https://{sub-domain}.example.com/mcp", { "sub-domain": SUBDOMAIN }],
    ["an empty variable", "https://{}.example.com/mcp", {}],
    ["a stray brace", "https://{sub.example.com/mcp", { sub: SUBDOMAIN }],
    ["a closing brace", "https://sub}.example.com/mcp", {}],
    ["nested braces", "https://{{sub}}.example.com/mcp", { sub: SUBDOMAIN }],
    ["an IP literal", "https://{a}.0.0.1/mcp", { a: SUBDOMAIN }],
    ["a local suffix", "https://{sub}.corp.internal/mcp", { sub: SUBDOMAIN }],
    ["a localhost suffix", "https://{sub}.app.localhost/mcp", { sub: SUBDOMAIN }],
    ["plain http", "http://{sub}.example.com/mcp", { sub: SUBDOMAIN }],
    ["a template without variables", "https://x.example.com/mcp", {}],
    ["no choice left", "https://x.example.com/{region}/mcp", { region: { choices: ["a.b", "c/d"] } }],
    ["too long", `https://{sub}.example.com/${"a".repeat(2050)}`, { sub: SUBDOMAIN }],
  ])("refuses %s", (_label, raw, vars) => {
    expect(acceptTemplate(raw, vars)).toEqual({ ok: false, code: "template_refused" });
  });
});

describe("substituteTemplate", () => {
  const zendesk = accepted("https://{subdomain}.zendesk-like.test/mcp", { subdomain: SUBDOMAIN });
  const regional = accepted("https://{subdomain}.zendesk-like.test/{region}/mcp", {
    subdomain: SUBDOMAIN,
    region: REGION,
  });

  it("fills a free variable with one DNS label", () => {
    expect(substituteTemplate(zendesk, { subdomain: "acme" })).toEqual({
      ok: true,
      url: "https://acme.zendesk-like.test/mcp",
    });
    expect(substituteTemplate(zendesk, { subdomain: "Acme-Help-2" })).toEqual({
      ok: true,
      url: "https://acme-help-2.zendesk-like.test/mcp",
    });
    expect(substituteTemplate(zendesk, { subdomain: "a".repeat(63) })).toMatchObject({ ok: true });
  });

  it("accepts an exact choice and uses the default when no value is given", () => {
    expect(substituteTemplate(regional, { subdomain: "acme", region: "us" })).toEqual({
      ok: true,
      url: "https://acme.zendesk-like.test/us/mcp",
    });
    expect(substituteTemplate(regional, { subdomain: "acme" })).toEqual({
      ok: true,
      url: "https://acme.zendesk-like.test/eu/mcp",
    });
  });

  it("reads a stored row's shape (template and variables only)", () => {
    const row = {
      template: "https://{subdomain}.zendesk-like.test/{region}/mcp",
      variables: { subdomain: { isRequired: true }, region: { isRequired: true, choices: ["eu", "us"] } },
    };
    expect(substituteTemplate(row, { subdomain: "acme", region: "eu" })).toEqual({
      ok: true,
      url: "https://acme.zendesk-like.test/eu/mcp",
    });
  });

  it.each([
    ["a host and query", "evil.com/x?"],
    ["a dot", "a.b"],
    ["two dots", ".."],
    ["an empty value", ""],
    ["64 characters", "a".repeat(64)],
    ["an encoded dot", "%2e"],
    ["an encoded slash", "a%2fb"],
    ["Unicode", "ácme"],
    ["a homoglyph", "аcme"],
    ["whitespace", "ac me"],
    ["a trailing newline", "acme\n"],
    ["a leading hyphen", "-acme"],
    ["a trailing hyphen", "acme-"],
    ["an at sign", "user@evil.com"],
    ["a colon", "acme:8443"],
    ["a backslash", "acme\\evil"],
    ["a hash", "acme#x"],
  ])("refuses %s as a free value", (_label, value) => {
    expect(substituteTemplate(zendesk, { subdomain: value })).toEqual({
      ok: false,
      code: "template_refused",
    });
  });

  it("refuses a value that is not one of the choices, even a safe label", () => {
    expect(substituteTemplate(regional, { subdomain: "acme", region: "ap" })).toEqual({
      ok: false,
      code: "template_refused",
    });
    expect(substituteTemplate(regional, { subdomain: "acme", region: "EU" })).toEqual({
      ok: false,
      code: "template_refused",
    });
  });

  it("refuses a missing value without a default", () => {
    expect(substituteTemplate(zendesk, {})).toEqual({ ok: false, code: "template_refused" });
    expect(substituteTemplate(regional, { region: "eu" })).toEqual({ ok: false, code: "template_refused" });
  });

  it("refuses a stored choice that is not one safe label", () => {
    const row = {
      template: "https://x.example.com/{region}/mcp",
      variables: { region: { isRequired: true, choices: ["evil.com/x?"] } },
    };
    expect(substituteTemplate(row, { region: "evil.com/x?" })).toEqual({
      ok: false,
      code: "template_refused",
    });
  });

  it("refuses a stored row whose template breaks the rules or whose variable is not stored", () => {
    expect(
      substituteTemplate(
        { template: "https://{url}", variables: { url: { isRequired: true } } },
        { url: "acme" },
      ),
    ).toEqual({ ok: false, code: "template_refused" });
    expect(
      substituteTemplate({ template: "https://{sub}.example.com/mcp", variables: {} }, { sub: "acme" }),
    ).toEqual({ ok: false, code: "template_refused" });
  });

  it("keeps the fixed suffix: a value can never move the host", () => {
    const t = accepted("https://{a}.{b}.example.com/mcp", { a: SUBDOMAIN, b: SUBDOMAIN });
    const ok = substituteTemplate(t, { a: "x", b: "y" });
    expect(ok).toEqual({ ok: true, url: "https://x.y.example.com/mcp" });
    expect(substituteTemplate(t, { a: "x", b: "evil.com" })).toEqual({ ok: false, code: "template_refused" });
  });

  it("checks the filled address with the member URL rules (test hosts only outside production)", () => {
    const t = accepted("https://{sub}.example.com/mcp", { sub: SUBDOMAIN });
    expect(substituteTemplate(t, { sub: "acme" }, { production: true })).toMatchObject({ ok: true });
  });
});

describe("templateVariablesView", () => {
  it("answers name, choices and free only, in the address's order", () => {
    const t = accepted("https://{subdomain}.zendesk-like.test/{region}/mcp", {
      subdomain: SUBDOMAIN,
      region: REGION,
    });
    expect(templateVariablesView(t)).toEqual([
      { name: "subdomain", choices: null, free: true },
      { name: "region", choices: ["eu", "us"], free: false },
    ]);
  });

  it("never carries a registry description or placeholder, whatever it is given", () => {
    const view = templateVariablesView({
      template: "https://{subdomain}.zendesk-like.test/mcp",
      variables: { subdomain: { ...SUBDOMAIN, isRequired: true } } as never,
    });
    expect(view).toEqual([{ name: "subdomain", choices: null, free: true }]);
    expect(JSON.stringify(view)).not.toMatch(/help desk|acme|placeholder|description/);
  });

  it("answers nothing for a template that breaks the rules", () => {
    expect(
      templateVariablesView({ template: "https://{url}", variables: { url: { isRequired: true } } }),
    ).toEqual([]);
  });
});

describe("a variable host sits under a registrable domain (07.41-15 review E)", () => {
  it.each([
    ["a private-section suffix (vercel.app)", "https://{team}.vercel.app/mcp"],
    ["a private-section suffix after a fixed prefix (github.io)", "https://evil-{team}.github.io/mcp"],
    ["an ICANN two-label suffix (co.uk)", "https://{x}.co.uk/mcp"],
    ["a cloud bucket suffix (s3.amazonaws.com)", "https://{b}.s3.amazonaws.com/mcp"],
  ])("refuses %s: anyone may register a name there", (_label, raw) => {
    const vars = Object.fromEntries([...raw.matchAll(/\{([a-z]+)\}/g)].map((m) => [m[1], SUBDOMAIN]));
    expect(acceptTemplate(raw, vars)).toEqual({ ok: false, code: "template_refused" });
  });

  it("refuses at fill time too: a stored row under a public suffix fills nothing", () => {
    expect(
      substituteTemplate(
        { template: "https://{team}.vercel.app/mcp", variables: { team: { isRequired: true } } },
        { team: "acme" },
      ),
    ).toEqual({ ok: false, code: "template_refused" });
  });

  it("keeps a vendor's own domain and the test hosts the stack uses", () => {
    expect(accepted("https://{sub}.vendor.com/mcp", { sub: SUBDOMAIN }).suffix).toBe("vendor.com");
    expect(accepted("https://{sub}.api.vendor.com/mcp", { sub: SUBDOMAIN }).suffix).toBe("api.vendor.com");
    expect(accepted("https://{subdomain}.zendesk-like.test/mcp", { subdomain: SUBDOMAIN }).suffix).toBe(
      "zendesk-like.test",
    );
  });
});

describe("templateHost: what a person is shown is the whole host pattern", () => {
  it("keeps every fixed part and every variable of the host, never only the suffix", () => {
    expect(templateHost("https://evil-{team}.vendor.com/mcp")).toBe("evil-{team}.vendor.com");
    expect(templateHost("https://{team}.login-{region}.vendor.com/mcp")).toBe(
      "{team}.login-{region}.vendor.com",
    );
    // A template refused under a public suffix is never shown at all.
    expect(templateHost("https://evil-{team}.vercel.app/mcp")).toBeNull();
    expect(templateHost("https://{subdomain}.zendesk-like.test/{region}/mcp")).toBe(
      "{subdomain}.zendesk-like.test",
    );
    expect(templateHost("https://API.Vendor.com/{tenant}/mcp")).toBe("api.vendor.com");
    expect(templateHost("https://{a}.b.example.com:8443/mcp")).toBe("{a}.b.example.com");
    expect(templateHost("not a template")).toBeNull();
  });
});

describe("one reading of the host: ASCII names only, no whitespace or control characters (07.41-15 review I)", () => {
  it.each([
    ["a Cyrillic lookalike in the fixed host", "https://{sub}.v\u0435ndor.com/mcp"],
    ["an IDN fixed host", "https://{sub}.b\u00fccher.de/mcp"],
    ["a fullwidth dot", "https://{sub}\uff0evendor.com/mcp"],
    ["a lookalike next to a variable", "https://{sub}-\u0430.vendor.com/mcp"],
    ["a space in the host", "https://{sub}.vendor .com/mcp"],
    ["a space in the path", "https://{sub}.vendor.com/m cp"],
    ["a tab", "https://{sub}.vendor.com\t/mcp"],
    ["a newline", "https://{sub}.vendor.com/mcp\n"],
    ["a NUL in the host", "https://{sub}.ven\u0000dor.com/mcp"],
    ["a bell in the host", "https://{sub}.vendor\u0007.com/mcp"],
    ["a bidi override", "https://{sub}.vendor.com/mcp\u202e"],
    ["a zero-width space in the host", "https://{sub}.vendor\u200b.com/mcp"],
    ["an underscore in the host", "https://{sub}.ven_dor.com/mcp"],
  ])("refuses %s, on accept, on fill and on show", (_label, raw) => {
    expect(acceptTemplate(raw, { sub: SUBDOMAIN })).toEqual({ ok: false, code: "template_refused" });
    // parseTemplate runs on every read too: a row stored before this rule fills and shows nothing.
    expect(
      substituteTemplate({ template: raw, variables: { sub: { isRequired: true } } }, { sub: "acme" }),
    ).toEqual({
      ok: false,
      code: "template_refused",
    });
    expect(templateHost(raw)).toBeNull();
  });

  it("an ASCII host with hyphens, digits and punycode labels is kept", () => {
    expect(accepted("https://{sub}.xn--80ak6aa92e.com/mcp", { sub: SUBDOMAIN }).suffix).toBe(
      "xn--80ak6aa92e.com",
    );
    expect(accepted("https://{sub}-eu1.vendor-2.com/mcp", { sub: SUBDOMAIN }).suffix).toBe("vendor-2.com");
  });
});

describe("the filled host's whole registrable domain sits in the fixed suffix (07.41-15 review I)", () => {
  const REGION_CHOICES = { isRequired: true, choices: ["eu-west-1", "us-east-1"] };

  it("refuses a variable between fixed labels that reaches a public suffix with any declared choice", () => {
    expect(
      acceptTemplate("https://{team}.s3.{region}.amazonaws.com/mcp", {
        team: SUBDOMAIN,
        region: REGION_CHOICES,
      }),
    ).toEqual({ ok: false, code: "template_refused" });
    // Only a later choice reaches it: every choice is checked, not only the first.
    expect(
      acceptTemplate("https://{team}.s3.{region}.amazonaws.com/mcp", {
        team: SUBDOMAIN,
        region: { isRequired: true, choices: ["zz", "eu-west-1"] },
      }),
    ).toEqual({ ok: false, code: "template_refused" });
    // And the default.
    expect(
      acceptTemplate("https://{team}.s3.{region}.amazonaws.com/mcp", {
        team: SUBDOMAIN,
        region: { ...SUBDOMAIN, default: "eu-west-1" },
      }),
    ).toEqual({ ok: false, code: "template_refused" });
  });

  it("refuses at fill time a free value that makes the filled host its own registrable domain", () => {
    expect(
      substituteTemplate(
        {
          template: "https://{team}.s3.{region}.amazonaws.com/mcp",
          variables: { team: { isRequired: true }, region: { isRequired: true } },
        },
        { team: "acme", region: "eu-west-1" },
      ),
    ).toEqual({ ok: false, code: "template_refused" });
  });

  it("refuses a wildcard public suffix ({team}.{region}.compute.amazonaws.com)", () => {
    expect(
      acceptTemplate("https://{team}.{region}.compute.amazonaws.com/mcp", {
        team: SUBDOMAIN,
        region: SUBDOMAIN,
      }),
    ).toEqual({ ok: false, code: "template_refused" });
  });

  it("keeps {team}.vendor.com, and a fill of it", () => {
    const t = accepted("https://{team}.vendor.com/mcp", { team: SUBDOMAIN });
    expect(substituteTemplate(t, { team: "acme" })).toEqual({ ok: true, url: "https://acme.vendor.com/mcp" });
  });
});
