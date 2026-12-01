import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideCompileCommandsRefresh, interpretRefreshRun, type RefreshFacts } from "../src/compileCommandsRefresh";

const BAZEL_COMMAND = { kind: "run", commandLine: "bazel run //:refresh_compile_commands" } as const;
const LOAD_LINE = 'load("@hedron_compile_commands//:refresh_compile_commands.bzl", "refresh_compile_commands")\n';
const REFRESH_BUILD_TEXT = `${LOAD_LINE}refresh_compile_commands(\n    name = "refresh_compile_commands",\n)\n`;
const OTHER_BUILD_TEXT = 'cc_library(name = "lib")\n';

function autoFacts(rootFiles: Record<string, string>): RefreshFacts {
  return { commandSetting: undefined, isWorkspaceTrusted: true, rootFileTexts: new Map(Object.entries(rootFiles)) };
}

describe("decideCompileCommandsRefresh", () => {
  it("runs the Bazel target when a workspace file and a root BUILD file that mentions it exist", () => {
    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ "MODULE.bazel": "", BUILD: REFRESH_BUILD_TEXT })), BAZEL_COMMAND);
  });

  it("accepts each workspace file name", () => {
    for (const workspaceFile of ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"]) {
      assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ [workspaceFile]: "", BUILD: REFRESH_BUILD_TEXT })), BAZEL_COMMAND);
    }
  });

  it("accepts the target in BUILD.bazel and in BUILD", () => {
    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ WORKSPACE: "", "BUILD.bazel": REFRESH_BUILD_TEXT })), BAZEL_COMMAND);
    assert.deepEqual(
      decideCompileCommandsRefresh(autoFacts({ WORKSPACE: "", BUILD: OTHER_BUILD_TEXT, "BUILD.bazel": REFRESH_BUILD_TEXT })),
      BAZEL_COMMAND,
    );
    assert.deepEqual(
      decideCompileCommandsRefresh(autoFacts({ WORKSPACE: "", BUILD: REFRESH_BUILD_TEXT, "BUILD.bazel": OTHER_BUILD_TEXT })),
      BAZEL_COMMAND,
    );
  });

  it("skips a root without a Bazel workspace file, even with the target in BUILD", () => {
    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ BUILD: REFRESH_BUILD_TEXT })), { kind: "skip", reason: "notBazelWorkspace" });
    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({})), { kind: "skip", reason: "notBazelWorkspace" });
  });

  it("skips a Bazel workspace whose root BUILD files do not mention the target", () => {
    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ "MODULE.bazel": "", BUILD: OTHER_BUILD_TEXT })), {
      kind: "skip",
      reason: "noRefreshTarget",
    });
    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ "MODULE.bazel": "" })), { kind: "skip", reason: "noRefreshTarget" });
  });

  it("skips a root BUILD file that loads the rule but names its target differently", () => {
    const buildText = `${LOAD_LINE}refresh_compile_commands(name = "compile_commands")\n`;

    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ "MODULE.bazel": "", BUILD: buildText })), {
      kind: "skip",
      reason: "noRefreshTarget",
    });
  });

  it("accepts the target name with single quotes and without spaces", () => {
    const buildText = "refresh_compile_commands(name='refresh_compile_commands')\n";

    assert.deepEqual(decideCompileCommandsRefresh(autoFacts({ "MODULE.bazel": "", BUILD: buildText })), BAZEL_COMMAND);
  });

  it("runs the configured command line instead of detecting Bazel", () => {
    const facts: RefreshFacts = { ...autoFacts({}), commandSetting: "make compile_commands.json" };

    assert.deepEqual(decideCompileCommandsRefresh(facts), { kind: "run", commandLine: "make compile_commands.json" });
  });

  it("runs nothing when the setting is empty or blank, even in a Bazel workspace", () => {
    const bazelFacts = autoFacts({ "MODULE.bazel": "", BUILD: REFRESH_BUILD_TEXT });

    assert.deepEqual(decideCompileCommandsRefresh({ ...bazelFacts, commandSetting: "" }), { kind: "skip", reason: "disabled" });
    assert.deepEqual(decideCompileCommandsRefresh({ ...bazelFacts, commandSetting: "  " }), { kind: "skip", reason: "disabled" });
  });

  it("runs nothing in an untrusted workspace, neither detected nor configured", () => {
    const bazelFacts: RefreshFacts = { ...autoFacts({ "MODULE.bazel": "", BUILD: REFRESH_BUILD_TEXT }), isWorkspaceTrusted: false };

    assert.deepEqual(decideCompileCommandsRefresh(bazelFacts), { kind: "skip", reason: "untrusted" });
    assert.deepEqual(decideCompileCommandsRefresh({ ...bazelFacts, commandSetting: "make" }), { kind: "skip", reason: "untrusted" });
  });
});

describe("interpretRefreshRun", () => {
  it("succeeds on exit code 0 and fails with the exit code otherwise", () => {
    assert.deepEqual(interpretRefreshRun("make", { kind: "exited", exitCode: 0 }), { kind: "succeeded", commandLine: "make" });
    assert.deepEqual(interpretRefreshRun("make", { kind: "exited", exitCode: 2 }), {
      kind: "failed",
      commandLine: "make",
      reason: "exit code 2",
    });
  });

  it("passes on a cancellation and a failure to run", () => {
    assert.deepEqual(interpretRefreshRun("make", { kind: "cancelled" }), { kind: "cancelled", commandLine: "make" });
    assert.deepEqual(interpretRefreshRun("make", { kind: "failed", reason: "the shell was stopped by SIGKILL" }), {
      kind: "failed",
      commandLine: "make",
      reason: "the shell was stopped by SIGKILL",
    });
  });
});
