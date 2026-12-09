// 07.22-13 (D-06, D-18, Pitfalls 3, 4 and 6): the device copies a public repository from an allowed Git site into a
// team folder. Proven end to end against a local smart-HTTP Git server (`git http-backend` behind a Node HTTPS server on
// 127.0.0.1, self-signed certificate made at test time); the host name `git.test` reaches it only through the injected
// `lookup`, and the loopback address is admitted only by the injected `addressPolicy`. Nothing here reaches the
// internet, and nothing touches the machine's real git configuration.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectCreatePayload } from "@ocw/contracts";
import type { EgressDecision } from "@ocw/egress-policy";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "./config.js";
import { type CloneDeps, cloneIntoTemp } from "./project-clone.js";
import { createProjectFolder, ProjectCreateError } from "./project-create.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

/** Git outside the code under test (fixtures, assertions): no system or global config of this machine. */
function git(args: string[], cwd?: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "ocw-clonefx-home-"));
  try {
    return execFileSync("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: scratch,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
    })
      .toString()
      .trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A bare repository `<projects>/<path>` with the given commits (each a list of files). */
function bareRepo(projects: string, path: string, commits: Array<Record<string, string | Buffer>>): void {
  const work = tempDir("ocw-clonefx-work-");
  git(["init", "-q", "-b", "main", work]);
  commits.forEach((files, i) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(work, name), content);
    git(["-C", work, "add", "-A"]);
    git(["-C", work, "commit", "-q", "-m", `commit ${i + 1}`]);
  });
  git(["clone", "-q", "--bare", work, join(projects, path)]);
}

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
}

interface GitServer {
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/**
 * A smart-HTTP Git server over HTTPS: `/private/*` answers 401 with a Basic challenge, `/moved/*` a 302 to other.test,
 * `/stall/*` headers then nothing, `/acme/big.git` is served slowly (so the size watchdog sees the pack grow), the rest
 * through `git http-backend`. Every request's `Authorization` header is recorded.
 */
async function startGitServer(projects: string, cert: { key: string; cert: string }): Promise<GitServer> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const children = new Set<ChildProcess>();
  const server: Server = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    const url = new URL(req.url ?? "/", "https://git.test");
    requests.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization });
    if (url.pathname.startsWith("/private/")) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"', "Content-Type": "text/plain" });
      res.end("authentication required\n");
      return;
    }
    if (url.pathname.startsWith("/moved/")) {
      res.writeHead(302, { Location: "https://other.test/acme/site.git/info/refs?service=git-upload-pack" });
      res.end();
      return;
    }
    if (url.pathname.startsWith("/stall/")) {
      res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
      res.flushHeaders();
      return; // never ends: the client's deadline has to stop it
    }
    const slow = url.pathname.startsWith("/acme/big.git/git-upload-pack");
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: projects,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: projects,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    children.add(child);
    child.on("close", () => children.delete(child));
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let headersDone = false;
    const queue: Buffer[] = [];
    let pumping = false;
    let ended = false;
    const pump = () => {
      if (pumping) return;
      pumping = true;
      const step = () => {
        const chunk = queue.shift();
        if (!chunk) {
          pumping = false;
          if (ended) res.end();
          return;
        }
        res.write(chunk);
        setTimeout(step, 40);
      };
      step();
    };
    const write = (chunk: Buffer) => {
      if (!slow) return void res.write(chunk);
      for (let i = 0; i < chunk.length; i += 8 * 1024) queue.push(chunk.subarray(i, i + 8 * 1024));
      pump();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (headersDone) return write(chunk);
      head = Buffer.concat([head, chunk]);
      const crlf = head.indexOf("\r\n\r\n");
      const lf = head.indexOf("\n\n");
      const end = crlf >= 0 ? crlf : lf;
      if (end < 0) return;
      const sep = crlf >= 0 ? 4 : 2;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString("latin1").split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        const name = line.slice(0, i).trim();
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      headersDone = true;
      const rest = head.subarray(end + sep);
      if (rest.length > 0) write(rest);
    });
    child.stdout.on("end", () => {
      ended = true;
      if (!slow || (!pumping && queue.length === 0)) res.end();
    });
    res.on("close", () => child.kill("SIGKILL"));
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of children) c.kill("SIGKILL");
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

let projects: string;
let caFile: string;
let server: GitServer;
let base: string;

beforeAll(async () => {
  const pki = tempDir("ocw-clonefx-pki-");
  caFile = join(pki, "cert.pem");
  const keyFile = join(pki, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      caFile,
      "-days",
      "1",
      "-subj",
      "/CN=git.test",
      "-addext",
      "subjectAltName=DNS:git.test",
    ],
    { stdio: "ignore" },
  );
  projects = tempDir("ocw-clonefx-repos-");
  mkdirSync(join(projects, "acme"));
  bareRepo(projects, "acme/site.git", [{ "README.md": "# Site\n" }, { "index.html": "<h1>Site</h1>\n" }]);
  server = await startGitServer(projects, {
    key: readFileSync(keyFile, "utf8"),
    cert: readFileSync(caFile, "utf8"),
  });
  base = `https://git.test:${server.port}`;
}, 60_000);

afterAll(async () => {
  await server?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

beforeEach(() => {
  server.requests.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** `git.test` → 127.0.0.1; every other name is unknown (no real DNS in tests). Records each name asked. */
const asked: string[] = [];
const testLookup: NonNullable<CloneDeps["lookup"]> = async (host) => {
  asked.push(host);
  if (host === "git.test") return [{ address: "127.0.0.1", family: 4 }];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
};

/** Test-only: the local server's non-default port and its loopback address are admitted, nothing else. */
function testPolicy(): NonNullable<CloneDeps["addressPolicy"]> {
  return {
    privateHosts: [`git.test:${server.port}`],
    decide: ({ address }): EgressDecision =>
      address === "127.0.0.1" ? { allowed: true } : { allowed: false, reason: "refused_address" },
  };
}

function testDeps(over: Partial<CloneDeps> = {}): CloneDeps {
  return {
    lookup: testLookup,
    addressPolicy: testPolicy(),
    extraGitConfig: [["http.sslCAInfo", caFile]],
    ...over,
  };
}

const MARKETING = randomUUID();

function clonePayload(path: string, over: Partial<ProjectCreatePayload> = {}): ProjectCreatePayload {
  return {
    unitId: MARKETING,
    teamName: "Marketing",
    name: "Site",
    slug: "site",
    source: { kind: "clone", url: `${base}${path}`, allowedHosts: ["git.test"] },
    deadlineMs: 60_000,
    ...over,
  };
}

async function freshRegistry(): Promise<ProjectRegistry> {
  const registry = new ProjectRegistry(tempDir("ocw-clonehome-"));
  await registry.load();
  return registry;
}

const codeOf = (err: unknown) => (err instanceof ProjectCreateError ? err.code : String(err));

describe("TRACER: a public repository from an allowed site lands in the team folder (D-06, D-18)", () => {
  it("clones depth 1 into <root>/<team>/site, registers it with its creation id, no credentials announced", async () => {
    const root = tempDir("ocw-cloneroot-");
    const registry = await freshRegistry();
    const creationId = randomUUID();
    const result = await createProjectFolder({
      realRoot: root,
      registry,
      payload: clonePayload("/acme/site.git"),
      creationId,
      clone: testDeps(),
    });
    expect(result.folder).toBe("marketing/site");
    expect(result.suffixed).toBe(false);
    const folder = join(root, "marketing", "site");
    expect(existsSync(join(folder, "index.html"))).toBe(true);
    expect(git(["-C", folder, "rev-list", "--count", "HEAD"])).toBe("1");
    expect(git(["-C", folder, "log", "-1", "--format=%s"])).toBe("commit 2");
    expect(registry.findByCreationId(creationId)).toMatchObject({ path: folder, unitId: MARKETING });
    expect(result.announcement.git).toBe(true);
    expect(result.announcement.gitRemote ?? "").not.toMatch(/@/);
    expect(readdirSync(join(root, "marketing"))).toEqual(["site"]);
    // The server saw only anonymous requests.
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((r) => r.authorization === undefined)).toBe(true);
  });

  it("refuses the same host when it resolves to loopback under the production policy, before git runs", async () => {
    asked.length = 0;
    const tmp = tempDir("ocw-clonetmp-");
    const err = await cloneIntoTemp(
      {
        url: "https://git.test/acme/site.git",
        allowedHosts: ["git.test"],
        tmpDir: tmp,
        deadlineMs: 20_000,
        maxBytes: 1024 ** 2,
      },
      { lookup: testLookup, extraGitConfig: [["http.sslCAInfo", caFile]] },
    ).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("clone_refused");
    expect(asked).toEqual(["git.test"]);
    expect(server.requests).toEqual([]);
    expect(existsSync(tmp)).toBe(false);
  });

  it("refuses a host off the allowed list, a non-default port and a bad URL without resolving anything", async () => {
    asked.length = 0;
    const cases: Array<[string, readonly string[]]> = [
      ["https://other.test/acme/site.git", ["git.test"]],
      [`${base}/acme/site.git`, ["git.test"]], // port without the test policy
      ["https://user:pw@git.test/acme/site.git", ["git.test"]],
      ["http://git.test/acme/site.git", ["git.test"]],
      ["https://localhost/acme/site.git", ["localhost"]],
    ];
    for (const [url, allowedHosts] of cases) {
      const tmp = tempDir("ocw-clonetmp-");
      const err = await cloneIntoTemp(
        { url, allowedHosts, tmpDir: tmp, deadlineMs: 20_000, maxBytes: 1024 ** 2 },
        { lookup: testLookup },
      ).catch((e: unknown) => e);
      expect(codeOf(err), url).toBe("clone_refused");
    }
    expect(asked).toEqual([]);
    expect(server.requests).toEqual([]);
  });

  it("refuses when any DNS answer is refused, even if another one is allowed (rebinding defence)", async () => {
    const tmp = tempDir("ocw-clonetmp-");
    const err = await cloneIntoTemp(
      {
        url: `${base}/acme/site.git`,
        allowedHosts: ["git.test"],
        tmpDir: tmp,
        deadlineMs: 20_000,
        maxBytes: 1024 ** 2,
      },
      testDeps({
        lookup: async () => [
          { address: "127.0.0.1", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      }),
    ).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("clone_refused");
    expect(server.requests).toEqual([]);
  });
});
