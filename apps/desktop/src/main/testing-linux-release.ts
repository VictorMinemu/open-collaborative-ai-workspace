// Test-only protocol fixtures. Neither payload contains a runnable program.
import { gzipSync } from "node:zlib";
export function appImage(machine = 62) {
  const bytes = Buffer.alloc(512);
  bytes.write("\x7fELF\x02\x01\x01\x00AI\x02", 0, "latin1");
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32BE(32, 508);
  return bytes;
}
export function manual(architecture = "amd64", version = "1.2.3") {
  function member(name: string, data: Buffer) {
    const header = Buffer.from(
      name.padEnd(16) +
        "0".padEnd(12) +
        "0".padEnd(6) +
        "0".padEnd(6) +
        "100644".padEnd(8) +
        String(data.length).padEnd(10) +
        "\x60\n",
    );
    return Buffer.concat([header, data, Buffer.from(data.length % 2 ? "\n" : "")]);
  }
  const control = Buffer.from(`Package: ocw\nVersion: ${version}\nArchitecture: ${architecture}\n`);
  const tar = Buffer.alloc(2048);
  tar.write("./control");
  tar.write(control.length.toString(8).padStart(11, "0"), 124);
  tar.fill(32, 148, 156);
  tar[156] = 48;
  tar.write("ustar", 257);
  const checksum = tar
    .reduce((total, byte) => total + byte, 0)
    .toString(8)
    .padStart(6, "0");
  tar.write(`${checksum}\0 `, 148);
  control.copy(tar, 512);
  return Buffer.concat([
    Buffer.from("!<arch>\n"),
    member("debian-binary", Buffer.from("2.0\n")),
    member("control.tar.gz", gzipSync(tar)),
    member("data.tar.gz", gzipSync(Buffer.alloc(1024))),
  ]);
}
