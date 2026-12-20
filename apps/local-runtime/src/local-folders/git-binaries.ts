// Installation paths only. Never accept a PATH entry, an environment
// override, the name of a repository file or an argument from a client.
export const trustedGitBinaries: readonly string[] = [
  "/usr/bin/git",
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
];
