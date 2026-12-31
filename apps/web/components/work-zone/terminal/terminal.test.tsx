import type { Project, WorkTerminal, WorkTerminalDevice } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  besideHref,
  clampSize,
  openTerminalOf,
  projectPlaces,
  quoteOutput,
  sessionPlace,
  sessionsNear,
  terminalStateText,
  worksInFolder,
} from "@/lib/work-terminals";
import { KeyRow } from "./key-row";
import { cleanPaste, safeLink, withCtrl } from "./screen";
import { connectTerminal, type TerminalConnection } from "./socket";
import { useTerminalPlaces } from "./terminal-items";
import { OtherTerminals, ProjectTerminals } from "./terminal-rows";
import { TerminalsContext, type TerminalsValue } from "./terminals-context";

let path = "/work-zone";
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => path }));
// xterm needs a browser; the helpers beside it do not.
for (const name of ["@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-search", "@xterm/addon-web-links"])
  vi.doMock(name, () => ({}));

const id = (n: number) => `01a11635-d6e7-7c87-9f17-${String(n).padStart(12, "0")}`;
const [MAC, REPO, TEAM, OTHER] = [id(1), id(2), id(3), id(4)];
const terminal = (over: Partial<WorkTerminal> = {}): WorkTerminal => ({
  id: id(10),
  deviceId: MAC,
  projectId: REPO,
  sessionId: null,
  name: "Terminal 1",
  state: "running",
  exitCode: null,
  busy: false,
  createdAt: "2026-12-30T12:00:00.000Z",
  ...over,
});
const project = (over: Record<string, unknown> = {}) =>
  ({
    id: REPO,
    name: "web-app",
    deviceId: MAC,
    deviceName: "Ana's MacBook",
    available: true,
    teamProject: { id: TEAM, name: "Portal" },
    ...over,
  }) as unknown as Project;
const device = (refusal: WorkTerminalDevice["refusal"] = null) => ({ deviceId: MAC, refusal });
const value = (over: Partial<TerminalsValue> = {}): TerminalsValue => ({
  ready: true,
  terminals: [],
  devices: [device()],
  projects: [project()],
  open: vi.fn(),
  restart: vi.fn(),
  rename: vi.fn(),
  close: vi.fn(),
  ...over,
});
const html = (node: React.ReactElement, v = value()) =>
  renderToStaticMarkup(<TerminalsContext.Provider value={v}>{node}</TerminalsContext.Provider>);

beforeEach(() => {
  path = "/work-zone";
});

describe("where a terminal can be opened", () => {
  it("offers the person's own folders of a project, and only on a computer in their list", () => {
    const elsewhere = project({ id: OTHER, deviceId: id(9), deviceName: "Luis's MacBook" });
    expect(projectPlaces([device()], [project(), elsewhere], { teamProjectId: TEAM })).toEqual([
      { projectId: REPO, label: "web-app · Ana's MacBook", reason: null },
    ]);
    expect(projectPlaces([], [project()], { teamProjectId: TEAM })).toEqual([]);
    expect(projectPlaces([device()], [project({ available: false })], { projectId: REPO })).toEqual([]);
  });
  it.each(["off_policy", "denied", "shared_server"] as const)("offers nothing when %s", (refusal) => {
    expect(sessionPlace([device(refusal)], { id: OTHER, projectId: REPO, deviceId: MAC })).toEqual([]);
  });
  it.each(["off_device", "offline", "unsupported", "unavailable"] as const)("says why when %s", (refusal) => {
    const [place] = sessionPlace([device(refusal)], { id: OTHER, projectId: REPO, deviceId: MAC });
    expect(place?.reason).toMatch(/\.$/);
    expect(place?.sessionId).toBe(OTHER);
  });
  it("never offers one in an archived session, nor without the provider", () => {
    const Count = ({ status }: { status: "idle" | "archived" }) => (
      <>{useTerminalPlaces({ session: { id: OTHER, projectId: REPO, deviceId: MAC, status } }).length}</>
    );
    expect(html(<Count status="idle" />)).toBe("1");
    expect(html(<Count status="archived" />)).toBe("0");
    expect(renderToStaticMarkup(<Count status="idle" />)).toBe("0");
  });
});

describe("the sidebar's rows", () => {
  const rows = (v: TerminalsValue, collapsed = false) =>
    html(<ProjectTerminals name="Portal" where={{ teamProjectId: TEAM }} collapsed={collapsed} />, v);

  it("names each one with its state, links to it, and marks the open one", () => {
    path = `/work-zone/terminal/${id(10)}`;
    const out = rows(
      value({
        terminals: [
          terminal({ busy: true }),
          terminal({ id: id(11), name: "Old", state: "exited", exitCode: 2 }),
        ],
      }),
    );
    expect(out).toContain('aria-label="Terminals in Portal"');
    expect(out).toContain('aria-label="Terminal 1, terminal, Running"');
    expect(out).toContain('aria-label="Old, terminal, Exited 2"');
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toContain('aria-label="Terminal actions for Old"');
  });
  it("draws nothing without terminals, and only the open one under a folded project", () => {
    expect(rows(value())).toBe("");
    const v = value({ terminals: [terminal(), terminal({ id: id(11), name: "Second" })] });
    expect(rows(v, true)).toBe("");
    path = `/work-zone/terminal/${id(11)}`;
    expect(rows(v, true)).toContain("Second");
    expect(rows(v, true)).not.toContain("Terminal 1");
  });
  it("says Offline while the computer is", () => {
    expect(rows(value({ terminals: [terminal()], devices: [device("offline")] }))).toContain("Offline");
  });
  it("keeps one whose project is not on screen in a group of its own", () => {
    const v = value({ terminals: [terminal()] });
    expect(html(<OtherTerminals teams={[]} repos={[]} />, v)).toContain("Terminal 1");
    expect(html(<OtherTerminals teams={[TEAM]} repos={[]} />, v)).toBe("");
    expect(html(<OtherTerminals teams={[]} repos={[REPO]} />, v)).toBe("");
  });
  it("draws a name as text, whatever is in it", () => {
    const out = rows(value({ terminals: [terminal({ name: "<img src=x onerror=1>" })] }));
    expect(out).not.toContain("<img");
  });
});

describe("words and sizes", () => {
  it("says one word for each state", () => {
    const t = (over: Partial<WorkTerminal>, offline = false) => terminalStateText(terminal(over), offline);
    expect(t({})).toBe("Ready");
    expect(t({ busy: true })).toBe("Running");
    expect(t({ state: "starting" })).toBe("Opening");
    expect(t({ state: "exited", exitCode: 0 })).toBe("Exited");
    expect(t({ state: "exited", exitCode: 130 })).toBe("Exited 130");
    expect(t({ busy: true }, true)).toBe("Offline");
  });
  it("keeps the page's address and its size within what the server takes", () => {
    expect(openTerminalOf(besideHref(id(1), [id(2)]).split("?")[0] ?? "")).toBe(id(1));
    expect(openTerminalOf("/work-zone/projects")).toBeNull();
    expect(clampSize(Number.NaN, 0)).toEqual({ cols: 80, rows: 24 });
    expect(clampSize(1e6, 1e6).cols).toBeLessThan(1e4);
  });
  it("quotes output in a fence none of its lines can close, after what was written", () => {
    expect(quoteOutput("", "ok   \n")).toBe("```\nok\n```\n");
    expect(quoteOutput("Look:\n", "a\n```\nb")).toBe("Look:\n\n````\na\n```\nb\n````\n");
  });
  it("knows when a session works in the same folder, and only then", () => {
    const s = (over: object) => ({
      id: id(20),
      title: "Fix login",
      projectId: REPO,
      status: "running" as const,
      worktree: false,
      ...over,
    });
    expect(worksInFolder(terminal(), [s({})])).toBe(true);
    expect(worksInFolder(terminal(), [s({ status: "idle" })])).toBe(false);
    expect(worksInFolder(terminal(), [s({ worktree: true })])).toBe(false);
    expect(worksInFolder(terminal({ sessionId: id(20) }), [s({ worktree: true })])).toBe(true);
    expect(
      worksInFolder(terminal({ sessionId: id(20) }), [
        s({ worktree: true, status: "idle" }),
        s({ id: id(21) }),
      ]),
    ).toBe(false);
    expect(sessionsNear(terminal({ sessionId: id(20) }), [s({}), s({ id: id(21) })])).toHaveLength(1);
    expect(sessionsNear(terminal(), [s({ status: "archived" }), s({ id: id(21) })])).toHaveLength(1);
  });
});

describe("what a program writes and a person pastes", () => {
  it("opens http and https only", () => {
    expect(safeLink("https://example.test/a")).toBe("https://example.test/a");
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/hosts",
      "data:text/html,x",
      "ocw-app://workspace",
      "x",
    ])
      expect(safeLink(bad)).toBeNull();
  });
  it("pastes text without the escapes that could end the paste and run the rest", () => {
    expect(cleanPaste("a\x1b[201~\nb\t\x03\u009b")).toBe("a[201~\nb\t");
  });
  it("sends Ctrl with a letter as a keyboard does", () => {
    expect(withCtrl("c")).toBe("\x03");
    expect(withCtrl("[")).toBe("\x1b");
    expect(withCtrl("1")).toBe("1");
    expect(withCtrl("ls")).toBe("ls");
  });
  it("names every key of a phone's row, and says when Ctrl waits", () => {
    const out = renderToStaticMarkup(
      <KeyRow ctrl onKey={vi.fn()} onArrow={vi.fn()} onCtrl={vi.fn()} onPaste={vi.fn()} />,
    );
    for (const name of ["Escape", "Tab", "Control", "Left", "Up", "Down", "Right", "Paste"])
      expect(out).toContain(`aria-label="${name}"`);
    expect(out.match(/aria-pressed="true"/g)).toHaveLength(1);
  });
});

describe("the window's connection", () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    binaryType = "";
    readyState = 0;
    sent: unknown[] = [];
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(readonly url: string) {
      FakeSocket.all.push(this);
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
    close() {}
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    end(code: number) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  const last = () => FakeSocket.all.at(-1) as FakeSocket;
  async function connect() {
    const status: TerminalConnection[] = [];
    const onRefused = vi.fn();
    const socket = connectTerminal(
      id(10),
      {
        size: () => ({ cols: 90, rows: 30 }),
        onState: vi.fn(),
        onOutput: vi.fn(),
        onStatus: (s) => status.push(s),
        onRefused,
      },
      {
        WebSocketCtor: FakeSocket as never,
        url: "ws://x",
        getToken: async () => "t",
        backoffBaseMs: 10,
        silenceMs: 1_000,
        random: () => 1,
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    return { socket, status, onRefused };
  }
  beforeEach(() => {
    FakeSocket.all = [];
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", new EventTarget());
    return () => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    };
  });

  it("says its size first, on every connection, and comes back by itself", async () => {
    const { socket, status } = await connect();
    last().open();
    expect(last().sent).toEqual([{ type: "resize", cols: 90, rows: 30 }]);
    last().end(1006);
    await vi.advanceTimersByTimeAsync(20);
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    expect(last().sent).toEqual([{ type: "resize", cols: 90, rows: 30 }]);
    expect(status).toEqual(["connecting", "open", "reconnecting", "open"]);
    socket.close();
  });
  it("stops for good when the server ends it or takes the right away", async () => {
    for (const code of [1000, 4403]) {
      const { status } = await connect();
      last().open();
      last().end(code);
      const count = FakeSocket.all.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(FakeSocket.all).toHaveLength(count);
      expect(status.at(-1)).toBe("ended");
    }
  });
  it("gives up a connection that has gone silent", async () => {
    const { socket, status } = await connect();
    last().open();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(status).toContain("reconnecting");
    socket.close();
  });
  it("sends nothing typed while it is away, and cuts a long paste into messages", async () => {
    const { socket, onRefused } = await connect();
    socket.type("rm -rf x\n");
    last().end(1006);
    expect(onRefused).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20);
    last().open();
    expect(JSON.stringify(last().sent)).not.toContain("rm -rf");
    socket.type("x".repeat(20_000));
    expect(last().sent.length).toBe(4);
    socket.close();
    const n = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.all).toHaveLength(n);
  });
});
