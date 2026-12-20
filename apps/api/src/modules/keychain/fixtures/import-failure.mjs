// A synthetic single-use process for the private transport tests. Consume and
// discard stdin, then choose a failure solely from a fixed test argument.
for await (const chunk of process.stdin) chunk.fill(0);
switch (process.argv[2]) {
  case "stalled":
    setInterval(() => {}, 1000);
    break;
  case "truncated":
    process.stdout.write("[{");
    break;
  case "overflow":
    process.stdout.write(" ".repeat(131073));
    break;
  case "invalid_utf8":
    process.stdout.write(Buffer.from([34, 255, 34]));
    break;
  case "shape":
    process.stdout.write(JSON.stringify([{ ordinal: 1, reason: "incomplete", note: "discarded" }]));
    break;
  default:
    process.stderr.write("ignored synthetic parser error");
    process.exitCode = 2;
}
