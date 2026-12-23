import { fileURLToPath } from "node:url";

// A process fixture for the Files and HR reader, with the same permission model and stdin as the real scripts.
const mode = process.argv.at(-1);
if (mode === "wait") setInterval(() => {}, 5000);
else if (mode === "yaml") {
  const { parse } = await import(process.argv[2]);
  const guard = process.permission.has(
    "fs.read",
    fileURLToPath(new URL("./workbook-guard.mjs", import.meta.url)),
  );
  process.stdout.write(JSON.stringify({ ...parse("value: 42"), guard }));
} else if (mode === "invalid") process.stdout.write("{}");
else if (mode === "over") process.stdout.write("x".repeat(1024));
else {
  let denied = false;
  try {
    Function("return 1")();
  } catch {
    denied = true;
  }
  process.stdout.write(
    JSON.stringify({
      denied,
      env: Object.keys(process.env).filter((key) => key !== "__CF_USER_TEXT_ENCODING"),
    }),
  );
}
