import type { ShellCommandResult } from "./shellCommandRunner";

/** Files, any of which marks the root of a Bazel workspace. */
const WORKSPACE_FILE_NAMES = ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"];
/** Root build files that may define the refresh target. */
const BUILD_FILE_NAMES = ["BUILD", "BUILD.bazel"];
/** The target name that the README of Hedron's compile-commands extractor suggests, also the name of its rule. */
const REFRESH_TARGET_NAME = "refresh_compile_commands";
/** A `name = "refresh_compile_commands"` attribute, which a mere `load` of the rule does not contain. */
const REFRESH_TARGET_PATTERN = new RegExp(`\\bname\\s*=\\s*["']${REFRESH_TARGET_NAME}["']`);
const SUCCESS_EXIT_CODE = 0;

export const BAZEL_REFRESH_COMMAND_LINE = `bazel run //:${REFRESH_TARGET_NAME}`;
/** The worktree root files that automatic detection reads. */
export const BAZEL_ROOT_FILE_NAMES: readonly string[] = [...WORKSPACE_FILE_NAMES, ...BUILD_FILE_NAMES];

export interface RefreshFacts {
  /** The `jwClangdIndex.refreshCompileCommands` setting: `undefined` detects Bazel, blank disables, else a shell command line. */
  readonly commandSetting: string | undefined;
  readonly isWorkspaceTrusted: boolean;
  /** The text of each of {@link BAZEL_ROOT_FILE_NAMES} that is a readable file in the worktree root, by file name. */
  readonly rootFileTexts: ReadonlyMap<string, string>;
}

export type RefreshSkipReason = "disabled" | "untrusted" | "notBazelWorkspace" | "noRefreshTarget";

export type RefreshDecision =
  { readonly kind: "run"; readonly commandLine: string } | { readonly kind: "skip"; readonly reason: RefreshSkipReason };

/** What the refresh after a relocation did; anything but `skipped` may have changed what clangd sees. */
export type CompileCommandsRefreshResult =
  | { readonly kind: "skipped" }
  | { readonly kind: "succeeded"; readonly commandLine: string }
  | { readonly kind: "failed"; readonly commandLine: string; readonly reason: string }
  | { readonly kind: "cancelled"; readonly commandLine: string };

/** Which command regenerates the compilation database of a relocated worktree, or why none runs. */
export function decideCompileCommandsRefresh(facts: RefreshFacts): RefreshDecision {
  const isDisabled = facts.commandSetting !== undefined && facts.commandSetting.trim() === "";
  if (isDisabled) {
    return { kind: "skip", reason: "disabled" };
  }
  // Unreachable while the manifest disables the extension in untrusted workspaces; kept in case that changes.
  if (!facts.isWorkspaceTrusted) {
    return { kind: "skip", reason: "untrusted" };
  }
  if (facts.commandSetting !== undefined) {
    return { kind: "run", commandLine: facts.commandSetting };
  }
  return detectBazelRefresh(facts.rootFileTexts);
}

function detectBazelRefresh(rootFileTexts: ReadonlyMap<string, string>): RefreshDecision {
  const isBazelWorkspace = WORKSPACE_FILE_NAMES.some((name) => rootFileTexts.has(name));
  if (!isBazelWorkspace) {
    return { kind: "skip", reason: "notBazelWorkspace" };
  }
  const hasRefreshTarget = BUILD_FILE_NAMES.some((name) => REFRESH_TARGET_PATTERN.test(rootFileTexts.get(name) ?? ""));
  if (!hasRefreshTarget) {
    return { kind: "skip", reason: "noRefreshTarget" };
  }
  return { kind: "run", commandLine: BAZEL_REFRESH_COMMAND_LINE };
}

/** What a refresh run means for the user: only exit code 0 succeeds. */
export function interpretRefreshRun(commandLine: string, result: ShellCommandResult): CompileCommandsRefreshResult {
  switch (result.kind) {
    case "cancelled":
      return { kind: "cancelled", commandLine };
    case "failed":
      return { kind: "failed", commandLine, reason: result.reason };
    case "exited":
      return result.exitCode === SUCCESS_EXIT_CODE
        ? { kind: "succeeded", commandLine }
        : { kind: "failed", commandLine, reason: `exit code ${result.exitCode}` };
  }
}
