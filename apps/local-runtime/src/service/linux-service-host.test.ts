// This exercises the actual CLI and socket pair with a synthetic OS boundary.
// No policy is installed. Positive native isolation still needs the qualification host.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  type LinuxDeviceCustody,
  type LinuxDeviceOperation,
  provisionLinuxDeviceStore,
} from "./linux-device-provider.js";
import { serveLinuxServicePeer } from "./linux-service-host.js";
import type { LinuxServiceBinding } from "./linux-service-ipc.js";

function installation(origin: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-custody-")));
  const home = join(root, "home");
  const stateDir = join(root, "private");
  for (const dir of [home, stateDir]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(
    join(home, "runtime.json"),
    JSON.stringify({
      serverUrl: origin,
      claude: { path: join(home, "no-claude") },
      codex: { path: join(home, "no-codex") },
    }),
    { mode: 0o600 },
  );
  const { uid, username: account } = userInfo();
  const binding: Omit<LinuxServiceBinding, "channelId"> = {
    context: {
      origin,
      uid,
      account,
      manager: "systemd-system",
      clientId: "ocw-runtime",
      reference: randomUUID(),
    },
    installationId: randomUUID(),
    generation: 1,
    closureSha256: "a".repeat(64),
  };
  const credential = randomBytes(32);
  const calls: LinuxDeviceOperation[] = [];
  let live = true;
  const custody: LinuxDeviceCustody = {
    ...binding,
    home,
    stateDir,
    credential: () => Buffer.from(credential),
    exclusive: (fn) => fn(),
    check: (op) => {
      calls.push(op);
      return live;
    },
  };
  provisionLinuxDeviceStore(custody);
  calls.length = 0;
  return {
    home,
    binding,
    custody,
    calls,
    live: () => live,
    withdraw() {
      live = false;
    },
    clean() {
      credential.fill(0);
      rmSync(root, { recursive: true, force: true });
    },
    publicOnly: (text: string) =>
      ![
        credential.toString("hex"),
        credential.toString("base64url"),
        stateDir,
        binding.context.reference,
        "PRIVATE KEY",
      ].some((part) => text.includes(part)),
  };
}

type Fixture = ReturnType<typeof installation>;
const hostModule = new URL("./linux-service-host.ts", import.meta.url).href;
const cli = new URL("../cli.ts", import.meta.url).href;

async function issued(f: Fixture, args: string[], useChannel = true, body = `await import("${cli}");`) {
  // No production bootstrap is selected by these test modules. Only this process
  // has the synthetic supervisor socket, and no credential travels with argv.
  const source = `
    import { registerLinuxServiceClient } from "${hostModule}";
    ${useChannel ? `registerLinuxServiceClient(${JSON.stringify(f.binding)}, process.env.OCW_HOME, () => true);` : ""}
    ${body}
  `;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source, "ocw-runtime", ...args],
    {
      cwd: join(import.meta.dirname, "../.."),
      env: {
        HOME: f.home,
        OCW_HOME: f.home,
        PATH: "/usr/bin:/bin",
        VITEST: "true",
        OCW_RUNTIME_UPDATES: "off",
        OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9",
      },
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      timeout: 15000,
    },
  );
  const pipe = child.stdio[3] as Socket;
  let out = "";
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (data: Buffer) => {
      out += data.toString();
    });
  const end = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const stop = serveLinuxServicePeer(pipe, f.binding, f.custody, () => f.live());
  try {
    const code = await end;
    expect(f.publicOnly(out)).toBe(true);
    return { code, out };
  } finally {
    stop();
  }
}

it("reaches owner review through the issued setup CLI only and keeps the doctor independent of the private store", async () => {
  let offers = 0;
  let legacyOffers = 0;
  const api = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    // ADR-0078 transition mode: v0.6.8's JSON pairing. ADR-0110: an ordinary CLI now signs with an account-file key.
    if (
      req.method === "POST" &&
      req.url === "/api/v1/devices/pairings" &&
      req.headers["content-type"] === "application/json"
    ) {
      legacyOffers++;
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { code: "invalid_request", message: "refused" } }));
    } else if (req.method === "POST" && req.url === "/api/v1/devices/pairings") {
      offers++;
      res.end(
        JSON.stringify({
          device_code: randomBytes(32).toString("base64url"),
          user_code: "ABCD-EFGH",
          verification_uri: "https://workspace.example/settings/devices?add=server",
          verification_uri_complete: "https://workspace.example/settings/devices?pair=ABCD-EFGH",
          expires_in: 600,
          interval: 1,
        }),
      );
    } else if (req.url === "/health") res.end(JSON.stringify({ status: "ok" }));
    else {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "access_denied" }));
    }
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  const addr = api.address();
  if (!addr || typeof addr === "string") throw Error();
  const origin = `http://127.0.0.1:${addr.port}`;
  const f = installation(origin);
  try {
    const setup = ["setup", "--server", origin, "--name", "fixture", "--yes", "--service", "none"];
    // ADR-0110: outside the issued channel the CLI keeps its key in the account's own file, never in the
    // supervisor's private store, and never falls back to a token.
    expect((await issued(f, setup, false)).code).not.toBe(0);
    expect(offers).toBe(1);
    expect(legacyOffers).toBe(0);
    expect(f.calls).toHaveLength(0);
    const review = await issued(f, setup);
    expect(offers).toBe(2);
    // The issued (protected) CLI uses the supervisor's store and never falls back to a token.
    expect(legacyOffers).toBe(0);
    expect(review.out.includes("ABCD-EFGH")).toBe(true);
    expect(review.code).toBe(1);
    expect(f.calls).toContain("create");
    expect(f.calls).not.toContain("signEnrollment");
    const result = await issued(f, ["doctor", "--json"]);
    expect(result.code).toBe(1);
    expect(result.out.includes('"checks"')).toBe(true);
    expect(offers).toBe(2);
  } finally {
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    f.clean();
  }
}, 40000);

it("keeps an ordinary CLI ordinary even with a live fd and plausible profile arguments", async () => {
  const f = installation("https://workspace.example");
  try {
    const check = await issued(
      f,
      ["version"],
      false,
      `
      import { startLinuxServiceHost,currentLinuxService } from "${hostModule}";
      let checks=0;
      const args=["setup","--server","https://workspace.example","--service","system","--user-name",${JSON.stringify(f.binding.context.account)},"--yes"];
      process.env.OCW_PROTECTED_SERVICE="1";
      process.env.SYSTEMD_EXEC_PID=String(process.pid);
      const handled=await startLinuxServiceHost(args,async()=>{checks++});
      if(handled || currentLinuxService(process.env.OCW_HOME) || checks) process.exit(9);
      await import("${cli}");
    `,
    );
    expect(check.code).toBe(0);
    expect(check.out.trim().split("\n")).toHaveLength(1);
    expect(f.calls).toEqual([]);
  } finally {
    f.clean();
  }
}, 20000);

// Both issuers run the public provider interfaces. Only the socket and
// synthetic policy live in this worker. No software flag enables a host.
const clientProgram = `
  import {resolvePairingAuthority} from "./src/pair.ts";
  import {serviceDeviceKeys} from "./src/device-key-store.ts";
  const home=process.env.OCW_HOME;
  const {context,provider}=await resolvePairingAuthority({
    home,origin:"https://workspace.example",reference:process.argv[2],
  });
  const keys=serviceDeviceKeys(context,provider);
`;

it("recovers an approved candidate and carries both rotation roles over a single process channel", async () => {
  const f = installation("https://workspace.example");
  try {
    const child = await issued(
      f,
      [f.binding.context.reference],
      true,
      clientProgram +
        `
      import {pairByDeviceCode,rotateDeviceKey} from "./src/pair.ts";
      import {rotationPeer} from "./src/testing-key-rotation.ts";
      import {randomUUID} from "node:crypto";
      const pending=await keys.prepare();
      const approval={organizationId:randomUUID(), ownerUserId:randomUUID(), approvalId:randomUUID(), deviceId:randomUUID(), generation:1,clientId:context.clientId,fingerprint:pending.fingerprint};
      await keys.remember(approval);
      const server=rotationPeer(context.origin,approval);
      const opts={home, serverUrl:context.origin,name:"fixture",authority:{context,provider}, sleep:async()=>{},out:()=>{},fetchFn:server.fetchFn};
      const result=await pairByDeviceCode(opts);
      if(result.deviceId!==approval.deviceId)process.exit(2);
      await rotateDeviceKey(opts);
      if((await keys.active()).recovery.generation!==2)process.exit(3);
      process.stdout.write("rotated");
    `,
    );
    expect(child.code).toBe(0);
    expect(child.out).toBe("rotated");
    expect(f.calls).toContain("signRecovery");
    expect(f.calls).toContain("signRotation");
    expect(f.calls).not.toContain("replaceControl");
  } finally {
    f.clean();
  }
}, 20000);

it("checks independent management generations through the owner's live lease", async () => {
  const f = installation("https://workspace.example");
  try {
    const child = await issued(
      f,
      [],
      true,
      `
      import {reserveInstallation} from "./src/singleton.ts";
      import {provisionServiceControl,rotateServiceControl,serviceControlAuthority} from "./src/control-secret.ts";
      const home=process.env.OCW_HOME;
      const lease=await reserveInstallation(home);
      try{
        const first=await provisionServiceControl(lease);
        const client=await serviceControlAuthority(home);
        if(first.control()?.generation!==1||first.control()?.token!==client.control()?.token)process.exitCode=2;
        const second=await rotateServiceControl(lease);
        if(second.control()?.generation!==2||client.control()!==null||first.control()!==null)process.exitCode=3;
      }finally{await lease.close();}
      process.stdout.write("retired");
    `,
    );
    expect(child.code).toBe(0);
    expect(child.out).toBe("retired");
    expect(f.calls).toContain("replaceControl");
    expect(f.calls).not.toContain("create");
  } finally {
    f.clean();
  }
}, 20000);

it("retires a connected peer when the supervisor withdraws authority", async () => {
  const f = installation("https://workspace.example");
  try {
    const check = f.custody.check;
    let triggered = false;
    const gated = {
      ...f,
      custody: {
        ...f.custody,
        check(op: LinuxDeviceOperation) {
          if (op === "create") {
            f.withdraw();
            triggered = true;
          }
          return check(op);
        },
      },
    };
    const child = await issued(
      gated,
      [f.binding.context.reference],
      true,
      clientProgram +
        `
      let refused=0;
      for(const run of [()=>keys.prepare(),()=>provider.read(context)]) {
        try{await run()}catch{refused++}
      }
      if(refused!==2)process.exit(4);
      process.stdout.write("closed");
    `,
    );
    expect(triggered).toBe(true);
    expect(child.code).toBe(0);
    expect(child.out).toBe("closed");
    expect(f.calls).not.toContain("replace");
  } finally {
    f.clean();
  }
}, 20000);

// This is a software boundary test. The SELinux domain transition, file
// isolation and service-manager denial also require a qualified Linux guest.
it.skipIf(process.platform === "win32")(
  "gives the same-UID coding process no channel, credential, signing handle or management authority",
  async () => {
    const f = installation("https://workspace.example");
    try {
      const coding = `
      import {fstatSync} from "node:fs";
      import {resolvePairingAuthority} from "${new URL("../pair.ts", import.meta.url).href}";
      import {serviceDeviceKeys} from "${new URL("../device-key-store.ts", import.meta.url).href}";
      import {serviceControlAuthority} from "${new URL("../control-secret.ts", import.meta.url).href}";
      const home=process.env.HOME;
      const context=JSON.parse(process.argv[1]);
      // Core Foundation adds the text encoding when the Node loader starts on macOS.
      const allowed=new Set(["HOME","PATH"]);
      if(process.platform==="darwin" && /^0x[0-9A-Fa-f]+:0x[0-9A-Fa-f]+:0x[0-9A-Fa-f]+$/.test(process.env.__CF_USER_TEXT_ENCODING))allowed.add("__CF_USER_TEXT_ENCODING");
      if(process.getuid()!==context.uid||Object.keys(process.env).some(k=>!allowed.has(k)))process.exit(10);
      try{if(fstatSync(3).isSocket())process.exit(11);}catch(err){if(err.code!=="EBADF")process.exit(12);}
      const authority=await resolvePairingAuthority({home,origin:context.origin,reference:context.reference});
      if(authority)process.exit(13);
      const keys=serviceDeviceKeys(context,authority?.provider);
      const refused=async (check,reason)=>{try{await check()}catch(err){return err.message===reason}return false};
      if(!await refused(()=>keys.pending(),"Protected device key unavailable"))process.exit(14);
      if(!await refused(()=>keys.serviceCredential(),"Protected device key unavailable"))process.exit(15);
      if(!await refused(()=>serviceControlAuthority(home),"Protected runtime control unavailable"))process.exit(16);
      process.stdout.write("read denied, signing denied, management denied");
    `;
      const child = await issued(
        f,
        [f.binding.context.reference],
        true,
        clientProgram +
          `
      import {reserveCheckout} from "./src/checkout.ts";
      import {mkdirSync} from "node:fs";
      import {join} from "node:path";
      import {once} from "node:events";
      const cwd=join(home,"project");
      mkdirSync(cwd);
      const candidate=await keys.prepare();
      const lease=await reserveCheckout(cwd);
      try{
        await lease.arm(()=>process.exitCode=6,{sessionId:"trial",instance:Symbol(),current:()=>true,validate:async()=>{}});
        const child=lease.spawn({command:process.execPath,args:["--import",import.meta.resolve("tsx"),"--input-type=module","-e",${JSON.stringify(coding)},JSON.stringify(context)],cwd,env:{HOME:home,PATH:"/usr/bin:/bin"}});
        let out="";
        child.stdout.on("data",b=>out+=b.toString());
        child.stderr.on("data",()=>process.exitCode=8);
        child.stdin.end();
        const [status]=await once(child,"close");
        if(status!==0)process.exitCode=status??9;
        if((await keys.pending()).signer.fingerprint!==candidate.fingerprint)process.exitCode=7;
        if(out==="read denied, signing denied, management denied") process.stdout.write("isolated");
      }finally{await lease.release();}
    `,
      );
      expect(child.code).toBe(0);
      expect(child.out).toBe("isolated");
      expect(f.calls).toContain("create");
      expect(f.calls).not.toContain("readControl");
      expect(f.calls).not.toContain("signExchange");
    } finally {
      f.clean();
    }
  },
  25000,
);
