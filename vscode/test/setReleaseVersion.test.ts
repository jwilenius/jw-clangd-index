import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fixtureText, VERSION_FILES, writeVersionFiles, type VersionFile } from "./versionFilesFixture";

/** The exports of `scripts/version-files.mjs`; a plain script, so its types are declared here. */
interface VersionFilesScript {
  readCurrentVersion(repoDir: string): string;
  writeVersion(repoDir: string, version: string): void;
}

interface ScriptResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const SCRIPT = path.resolve(__dirname, "../../scripts/set-release-version.mjs");
const LIBRARY = path.resolve(__dirname, "../../scripts/version-files.mjs");

let library: VersionFilesScript;
let repo: string;

before(async () => {
  library = (await import(pathToFileURL(LIBRARY).href)) as VersionFilesScript;
});

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "jw-clangd-index-set-release-"));
});

afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

function run(...args: string[]): ScriptResult {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function readFile(file: VersionFile | string): string {
  return fs.readFileSync(path.join(repo, file), "utf8");
}

function snapshot(): string[] {
  return VERSION_FILES.map(readFile);
}

function assertIncludes(text: string, part: string): void {
  assert.ok(text.includes(part), `expected ${JSON.stringify(part)} in:\n${text}`);
}

describe("set release version command", () => {
  it("sets the release version in all four files and changes nothing else", () => {
    writeVersionFiles(repo, "0.3.0");

    const result = run("0.4.0", repo);

    assert.equal(result.status, 0, result.stderr);
    assertIncludes(result.stderr, "Set version 0.4.0 in Cargo.toml, Cargo.lock, vscode/package.json, vscode/package-lock.json.");
    assert.equal(
      readFile("Cargo.toml"),
      fixtureText("Cargo.toml", "0.3.0").replace('version = "0.3.0" # the release version', 'version = "0.4.0" # the release version'),
    );
    assert.equal(
      readFile("Cargo.lock"),
      fixtureText("Cargo.lock", "0.3.0").replace(
        'name = "jw-clangd-index"\nversion = "0.3.0"',
        'name = "jw-clangd-index"\nversion = "0.4.0"',
      ),
    );
    const manifest = JSON.parse(readFile("vscode/package.json")) as { version: string; devDependencies: { left: string } };
    assert.deepEqual([manifest.version, manifest.devDependencies.left], ["0.4.0", "0.3.0"]);
    const lockfile = JSON.parse(readFile("vscode/package-lock.json")) as {
      version: string;
      packages: Record<string, { version: string }>;
    };
    assert.deepEqual(
      [lockfile.version, lockfile.packages[""]?.version, lockfile.packages["node_modules/left"]?.version],
      ["0.4.0", "0.4.0", "0.3.0"],
    );
    assert.equal(library.readCurrentVersion(repo), "0.4.0");
  });

  it("writes package files the way npm does, so an unchanged version leaves them byte for byte", () => {
    writeVersionFiles(repo, "0.3.0");
    const original = snapshot();

    const result = run("0.3.0", repo);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(snapshot(), original);
  });

  for (const version of ["1.0", "1.0.0-beta.1", "v1.0.0", "01.2.3"]) {
    it(`rejects the version ${JSON.stringify(version)} without writing any file`, () => {
      writeVersionFiles(repo, "0.3.0");
      const original = snapshot();

      const result = run(version, repo);

      assert.notEqual(result.status, 0);
      assertIncludes(result.stderr, `Version "${version}" is not plain X.Y.Z.`);
      assert.deepEqual(snapshot(), original);
    });
  }

  it("writes no file when Cargo.lock has no entry for the crate", () => {
    writeVersionFiles(repo, "0.3.0");
    fs.writeFileSync(path.join(repo, "Cargo.lock"), readFile("Cargo.lock").replace('name = "jw-clangd-index"', 'name = "other"'));
    const original = snapshot();

    const result = run("0.4.0", repo);

    assert.notEqual(result.status, 0);
    assertIncludes(result.stderr, "Cargo.lock has no single jw-clangd-index package entry with a version.");
    assert.deepEqual(snapshot(), original);
  });

  it("fails when Cargo.toml has no version in its [package] section", () => {
    writeVersionFiles(repo, "0.3.0");
    fs.writeFileSync(path.join(repo, "Cargo.toml"), readFile("Cargo.toml").replace(/^version = .*\n/m, ""));

    const result = run("0.4.0", repo);

    assert.notEqual(result.status, 0);
    assertIncludes(result.stderr, "Cargo.toml has no version in its [package] section.");
  });

  it("prints its usage without a version", () => {
    const result = run();

    assert.equal(result.status, 2);
    assertIncludes(result.stderr, "Usage: node vscode/scripts/set-release-version.mjs <X.Y.Z> [repo-dir]");
  });
});

describe("current version", () => {
  it("is the version all four files hold", () => {
    writeVersionFiles(repo, "1.2.3");

    assert.equal(library.readCurrentVersion(repo), "1.2.3");
  });

  for (const file of VERSION_FILES) {
    it(`fails, naming each file's version, when ${file} differs from the others`, () => {
      writeVersionFiles(repo, "1.2.3", { [file]: "1.2.4" });

      assert.throws(
        () => library.readCurrentVersion(repo),
        (error: Error) => {
          assertIncludes(error.message, "The version files disagree:");
          assertIncludes(error.message, `${file} 1.2.4`);
          return true;
        },
      );
    });
  }
});
