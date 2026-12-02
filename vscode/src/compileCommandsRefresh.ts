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
/** Bounds the worktree roots kept in the extension's global state, which no worktree removal clears. */
const MAX_REFRESHED_ROOTS = 100;

export const BAZEL_REFRESH_COMMAND_LINE = `bazel run //:${REFRESH_TARGET_NAME}`;
/** The worktree root files that automatic detection reads. */
export const BAZEL_ROOT_FILE_NAMES: readonly string[] = [...WORKSPACE_FILE_NAMES, ...BUILD_FILE_NAMES];
/** The convenience symlink into the output base that Bazel creates in the workspace root on its first build or run. */
export const BAZEL_OUT_NAME = "bazel-out";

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

/** What decides the refresh of a linked worktree that opens without an automatic relocation, such as one the git hook relocated into. */
export interface CatchUpRefreshFacts {
  /** A relocation into the worktree is in progress, which runs its own refresh. */
  readonly isRelocating: boolean;
  /** As in {@link RefreshFacts}. */
  readonly rootFileTexts: ReadonlyMap<string, string>;
  /** The root has a {@link BAZEL_OUT_NAME} entry, a dangling symlink included. */
  readonly hasBazelOut: boolean;
  /** The extension recorded an earlier refresh of the worktree, after a relocation or a catch-up. */
  readonly wasRefreshedBefore: boolean;
  readonly refresh: RefreshDecision;
}

export type CatchUpSkipReason = RefreshSkipReason | "relocating" | "bazelOutPresent" | "refreshedBefore";

export type CatchUpRefreshDecision =
  { readonly kind: "run"; readonly commandLine: string } | { readonly kind: "skip"; readonly reason: CatchUpSkipReason };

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
  if (!isBazelWorkspace(rootFileTexts)) {
    return { kind: "skip", reason: "notBazelWorkspace" };
  }
  const hasRefreshTarget = BUILD_FILE_NAMES.some((name) => REFRESH_TARGET_PATTERN.test(rootFileTexts.get(name) ?? ""));
  if (!hasRefreshTarget) {
    return { kind: "skip", reason: "noRefreshTarget" };
  }
  return { kind: "run", commandLine: BAZEL_REFRESH_COMMAND_LINE };
}

function isBazelWorkspace(rootFileTexts: ReadonlyMap<string, string>): boolean {
  return WORKSPACE_FILE_NAMES.some((name) => rootFileTexts.has(name));
}

/**
 * Whether a linked worktree that opens without an automatic relocation needs a refresh, which it does when Bazel never ran in it.
 * A missing {@link BAZEL_OUT_NAME} says so; a dangling one means Bazel ran there and its output base was removed since.
 * The record of an earlier refresh stops a rerun on every open where Bazel never creates that symlink, as with `--symlink_prefix`.
 */
export function decideCatchUpRefresh(facts: CatchUpRefreshFacts): CatchUpRefreshDecision {
  if (facts.isRelocating) {
    return { kind: "skip", reason: "relocating" };
  }
  if (!isBazelWorkspace(facts.rootFileTexts)) {
    return { kind: "skip", reason: "notBazelWorkspace" };
  }
  if (facts.hasBazelOut) {
    return { kind: "skip", reason: "bazelOutPresent" };
  }
  if (facts.wasRefreshedBefore) {
    return { kind: "skip", reason: "refreshedBefore" };
  }
  return facts.refresh;
}

/** `refreshedRoots` with `root` appended as the newest, dropping the oldest beyond {@link MAX_REFRESHED_ROOTS}. */
export function addRefreshedRoot(refreshedRoots: readonly string[], root: string): string[] {
  const otherRoots = refreshedRoots.filter((refreshedRoot) => refreshedRoot !== root);
  return [...otherRoots, root].slice(-MAX_REFRESHED_ROOTS);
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
