import * as assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { isolatedGitEnv, writeVersionFiles } from "./versionFilesFixture";

type Bump = "none" | "patch" | "minor" | "major";

/** The exports of `scripts/next-release-version.mjs`; a plain script, so its types are declared here. */
interface NextReleaseVersionScript {
  commitBump(message: string): Bump;
  releaseBump(messages: readonly string[]): Bump;
  bumpVersion(version: string, bump: Bump): string;
}

interface ScriptResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const SCRIPT = path.resolve(__dirname, "../../scripts/next-release-version.mjs");

let script: NextReleaseVersionScript;

before(async () => {
  script = (await import(pathToFileURL(SCRIPT).href)) as NextReleaseVersionScript;
});

function assertIncludes(text: string, part: string): void {
  assert.ok(text.includes(part), `expected ${JSON.stringify(part)} in:\n${text}`);
}

describe("commit bump", () => {
  const cases: [string, Bump][] = [
    ["feat: add symbol search", "minor"],
    ["fix: keep the index current", "patch"],
    ["feat(cli): add search", "minor"],
    ["fix(vscode extension): keep the index", "patch"],
    ["Feat: upper-case type", "minor"],
    ["FIX: upper-case type", "patch"],
    ["feat!: drop VS Code 1.89", "major"],
    ["fix(cli)!: rename the flag", "major"],
    ["docs!: remove the install guide", "major"],
    ["chore(deps)!: require Node.js 22", "major"],
  ];
  for (const [message, bump] of cases) {
    it(`reads ${JSON.stringify(message)} as ${bump}`, () => {
      assert.equal(script.commitBump(message), bump);
    });
  }

  for (const type of ["docs", "test", "chore", "style", "refactor", "perf", "ci", "build", "revert"]) {
    it(`never releases a ${type} commit`, () => {
      assert.equal(script.commitBump(`${type}: change something`), "none");
      assert.equal(script.commitBump(`${type}(scope): change something`), "none");
    });
  }

  const nonConforming = [
    "Add symbol search",
    "feat:missing space",
    "feat add search",
    "feat : space before the colon",
    " feat: leading space",
    "feat(unclosed: scope",
    "feat: ",
    "Merge branch 'topic'",
    'Revert "feat: add symbol search"',
    "constructor: inherited object property",
    "",
  ];
  for (const message of nonConforming) {
    it(`never releases the non-conforming message ${JSON.stringify(message)}`, () => {
      assert.equal(script.commitBump(message), "none");
    });
  }

  for (const footer of ["BREAKING CHANGE: flags renamed", "BREAKING-CHANGE: flags renamed"]) {
    it(`reads the footer ${JSON.stringify(footer)} as a major bump on any type`, () => {
      assert.equal(script.commitBump(`fix: rename flags\n\nWhy it changed.\n\n${footer}`), "major");
      assert.equal(script.commitBump(`docs: rename flags\n\n${footer}`), "major");
      assert.equal(script.commitBump(`refactor(cli): rename\r\n\r\n${footer}\r\n`), "major");
    });
  }

  it("ignores breaking-change text that is not an upper-case footer line", () => {
    assert.equal(script.commitBump("fix: mention BREAKING CHANGE: in the header"), "patch");
    assert.equal(script.commitBump("fix: lower case\n\nbreaking change: not a footer"), "patch");
    assert.equal(script.commitBump("fix: indented\n\n  BREAKING CHANGE: not a footer"), "patch");
    assert.equal(script.commitBump("Rename flags\n\nBREAKING CHANGE: the header does not conform"), "none");
  });

  it("reads the type from the first line only, whatever the body lists", () => {
    const squashed = "docs: describe the release flow\n\n* feat: add symbol search\n* fix: keep the index\n";

    assert.equal(script.commitBump(squashed), "none");
    assert.equal(script.commitBump("feat: add search\n\nA longer body\nover several lines.\n\nRefs: #12"), "minor");
  });
});

describe("release bump", () => {
  it("takes the highest bump any message asks for", () => {
    assert.equal(script.releaseBump(["docs: a", "fix: b", "test: c"]), "patch");
    assert.equal(script.releaseBump(["fix: a", "feat: b", "fix: c"]), "minor");
    assert.equal(script.releaseBump(["feat: a", "fix!: b", "feat: c"]), "major");
    assert.equal(script.releaseBump(["fix: a\n\nBREAKING CHANGE: b", "feat: c"]), "major");
  });

  it("asks for no release when nothing is releasable or there are no commits", () => {
    assert.equal(script.releaseBump(["docs: a", "test: b", "chore: release v0.3.0", "Merge branch 'x'"]), "none");
    assert.equal(script.releaseBump([]), "none");
  });
});

describe("version bump", () => {
  const cases: [string, Bump, string][] = [
    ["0.3.0", "patch", "0.3.1"],
    ["0.3.0", "minor", "0.4.0"],
    ["0.3.0", "major", "1.0.0"],
    ["1.2.3", "minor", "1.3.0"],
    ["1.2.3", "major", "2.0.0"],
    ["9.19.99", "patch", "9.19.100"],
    ["1.2.3", "none", ""],
  ];
  for (const [version, bump, next] of cases) {
    it(`raises ${version} by a ${bump} bump to ${JSON.stringify(next)}`, () => {
      assert.equal(script.bumpVersion(version, bump), next);
    });
  }

  for (const version of ["1.0", "1.0.0-beta.1", "v1.0.0", "01.2.3", ""]) {
    it(`rejects the version ${JSON.stringify(version)}`, () => {
      assert.throws(() => script.bumpVersion(version, "patch"), /is not plain X\.Y\.Z/);
      assert.throws(() => script.bumpVersion(version, "none"), /is not plain X\.Y\.Z/);
    });
  }
});

describe("next release version command", () => {
  const env = isolatedGitEnv();
  let repo: string;

  function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  }

  function commit(message: string): void {
    git("commit", "-q", "--allow-empty", "-m", message);
  }

  function run(): ScriptResult {
    return spawnSync(process.execPath, [SCRIPT, repo], { env, encoding: "utf8" });
  }

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "jw-clangd-index-next-release-"));
    git("init", "-q");
    writeVersionFiles(repo, "0.3.0");
    git("add", ".");
    commit("chore: release v0.3.0");
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it("prints the next version from the commits since the last release tag", () => {
    git("tag", "-a", "v0.3.0", "-m", "Release v0.3.0");
    commit("fix: keep the index current");
    commit("feat: add symbol search");
    commit("docs: describe search");

    const result = run();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0.4.0\n");
    assertIncludes(result.stderr, "Next release v0.4.0: minor bump over v0.3.0 from 3 commits.");
  });

  it("prints nothing when no commit since the tag asks for a release", () => {
    commit("feat: released before the tag");
    git("tag", "v0.3.0");
    commit("docs: describe search");
    commit("test: cover search");
    commit("chore: update tooling");

    const result = run();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assertIncludes(result.stderr, "No release: none of the 3 commits since v0.3.0");
  });

  it("prints nothing when HEAD is the release commit", () => {
    git("tag", "-a", "v0.3.0", "-m", "Release v0.3.0");

    const result = run();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  });

  it("bumps the version files' version and scans every commit when no release tag exists", () => {
    commit("fix: keep the index current");
    git("tag", "v1.0.0-rc.1");
    git("tag", "vnext");

    const result = run();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0.3.1\n");
    assertIncludes(result.stderr, "patch bump over version 0.3.0 of the version files (no release tag) from 2 commits.");
  });

  it("counts from the numerically highest release tag reachable from HEAD", () => {
    git("tag", "v0.1.0");
    commit("feat: released in 0.9.0");
    git("tag", "v0.9.0");
    writeVersionFiles(repo, "0.10.0");
    git("commit", "-qam", "feat: released in 0.10.0");
    git("tag", "-a", "v0.10.0", "-m", "Release v0.10.0");
    git("checkout", "-q", "-b", "unreleased");
    commit("feat: on another branch");
    git("tag", "v5.0.0");
    git("checkout", "-q", "-");
    commit("fix: keep the index current");

    const result = run();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0.10.1\n");
  });

  it("includes the commits a merge brought in", () => {
    git("tag", "v0.3.0");
    git("checkout", "-q", "-b", "topic");
    commit("feat: add symbol search");
    git("checkout", "-q", "-");
    commit("docs: describe search");
    git("merge", "-q", "--no-ff", "-m", "Merge branch 'topic'", "topic");

    const result = run();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0.4.0\n");
    assertIncludes(result.stderr, "from 3 commits");
  });

  it("fails without printing a version when the version files' version is not plain X.Y.Z", () => {
    writeVersionFiles(repo, "1.0.0-beta.1");
    git("commit", "-qam", "fix: keep the index current");

    const result = run();

    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assertIncludes(result.stderr, 'Version "1.0.0-beta.1" is not plain X.Y.Z.');
  });

  for (const version of ["0.4.0", "0.2.0"]) {
    it(`fails when the version files hold ${version} instead of the last release tag's version`, () => {
      git("tag", "v0.3.0");
      writeVersionFiles(repo, version);
      git("commit", "-qam", "feat: add symbol search");

      const result = run();

      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      assertIncludes(result.stderr, `The version files hold ${version}, but the last release tag is v0.3.0.`);
    });
  }

  it("fails, naming each file's version, when Cargo.toml and vscode/package.json disagree", () => {
    git("tag", "v0.3.0");
    writeVersionFiles(repo, "0.3.0", { "vscode/package.json": "0.4.0" });
    git("commit", "-qam", "feat: add symbol search");

    const result = run();

    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assertIncludes(
      result.stderr,
      "The version files disagree: Cargo.toml 0.3.0, Cargo.lock 0.3.0, vscode/package.json 0.4.0, vscode/package-lock.json 0.3.0;",
    );
  });
});
