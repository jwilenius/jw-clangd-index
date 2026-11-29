// Reads and writes the version held by the four version files: Cargo.toml and Cargo.lock for the CLI crate,
// vscode/package.json and vscode/package-lock.json for the VS Code extension. Releases set all four to one X.Y.Z.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository holding this script; the default for the release scripts' repo-dir argument. */
export const REPO_DIR = fileURLToPath(new URL("../..", import.meta.url));
export const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const CRATE_NAME = "jw-clangd-index";
const SECTION_HEADER = /^\s*\[/;
const PACKAGE_SECTION_HEADER = /^\s*\[package\]\s*(#.*)?$/;
const LOCK_PACKAGE_HEADER = "[[package]]";
const LOCK_CRATE_NAME = `name = "${CRATE_NAME}"`;
const VERSION_ENTRY = /^(?<key>version\s*=\s*)"(?<version>[^"]*)"(?<rest>.*)$/;
const JSON_INDENT = 2;

/** Each version file with how to read its version and how to replace it; replacing keeps the rest of the text. */
const VERSION_FILES = [
  { path: "Cargo.toml", readVersion: cargoManifestVersion, withVersion: withCargoManifestVersion },
  { path: "Cargo.lock", readVersion: cargoLockVersion, withVersion: withCargoLockVersion },
  { path: "vscode/package.json", readVersion: packageVersion, withVersion: withPackageVersion },
  { path: "vscode/package-lock.json", readVersion: packageVersion, withVersion: withPackageLockVersion },
];

export const VERSION_FILE_PATHS = VERSION_FILES.map((file) => file.path);

/** The version all four version files in `repoDir` hold; throws, naming each file's version, when they differ. */
export function readCurrentVersion(repoDir) {
  const versions = VERSION_FILES.map((file) => ({ path: file.path, version: file.readVersion(readText(repoDir, file.path)) }));
  const isEveryVersionEqual = versions.every(({ version }) => version === versions[0].version);
  if (!isEveryVersionEqual) {
    const listing = versions.map(({ path, version }) => `${path} ${version}`).join(", ");
    throw new Error(`The version files disagree: ${listing}; only a release may change them, and it sets all four.`);
  }
  return versions[0].version;
}

/** Sets all four version files in `repoDir` to `version`; writes nothing when `version` or any file is invalid. */
export function writeVersion(repoDir, version) {
  if (!PLAIN_VERSION.test(version)) throw new Error(`Version "${version}" is not plain X.Y.Z.`);

  const updatedTexts = VERSION_FILES.map((file) => file.withVersion(readText(repoDir, file.path), version));
  VERSION_FILES.forEach((file, index) => writeFileSync(join(repoDir, file.path), updatedTexts[index]));
}

function cargoManifestVersion(text) {
  return cargoManifestVersionEntry(text.split("\n")).version;
}

function withCargoManifestVersion(text, version) {
  return withLineVersion(text.split("\n"), cargoManifestVersionEntry, version);
}

function cargoLockVersion(text) {
  return cargoLockVersionEntry(text.split("\n")).version;
}

function withCargoLockVersion(text, version) {
  return withLineVersion(text.split("\n"), cargoLockVersionEntry, version);
}

function packageVersion(text) {
  return JSON.parse(text).version;
}

/** npm writes package files as two-space JSON with a final newline, so this round trip changes only the version. */
function withPackageVersion(text, version) {
  const manifest = JSON.parse(text);
  manifest.version = version;
  return `${JSON.stringify(manifest, null, JSON_INDENT)}\n`;
}

/** The lockfile holds the version twice: at the top and on the root package, whose key is "". */
function withPackageLockVersion(text, version) {
  const lockfile = JSON.parse(text);
  lockfile.version = version;
  lockfile.packages[""].version = version;
  return `${JSON.stringify(lockfile, null, JSON_INDENT)}\n`;
}

function withLineVersion(lines, findEntry, version) {
  const { index, match } = findEntry(lines);
  const { key, rest } = match.groups;
  return lines.with(index, `${key}"${version}"${rest}`).join("\n");
}

/** The `version = "..."` line of the `[package]` section. */
function cargoManifestVersionEntry(lines) {
  let isInPackageSection = false;
  for (const [index, line] of lines.entries()) {
    if (SECTION_HEADER.test(line)) {
      isInPackageSection = PACKAGE_SECTION_HEADER.test(line);
      continue;
    }
    const match = isInPackageSection ? VERSION_ENTRY.exec(line) : null;
    if (match) return { index, match, version: match.groups.version };
  }
  throw new Error("Cargo.toml has no version in its [package] section.");
}

/** The `version = "..."` line of the crate's own `[[package]]` entry, which cargo writes right after its name. */
function cargoLockVersionEntry(lines) {
  const nameIndexes = [...lines.keys()].filter((index) => lines[index] === LOCK_CRATE_NAME && lines[index - 1] === LOCK_PACKAGE_HEADER);
  const match = nameIndexes.length === 1 ? VERSION_ENTRY.exec(lines[nameIndexes[0] + 1] ?? "") : null;
  if (!match) throw new Error(`Cargo.lock has no single ${CRATE_NAME} package entry with a version.`);

  return { index: nameIndexes[0] + 1, match, version: match.groups.version };
}

function readText(repoDir, path) {
  return readFileSync(join(repoDir, path), "utf8");
}
