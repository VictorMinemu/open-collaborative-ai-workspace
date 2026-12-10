import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CLONE_HOSTS, DEFAULT_WORK_ZONE_POLICY, type WorkZonePolicyView } from "@ocw/contracts";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { cloneHostsMutation, workZonePolicyKeys } from "@/lib/workzone-policy-queries";
import {
  CLONE_HOSTS_COPY,
  CloneHostsCard,
  cloneHostSaveError,
  isDefaultCloneHosts,
  normalizeCloneHostInput,
  removeCloneHost,
  restoreDefaultCloneHosts,
} from "./clone-hosts-card";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/**
 * Settings › Work Zone policy › Allowed sites for Git copies (07.22-19, D-06, D-20, UI-SPEC § 7). The organization's
 * list of Git sites a new project may be copied from. Each change is one PUT carrying only `allowedCloneHosts`; the
 * API checks every entry against the egress rules and audits it. The page only tidies what the admin typed.
 */

const T = "2026-11-09T09:00:00.000Z";
const DEFAULTS = [...DEFAULT_CLONE_HOSTS];

function view(hosts: string[] | undefined = DEFAULTS): WorkZonePolicyView {
  return {
    ...structuredClone(DEFAULT_WORK_ZONE_POLICY),
    allowedCloneHosts: hosts,
    updatedAt: T,
    knownModels: { "claude-code": [], codex: [] },
  };
}

const render = (hosts: readonly string[]) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <CloneHostsCard hosts={hosts} />
    </QueryClientProvider>,
  );

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const tagsOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`, "g")) ?? [];

beforeEach(() => {
  vi.mocked(api.put).mockReset();
  vi.mocked(toast).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("normalizeCloneHostInput (Task 2)", () => {
  it("trims, lowercases and strips https:// and a trailing /", () => {
    expect(normalizeCloneHostInput("  HTTPS://Git.Example.com/ ", DEFAULTS)).toEqual({
      ok: true,
      host: "git.example.com",
    });
    expect(normalizeCloneHostInput("git.example.com", [])).toEqual({ ok: true, host: "git.example.com" });
    expect(normalizeCloneHostInput("*.example.com", [])).toEqual({ ok: true, host: "*.example.com" });
  });

  it("refuses a path, or anything that is not a site name, with the path sentence", () => {
    const pathError = "Enter a site like git.example.com, without a path.";
    expect(normalizeCloneHostInput("git.example.com/acme", DEFAULTS)).toEqual({
      ok: false,
      error: pathError,
    });
    expect(normalizeCloneHostInput("https://github.com/acme/site", DEFAULTS)).toEqual({
      ok: false,
      error: pathError,
    });
    for (const raw of ["example", "git.example.com:8080", "git example.com", "http://git.example.com"]) {
      expect(normalizeCloneHostInput(raw, []), raw).toEqual({ ok: false, error: pathError });
    }
  });

  it("refuses a site already on the list", () => {
    expect(normalizeCloneHostInput("GitHub.com", DEFAULTS)).toEqual({
      ok: false,
      error: "github.com is already on the list.",
    });
  });

  it("refuses local names and addresses with the private sentence (the API checks again)", () => {
    for (const raw of ["localhost", "10.0.0.1", "169.254.169.254", "a.localhost", "[::1]", "127.1"]) {
      expect(normalizeCloneHostInput(raw, []), raw).toEqual({
        ok: false,
        error: "Private and local addresses can't be added.",
      });
    }
  });

  it("refuses a 51st site with the cap sentence, before the API is asked", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `git${i}.example.com`);
    expect(normalizeCloneHostInput("git.example.org", fifty)).toEqual({
      ok: false,
      error: "You can list up to 50 sites.",
    });
    // 49 listed: the 50th is fine.
    expect(normalizeCloneHostInput("git.example.org", fifty.slice(1))).toEqual({
      ok: true,
      host: "git.example.org",
    });
    // The more specific sentences still win on a full list.
    expect(normalizeCloneHostInput("git0.example.com", fifty)).toEqual({
      ok: false,
      error: "git0.example.com is already on the list.",
    });
    expect(normalizeCloneHostInput("localhost", fifty)).toEqual({
      ok: false,
      error: "Private and local addresses can't be added.",
    });
  });

  it("an empty field is no change", () => {
    expect(normalizeCloneHostInput("   ", DEFAULTS)).toEqual({ ok: false, error: null });
  });
});

describe("the API's refusals (Task 2)", () => {
  it("clone_host_refused and the grammar's validation_error both read as the private sentence", () => {
    const priv = "Private and local addresses can't be added.";
    expect(cloneHostSaveError(new ApiRequestError(400, "clone_host_refused", "x", { host: "x" }))).toBe(priv);
    expect(cloneHostSaveError(new ApiRequestError(400, "validation_error", "x"))).toBe(priv);
  });

  it("the API's list-length refusal reads as the cap sentence, not the private one", () => {
    const tooMany = new ApiRequestError(400, "validation_error", "Request validation failed", [
      {
        keyword: "too_big",
        instancePath: "/allowedCloneHosts",
        schemaPath: "#/allowedCloneHosts/too_big",
        message: "Too big: expected array to have <=50 items",
        params: { origin: "array", maximum: 50, inclusive: true },
      },
    ]);
    expect(cloneHostSaveError(tooMany)).toBe("You can list up to 50 sites.");
    // A site name too long is a bad site, not a long list (the existing grammar sentence).
    const longName = new ApiRequestError(400, "validation_error", "Request validation failed", [
      {
        keyword: "too_big",
        instancePath: "/allowedCloneHosts/3",
        params: { origin: "string", maximum: 253 },
      },
    ]);
    expect(cloneHostSaveError(longName)).toBe("Private and local addresses can't be added.");
  });

  it("anything else is the fixed retry sentence", () => {
    expect(cloneHostSaveError(new ApiRequestError(403, "forbidden", "x"))).toBe(
      "Couldn't change this setting. Try again.",
    );
    expect(cloneHostSaveError(new Error("boom"))).toBe("Couldn't change this setting. Try again.");
  });
});

describe("the card (Task 2)", () => {
  it("the defaults: four rows with Remove, the field and Add site, no Restore link", () => {
    const html = render(DEFAULTS);
    expect(html).toContain('id="clone-hosts"');
    expect(tagsOf(html, "clone-hosts")).toHaveLength(1);
    const t = text(html);
    expect(t).toContain("Allowed sites for Git copies");
    expect(t).toContain("Members can start a project from a public Git address on these sites only.");
    expect(tagsOf(html, "clone-host-row")).toHaveLength(4);
    const removes = tagsOf(html, "clone-host-remove");
    expect(removes.map((tag) => /aria-label="([^"]+)"/.exec(tag)?.[1])).toEqual(
      DEFAULTS.map((h) => `Remove ${h}`),
    );
    // 44 px below 768.
    for (const tag of removes) expect(tag).toContain("max-md:size-11");
    const input = tagsOf(html, "clone-host-input")[0] ?? "";
    expect(input).toContain('aria-label="Site to allow"');
    expect(input).toContain('placeholder="git.example.com"');
    expect(input).toContain("max-md:h-11");
    expect(t).toContain("Add site");
    expect(t).not.toContain("Restore the defaults");
    expect(html).toContain('aria-label="Allowed sites"');
    // The rows are 44 px tall.
    for (const tag of tagsOf(html, "clone-host-row")) expect(tag).toContain("min-h-11");
  });

  it("an edited list offers Restore the defaults (order does not matter)", () => {
    expect(text(render(["github.com", "git.example.com"]))).toContain("Restore the defaults");
    expect(text(render([...DEFAULTS].reverse()))).not.toContain("Restore the defaults");
    expect(isDefaultCloneHosts([...DEFAULTS].reverse())).toBe(true);
    expect(isDefaultCloneHosts(DEFAULTS.slice(1))).toBe(false);
    expect(isDefaultCloneHosts([...DEFAULTS, "git.example.com"])).toBe(false);
  });

  it("an empty list says what that means", () => {
    const html = render([]);
    expect(text(html)).toContain("No sites allowed. Members can only create empty projects.");
    expect(tagsOf(html, "clone-host-row")).toHaveLength(0);
    expect(text(html)).toContain("Restore the defaults");
  });

  it("is mounted on the Work Zone policy page; the policy form no longer carries the list", () => {
    const source = readFileSync(join(__dirname, "work-zone-policy-settings.tsx"), "utf8");
    expect(source).toContain("<CloneHostsCard");
    expect(CLONE_HOSTS_COPY.title).toBe("Allowed sites for Git copies");
  });
});

describe("saving the list (Task 2)", () => {
  function client(hosts: string[] = DEFAULTS): QueryClient {
    const qc = new QueryClient();
    qc.setQueryData(workZonePolicyKeys.policy, view(hosts));
    return qc;
  }
  const cached = (qc: QueryClient) =>
    qc.getQueryData<WorkZonePolicyView>(workZonePolicyKeys.policy)?.allowedCloneHosts;

  it("is one PUT with only allowedCloneHosts; the list changes at once and takes the API's answer", async () => {
    let resolve: (v: WorkZonePolicyView) => void = () => {};
    vi.mocked(api.put).mockReturnValue(new Promise((r) => (resolve = r)));
    const qc = client();
    const done = new MutationObserver(qc, cloneHostsMutation(qc)).mutate(["github.com"]);
    await vi.waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.put).mock.calls[0]?.[0]).toBe("/api/v1/work-zone-policy");
    const sent = vi.mocked(api.put).mock.calls[0]?.[1] as { body: object } | undefined;
    expect(sent?.body).toEqual({ allowedCloneHosts: ["github.com"] });
    expect(cached(qc)).toEqual(["github.com"]);
    resolve(view(["github.com"]));
    await done;
    expect(cached(qc)).toEqual(["github.com"]);
  });

  it("a refusal puts the list back", async () => {
    vi.mocked(api.put).mockRejectedValue(new ApiRequestError(400, "clone_host_refused", "x"));
    const qc = client();
    await expect(
      new MutationObserver(qc, cloneHostsMutation(qc)).mutate([...DEFAULTS, "metadata.google.internal"]),
    ).rejects.toThrow();
    expect(cached(qc)).toEqual(DEFAULTS);
  });

  it("Remove saves at once and offers Undo for 6 s, which puts the site back where it was", () => {
    let current: string[] = [...DEFAULTS];
    const save = vi.fn(
      (hosts: string[], opts: { onSuccess?: () => void; onError?: (e: unknown) => void }) => {
        current = hosts;
        opts.onSuccess?.();
      },
    );
    removeCloneHost("gitlab.com", () => current, save);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toEqual(["github.com", "bitbucket.org", "codeberg.org"]);
    expect(toast).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(toast).mock.calls[0] ?? [];
    expect(message).toBe("gitlab.com removed");
    const opts = options as { duration: number; action: { label: string; onClick: () => void } };
    expect(opts.duration).toBe(6000);
    expect(opts.action.label).toBe("Undo");
    // Meanwhile another site was added; Undo keeps it and restores gitlab.com at its old place.
    current = [...current, "git.example.com"];
    opts.action.onClick();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toEqual([
      "github.com",
      "gitlab.com",
      "bitbucket.org",
      "codeberg.org",
      "git.example.com",
    ]);
  });

  it("a failed Remove says so with the fixed sentence and offers no Undo", () => {
    const save = vi.fn((_hosts: string[], opts: { onSuccess?: () => void; onError?: (e: unknown) => void }) =>
      opts.onError?.(new ApiRequestError(500, "internal", "x")),
    );
    removeCloneHost("gitlab.com", () => DEFAULTS, save);
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Couldn't change this setting. Try again.");
  });

  it("Restore the defaults saves the four defaults and says so", () => {
    const save = vi.fn((_hosts: string[], opts: { onSuccess?: () => void; onError?: (e: unknown) => void }) =>
      opts.onSuccess?.(),
    );
    restoreDefaultCloneHosts(save);
    expect(save.mock.calls[0]?.[0]).toEqual(DEFAULTS);
    expect(toast.success).toHaveBeenCalledWith("Defaults restored");
  });
});
