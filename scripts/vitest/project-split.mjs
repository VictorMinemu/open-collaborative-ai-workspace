// Decides whether each split Vitest project (`unit`, `web`) should split into
// `<base>` (`isolate: false`) + `<base>-isolated` (`isolate: true`).
// (`integration` always runs as a single `isolate: true` project.)
//
// When a caller explicitly selects `--project <base>` (without `--project <base>-isolated` and
// without `OCW_VITEST_SPLIT=1`), keep every `<base>` file inside `<base>` with `isolate: true`
// so focused commands like `vitest run --project unit <files>` never silently skip isolated files.

const SPLIT_PROJECTS = ["unit", "web"];

/** Extracts all `--project` / `-p` values from a Vitest CLI argv list. */
export function parseRequestedProjects(argv = process.argv.slice(2)) {
  const requested = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--project" || arg === "-p") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        requested.push(next);
        i += 1;
      }
    } else if (arg.startsWith("--project=")) {
      requested.push(arg.slice("--project=".length));
    } else if (arg.startsWith("-p=")) {
      requested.push(arg.slice("-p=".length));
    }
  }
  return requested;
}

function matchesProjectPattern(pattern, projectName) {
  if (pattern === projectName) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(projectName);
}

/**
 * Returns `{ unit, web }` booleans: `true` means split `<base>` (`isolate: false`)
 * and `<base>-isolated` (`isolate: true`); `false` means keep all `<base>` files in `<base>`
 * with `isolate: true`.
 */
export function resolveProjectSplitMode(argv = process.argv.slice(2), env = process.env) {
  if (env.OCW_VITEST_SPLIT === "1") {
    return { unit: true, web: true };
  }
  const requested = parseRequestedProjects(argv);
  if (requested.length === 0) {
    return { unit: true, web: true };
  }
  const result = {};
  for (const base of SPLIT_PROJECTS) {
    const iso = `${base}-isolated`;
    const wantsBase = requested.some((p) => matchesProjectPattern(p, base));
    const wantsIso = requested.some((p) => matchesProjectPattern(p, iso));
    result[base] = !wantsBase || wantsIso;
  }
  return result;
}
