// A one-shot delivery delay for this test's paired, loopback-only service.
// It never creates a command or an acknowledgment. Keep an entire frame on
// its original connection, and forget it on disconnect. Never log the bytes.
type Hold = "stage" | "start" | "stop";
type Loss = "staged" | "returned" | "renewal";
type Deliver = (id: number, data: Buffer) => void;

export class FolderTiming {
  private delay?: Hold;
  private lose?: Loss;
  private pending?: { id: number; bytes: Buffer };
  private drop = new Set<number>();
  private waitBeforeStage = false;
  private deliverStage?: () => void;
  private upload?: number;
  private fragments: Buffer[] = [];
  holdStagedUpload() {
    this.waitBeforeStage = true;
  }
  get stagedUpload() {
    return !!this.deliverStage;
  }
  continueStagedUpload() {
    const send = this.deliverStage;
    if (!send) throw Error("No delayed staged receipt");
    this.deliverStage = undefined;
    this.upload = undefined;
    send();
  }

  private upgraded = new Set<number>();
  private buffers = new Map<number, Buffer>();
  dropped = false;
  get waiting() {
    return !!this.pending;
  }
  constructor(private readonly deliver: Deliver) {}
  holdNext(command: Hold) {
    if (this.delay || this.pending) throw Error("A folder command is already delayed");
    this.delay = command;
  }
  resume() {
    const held = this.pending;
    if (!held) throw Error("No folder command was delayed");
    this.pending = undefined;
    this.deliver(held.id, held.bytes);
  }
  loseNext(response: Loss) {
    this.lose = response;
    this.dropped = false;
  }
  sending(id: number, bytes: Buffer, write: (b: Buffer) => void) {
    if (this.upload === id) {
      if (this.fragments.length >= 8) throw Error("Unexpected staged fixture payload");
      this.fragments.push(bytes);
      return;
    }
    if ((!this.lose && !this.waitBeforeStage) || this.upgraded.has(id)) return write(bytes);
    const line = bytes.subarray(0, 130).toString("ascii").split("\r", 1)[0]!;
    if (
      this.waitBeforeStage &&
      /^POST \/api\/v1\/runtime\/local-folders\/stages\/[0-9a-f-]{36}\/staged HTTP\//.test(line)
    ) {
      this.waitBeforeStage = false;
      this.upload = id;
      this.fragments = [bytes];
      this.deliverStage = () => {
        for (const b of this.fragments) write(b);
        this.fragments = [];
      };
      return;
    }
    const match =
      this.lose === "renewal"
        ? /^POST \/api\/v1\/runtime\/local-folders\/execution\/[0-9a-f-]{36}\/renew HTTP\//
        : this.lose === "staged"
          ? /^POST \/api\/v1\/runtime\/local-folders\/stages\/[0-9a-f-]{36}\/staged HTTP\//
          : /^POST \/api\/v1\/runtime\/local-folders\/handoffs\/[0-9a-f-]{36}\/complete HTTP\//;
    if (this.lose && match.test(line)) {
      this.drop.add(id);
      this.lose = undefined;
    }
    write(bytes);
  }
  forget(id: number) {
    if (this.upload === id) {
      this.deliverStage = undefined;
      this.upload = undefined;
      this.fragments = [];
    }
    this.buffers.delete(id);
    this.upgraded.delete(id);
    this.drop.delete(id);
    if (this.pending?.id === id) this.pending = undefined;
  }
  receiving(id: number, bytes: Buffer) {
    if (this.drop.has(id)) {
      this.dropped = true;
      return;
    }
    if (!this.upgraded.has(id)) {
      if (!bytes.subarray(0, 12).toString("ascii").startsWith("HTTP/1.1 101")) return this.deliver(id, bytes);
      const header = bytes.indexOf("\r\n\r\n");
      if (header < 0) throw Error("Split fixture upgrade response");
      this.upgraded.add(id);
      this.deliver(id, bytes.subarray(0, header + 4));
      bytes = bytes.subarray(header + 4);
      if (!bytes.length) return;
    }
    if (!this.delay && !this.buffers.has(id)) return this.deliver(id, bytes);
    const previous = this.buffers.get(id);
    if (previous) bytes = Buffer.concat([previous, bytes]);
    this.buffers.delete(id);
    while (bytes.length >= 2) {
      const n = bytes[1]!;
      if (n >= 128) throw Error("Unexpected masked service delivery");
      const header = n < 126 ? 2 : n === 126 ? 4 : 10;
      if (bytes.length < header) break;
      const length =
        header === 2 ? n : header === 4 ? bytes.readUInt16BE(2) : Number(bytes.readBigUInt64BE(2));
      if (length > 2 * 1024 * 1024) throw Error("Unexpectedly large fixture delivery");
      if (bytes.length < header + length) break;
      const wire = bytes.subarray(0, header + length);
      const expected =
        this.delay === "start"
          ? wire.includes('"kind":"session.start"') &&
            (wire.includes('"folderExecution":') ||
              (wire.includes('"folderGeneration":') &&
                wire.includes('"folderDeadline":') &&
                wire.includes('"projectLocalId":"folder:')))
          : wire.includes('"kind":"folder.command"') && wire.includes('"action":"' + this.delay + '"');
      if (this.delay && wire[0] === 0x81 && expected) {
        this.pending = { id, bytes: Buffer.from(wire) };
        this.delay = undefined;
      } else this.deliver(id, wire);
      bytes = bytes.subarray(header + length);
    }
    if (bytes.length) this.buffers.set(id, Buffer.from(bytes));
  }
}

// Only the Electron main process makes this request to the test relay. The
// runtime has its own transport and must remain unreachable during the cut.
export function isFolderIdentityRequest(bytes: Buffer, deviceId: string) {
  const prefix = Buffer.from(
    "GET /api/v1/local-folders/desktop/" + encodeURIComponent(deviceId) + " HTTP/1.1\r\n",
  );
  return bytes.subarray(0, prefix.length).equals(prefix);
}
