#!/usr/bin/env node
// Sets the release version in all four version files: Cargo.toml, Cargo.lock, vscode/package.json and
// vscode/package-lock.json. Changes nothing when the version is not plain X.Y.Z or a file lacks its version entry.
// Usage: node vscode/scripts/set-release-version.mjs <X.Y.Z> [repo-dir]   (defaults to the repository holding this script)
import { REPO_DIR, VERSION_FILE_PATHS, writeVersion } from "./version-files.mjs";

const [version, repoDir = REPO_DIR] = process.argv.slice(2);
if (version === undefined) {
  console.error("Usage: node vscode/scripts/set-release-version.mjs <X.Y.Z> [repo-dir]");
  process.exit(2);
}

writeVersion(repoDir, version);
console.error(`Set version ${version} in ${VERSION_FILE_PATHS.join(", ")}.`);
