// Build-time flags of the main process (07.13.1, D-02). scripts/build.mjs replaces `__OCW_RELEASE_BUILD__` through
// esbuild's `define`: `true` only when `OCW_RELEASE_BUILD=1`, which only the release workflow sets, and only for a
// tag's build. A local `pnpm package`, a pull request build, a fork's build and the tests see `false`, so such a build
// never replaces itself with an upstream release.
//
// `__OCW_UNSIGNED_RELEASE_BUILD__` (ADR-0105): `true` only when `OCW_UNSIGNED_RELEASE_BUILD=1` and not a protected
// release build, which only release-unsigned.yml sets. Such a build updates from later unsigned GitHub releases the
// way v0.6.8 did; the protected flag always wins.

declare const __OCW_RELEASE_BUILD__: boolean | undefined;
declare const __OCW_UNSIGNED_RELEASE_BUILD__: boolean | undefined;

// `typeof` on an undeclared global never throws, so an undefined flag (vitest, tsx) is simply false.
export const RELEASE_BUILD: boolean = typeof __OCW_RELEASE_BUILD__ === "boolean" && __OCW_RELEASE_BUILD__;
export const UNSIGNED_RELEASE_BUILD: boolean =
  !RELEASE_BUILD && typeof __OCW_UNSIGNED_RELEASE_BUILD__ === "boolean" && __OCW_UNSIGNED_RELEASE_BUILD__;
