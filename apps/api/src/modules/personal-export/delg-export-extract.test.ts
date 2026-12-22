import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { prepareStoredZip, streamStoredZip } from "../../lib/zip-stream";

const verify = `
import hashlib,io,json,sys,zipfile,stat
raw=io.BytesIO(sys.stdin.buffer.read())
with zipfile.ZipFile(raw) as z:
    assert z.testzip() is None
    names=z.namelist()
    assert names==sorted(set(names))
    manifest=json.loads(z.read('manifest.json').decode('utf-8'))
    assert set(names)=={e['path'] for e in manifest}|{'manifest.json'}
    for f in z.infolist():
        assert stat.S_ISREG(f.external_attr >> 16)
        assert f.compress_type == zipfile.ZIP_STORED
        assert f.date_time==(1980,1,1,0,0,0)
    for e in manifest:
        b=z.read(e['path'])
        assert e['size']==len(b)
        assert e['sha256']==hashlib.sha256(b).hexdigest()
        if e['path'].endswith('.json'): json.loads(b)
        else: b.decode('utf-8')
    print(len(names))
`;
it("extracts every stored regular file with an independent standard library reader, including a manifest-only ZIP", async () => {
  const signal = AbortSignal.timeout(15000);
  for (const rows of [
    [],
    [
      ["memory/000001.md", "A project résumé."],
      ["files/000002.txt", "Thursday plans"],
      ["tasks/000003.json", '{"state":"stopped"}'],
      ["skills/000004/SKILL.md", "Markdown instructions"],
      ["skills/000004/examples/notes.md", "✓"],
    ],
  ]) {
    const entries = rows.map(([path, content]) => ({
      path: path ?? "",
      size: Buffer.byteLength(content ?? ""),
      async *open() {
        yield Buffer.from(content ?? "");
      },
    }));
    const plan = await prepareStoredZip(entries, signal, (items) =>
      Buffer.from(JSON.stringify(items.map(({ path, size, sha256 }) => ({ path, size, sha256 })))),
    );
    const bytes = [];
    for await (const chunk of streamStoredZip(plan, signal)) bytes.push(chunk);
    const check = spawnSync("python3", ["-I", "-c", verify], {
      input: Buffer.concat(bytes),
      timeout: 15000,
      encoding: "utf8",
    });
    expect(check.status).toBe(0);
    expect(check.stdout.trim()).toBe(String(entries.length + 1));
  }
});
