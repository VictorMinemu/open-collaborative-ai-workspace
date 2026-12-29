import type { ConnectorProposal, MeResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import {
  checkProposalUrl,
  noteCounter,
  ProposeConnectorDialog,
  type ProposeDialogMode,
} from "./propose-connector-dialog";

/**
 * The Propose dialog (07.26 D-27, C4; UI-SPEC § 6.4, § 7.1), rendered to static markup in node: the dialog renders in
 * place, buttons and fields are recorded with their props by test id, `useState` setters are recorded, and a state can
 * be seeded for one render (a static render never re-renders) so a test sees what the person sees after a press.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  sets: [] as unknown[],
  /** One render's first `useState(<key>)` starts at the value instead (consumed once). */
  seeds: new Map<unknown, unknown>(),
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const seeded = h.seeds.has(init);
    const start = seeded ? h.seeds.get(init) : init;
    if (seeded) h.seeds.delete(init);
    const [value, set] = actual.useState(start);
    return [
      value,
      (next: unknown) => {
        h.sets.push(next);
        set(next);
      },
    ];
  }) as unknown as typeof actual.useState;
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return {
    default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Recorded) =>
      createElement("a", { href, ...rest }, children),
  };
});
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      record(props as Recorded);
      return createElement(actual.Input, props);
    },
  };
});
vi.mock("@/components/ui/textarea", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/textarea")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Textarea: (props: Parameters<typeof actual.Textarea>[0]) => {
      record(props as Recorded);
      return createElement(actual.Textarea, props);
    },
  };
});
// The dialog in place, without Base UI (its portal renders nothing on a server).
vi.mock("@/components/ui/dialog", async () => {
  const { createElement, Fragment } = await import("react");
  const pass =
    (tag: string) =>
    ({ children, ...p }: Recorded & { children?: ReactNode }) =>
      createElement(tag, { "data-testid": p["data-testid"], class: p.className as string }, children);
  return {
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement(Fragment, null, children) : null,
    DialogContent: pass("div"),
    DialogHeader: pass("div"),
    DialogFooter: pass("div"),
    DialogTitle: pass("h2"),
    DialogDescription: pass("p"),
  };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    Tooltip: ({ content, children }: { content: ReactNode; children: ReactNode }) =>
      createElement(Fragment, null, children, createElement("span", { "data-tooltip": "" }, content)),
  };
});

const MESSAGE = "7a1e2b3c-4d5e-4f60-8a71-000000000101";
const HOLDED_SERVER = "7a1e2b3c-4d5e-4f60-8a71-0000000000e1";
const PROPOSAL = "7a1e2b3c-4d5e-4f60-8a71-000000000301";

const cardMode: ProposeDialogMode = {
  kind: "card",
  messageId: MESSAGE,
  candidate: 0,
  summary: {
    serviceName: "Holded",
    name: "Holded",
    source: "directory",
    host: "mcp.holded.com",
    auth: "oauth",
  },
};

const proposal = {
  id: PROPOSAL,
  url: "https://mcp.example.com/mcp",
  host: "mcp.example.com",
  note: "We send invoices.",
  source: "url",
  status: "pending",
} as unknown as ConnectorProposal;

function client(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(queryKeys.me, { user: { id: PROPOSAL } } as unknown as MeResponse);
  return qc;
}

function render(
  mode: ProposeDialogMode,
  opts: {
    qc?: QueryClient;
    onSent?: (p: ConnectorProposal) => void;
    onOpenChange?: (o: boolean) => void;
  } = {},
  extra: { onRefused?: (o: string) => void } = {},
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={opts.qc ?? client()}>
      <ProposeConnectorDialog
        open
        mode={mode}
        onOpenChange={opts.onOpenChange ?? (() => {})}
        onSent={opts.onSent}
        onRefused={extra.onRefused}
      />
    </QueryClientProvider>,
  );
}

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** Types into an uncontrolled field: its ref (from the render) holds what the person typed. */
function type(testId: string, value: string) {
  const ref = control(testId).ref as { current: unknown };
  ref.current = { value, focus: () => {} };
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const press = (testId: string) => (control(testId).onClick as () => void)();

/** The refusal a press left in the dialog's state. */
const lastRefusal = () =>
  [...h.sets]
    .reverse()
    .find((v): v is { code: string } => typeof v === "object" && v !== null && "code" in v);

beforeEach(() => {
  h.controls.clear();
  h.sets.length = 0;
  h.seeds.clear();
});
afterEach(() => {
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

describe("ProposeConnectorDialog: card mode (UI-SPEC § 6.4)", () => {
  it("shows the read-only summary of the card's candidate, the note and Send proposal; never a URL field", () => {
    const out = render(cardMode);
    expect(out).toContain('data-testid="propose-dialog"');
    expect(text(out)).toContain("Propose Holded to your admins");
    expect(text(out)).toContain(
      "An admin checks it and adds it for everyone. You'll get a notice when it's decided.",
    );
    const summary = text(out.slice(out.indexOf('data-testid="propose-summary"')));
    expect(summary).toContain("Holded");
    expect(summary).toContain("Checked by Tandem");
    expect(summary).toContain("mcp.holded.com");
    expect(summary).toContain("Sign-in (OAuth)");
    expect(out).not.toContain('data-testid="propose-url"');
    expect(text(out)).toContain("Why you need it (optional)");
    expect(control("propose-note").maxLength).toBe(280);
    expect(control("propose-note").rows).toBe(3);
    expect(text(out)).toContain("Cancel");
    expect(text(out)).toContain("Send proposal");
    expect(control("propose-send").className).toContain("max-lg:h-11");
  });

  it("Send posts { action: 'propose', candidate, note } to the card route, toasts and closes", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ kind: "proposed", proposal });
    const onOpenChange = vi.fn();
    const onSent = vi.fn();
    render(cardMode, { onOpenChange, onSent });
    type("propose-note", "  Invoices from chat.  ");
    press("propose-send");
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.post).toHaveBeenCalledWith(
      `/api/v1/cards/${MESSAGE}/connector-offer`,
      expect.objectContaining({ body: { action: "propose", candidate: 0, note: "Invoices from chat." } }),
    );
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Proposal sent to your admins.");
    expect(onSent).toHaveBeenCalledWith(proposal);
  });

  it("already proposed or already available closes without a toast and lets the card say it", async () => {
    for (const code of ["already_proposed", "already_available"]) {
      vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, code, code));
      const onOpenChange = vi.fn();
      const onRefused = vi.fn();
      render(cardMode, { onOpenChange }, { onRefused });
      press("propose-send");
      await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      expect(onRefused).toHaveBeenCalledWith(code);
    }
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  });
});

describe("ProposeConnectorDialog: find mode (07.26-33, the import result's own search, C4)", () => {
  const AGENT = "7a1e2b3c-4d5e-4f60-8a71-000000000401";
  const findMode = (
    over: Partial<Extract<ProposeDialogMode, { kind: "find" }>["candidate"]> = {},
  ): ProposeDialogMode => ({
    kind: "find",
    agentId: AGENT,
    serviceName: "Holded",
    candidate: {
      source: "registry",
      name: "io.github.someone/holded",
      description: null,
      host: "mcp.holded.example",
      url: "https://mcp.holded.example/mcp",
      auth: "key",
      checked: false,
      registryName: "io.github.someone/holded",
      registryVersion: "1.2.0",
      ...over,
    },
  });

  it("shows the same read-only summary as a card, never a URL field", () => {
    const out = render(findMode());
    expect(text(out)).toContain("Propose Holded to your admins");
    const summary = text(out.slice(out.indexOf('data-testid="propose-summary"')));
    expect(summary).toContain("io.github.someone/holded");
    expect(summary).toContain("Not reviewed");
    expect(summary).toContain("mcp.holded.example");
    expect(summary).toContain("API key");
    expect(out).not.toContain('data-testid="propose-url"');
  });

  it("Send posts the candidate's address and source to the proposals route as the person, for the agent", async () => {
    vi.mocked(api.post).mockResolvedValueOnce(proposal);
    const onSent = vi.fn();
    const onOpenChange = vi.fn();
    render(findMode(), { onSent, onOpenChange });
    type("propose-note", " For invoices. ");
    press("propose-send");
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith(proposal));
    expect(api.post).toHaveBeenCalledWith(
      "/api/v1/connector-proposals",
      expect.objectContaining({
        body: {
          url: "https://mcp.holded.example/mcp",
          source: "registry",
          registryName: "io.github.someone/holded",
          registryVersion: "1.2.0",
          agentId: AGENT,
          note: "For invoices.",
        },
      }),
    );
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Proposal sent to your admins.");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    vi.mocked(api.post).mockResolvedValueOnce(proposal);
    render(
      findMode({
        source: "directory",
        directoryId: "holded",
        registryName: undefined,
        registryVersion: undefined,
      }),
    );
    press("propose-send");
    await vi.waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith(
        "/api/v1/connector-proposals",
        expect.objectContaining({
          body: {
            url: "https://mcp.holded.example/mcp",
            source: "directory",
            directoryId: "holded",
            agentId: AGENT,
          },
        }),
      ),
    );
  });

  it("already proposed or already available closes and lets the result say it, like a card", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "already_proposed", "x"));
    const onOpenChange = vi.fn();
    const onRefused = vi.fn();
    render(findMode(), { onOpenChange }, { onRefused });
    press("propose-send");
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onRefused).toHaveBeenCalledWith("already_proposed");
  });

  it("a candidate without an address sends nothing and says it couldn't send", async () => {
    render(findMode({ url: null }));
    press("propose-send");
    await vi.waitFor(() => expect(lastRefusal()).toMatchObject({ code: "error" }));
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe("ProposeConnectorDialog: URL mode (UI-SPEC § 7.1)", () => {
  it("shows the address field with its hint, 16 px below 1024", () => {
    const out = render({ kind: "url" });
    expect(text(out)).toContain("Propose a connector");
    expect(text(out)).toContain("Server address");
    const url = control("propose-url");
    expect(url.type).toBe("url");
    expect(url.inputMode).toBe("url");
    expect(url.placeholder).toBe("https://mcp.example.com/mcp");
    expect(url.className).toContain("text-base lg:text-sm");
    expect(text(out)).toContain("The MCP server's address, from its docs.");
  });

  it("validates the address on submit and sends nothing when it is empty, not https or not a URL", async () => {
    expect(checkProposalUrl("")).toBe("Enter the server's address.");
    expect(checkProposalUrl("http://x.example/mcp")).toBe(
      "Enter an https address, like https://mcp.example.com/mcp.",
    );
    expect(checkProposalUrl("not a url")).toBe("Enter an https address, like https://mcp.example.com/mcp.");
    expect(checkProposalUrl("https://mcp.example.com/mcp")).toBeNull();

    for (const [value, sentence] of [
      ["", "Enter the server's address."],
      ["http://x.example/mcp", "Enter an https address, like https://mcp.example.com/mcp."],
      ["not a url", "Enter an https address, like https://mcp.example.com/mcp."],
    ] as const) {
      h.controls.clear();
      h.sets.length = 0;
      render({ kind: "url" });
      type("propose-url", value);
      press("propose-send");
      await vi.waitFor(() => expect(h.sets).toContain(sentence));
    }
    expect(api.post).not.toHaveBeenCalled();

    // The sentence shows under the field as its alert.
    h.seeds.set(undefined, "Enter the server's address.");
    const out = render({ kind: "url" });
    expect(out).toMatch(/role="alert"[^>]*>Enter the server(&#x27;|')s address\.</);
  });

  it("the note counter shows from 240 characters", () => {
    expect(noteCounter(239)).toBeNull();
    expect(noteCounter(240)).toBe("240/280");
    expect(noteCounter(241)).toBe("241/280");
    expect(render({ kind: "url" })).not.toContain('data-testid="propose-note-count"');
    // Typing a 241-character note counts it…
    (control("propose-note").onChange as (e: unknown) => void)({ currentTarget: { value: "x".repeat(241) } });
    expect(h.sets).toContain(241);
    // …and the dialog shows "241/280".
    h.seeds.set(0, 241);
    const out = render({ kind: "url" });
    expect(text(out)).toContain("241/280");
    expect(out).toContain('data-testid="propose-note-count"');
  });

  it("Send posts { url, note } to the proposals route, toasts, refreshes My proposals and hands the proposal back", async () => {
    vi.mocked(api.post).mockResolvedValueOnce(proposal);
    const qc = client();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const onSent = vi.fn();
    const onOpenChange = vi.fn();
    render({ kind: "url" }, { qc, onSent, onOpenChange });
    type("propose-url", " https://mcp.example.com/mcp ");
    type("propose-note", "We send invoices.");
    press("propose-send");
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith(proposal));
    expect(api.post).toHaveBeenCalledWith(
      "/api/v1/connector-proposals",
      expect.objectContaining({
        body: expect.objectContaining({ url: "https://mcp.example.com/mcp", note: "We send invoices." }),
      }),
    );
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Proposal sent to your admins.");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["my-connector-proposals"] });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("answers every refusal inline with UI-SPEC's sentence", async () => {
    const cases: Array<[unknown, string, string | null]> = [
      [
        new ApiRequestError(400, "url_not_allowed", "x"),
        "This address can't be used. Private, local and addresses with a password aren't allowed.",
        null,
      ],
      [
        new ApiRequestError(409, "already_available", "x", { name: "Holded", serverId: HOLDED_SERVER }),
        "Holded is already available.",
        `/settings/connections?connector=${HOLDED_SERVER}`,
      ],
      [
        new ApiRequestError(409, "already_proposed", "x"),
        "Someone already proposed this. An admin will review it.",
        null,
      ],
      [
        new ApiRequestError(409, "member_pending_cap", "x"),
        "You have 5 proposals waiting. Wait for a decision or withdraw one in Settings › Connections.",
        null,
      ],
      [
        new ApiRequestError(409, "org_pending_cap", "x"),
        "Your organization has 50 proposals waiting. Try again later.",
        null,
      ],
      [new ApiRequestError(500, "internal", "boom"), "Couldn't send the proposal. Try again.", null],
      [
        new ApiRequestError(0, "network_error", "Can't reach the server"),
        "You're offline. Try again when you're back online.",
        null,
      ],
    ];
    for (const [err, sentence, connect] of cases) {
      h.controls.clear();
      h.sets.length = 0;
      vi.mocked(api.post).mockRejectedValueOnce(err);
      render({ kind: "url" });
      type("propose-url", "https://mcp.example.com/mcp");
      press("propose-send");
      await vi.waitFor(() => expect(lastRefusal()).toBeDefined());
      const refusal = lastRefusal();
      h.seeds.set(null, refusal);
      const out = render({ kind: "url" });
      const alert = out.slice(out.indexOf('data-testid="propose-error"'));
      expect(out).toMatch(/role="alert"[^>]*data-testid="propose-error"/);
      expect(text(alert)).toContain(sentence);
      if (connect) {
        expect(alert).toContain(`href="${connect}"`);
        expect(text(alert)).toContain("Connect");
      } else {
        expect(alert).not.toContain('data-testid="propose-connect"');
      }
    }
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });
});
